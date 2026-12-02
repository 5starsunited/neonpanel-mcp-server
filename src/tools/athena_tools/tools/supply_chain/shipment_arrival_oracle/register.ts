import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runAthenaQuery } from '../../../../../clients/athena';
import { runClickHouseQuery } from '../../../../../clients/clickhouse';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import { config } from '../../../../../config';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { FC_REGIONS, fcRegionCteSql, loadFcRegionMap, type FcRegionEntry } from '../_fc_region';
import { logger } from '../../../../../logging/logger';
import { sqlStringLiteral } from '../../brand_analytics/_clickhouse';

type CompaniesWithPermissionResponse = {
  companies?: Array<{
    company_id?: number;
    companyId?: number;
    id?: number;
    uuid?: string;
    name?: string;
    short_name?: string;
  }>;
};

export const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    shipment_type: z.array(z.enum(['REGULAR', 'FBA INBOUND', 'AWD INBOUND'])).optional(),
    destination_warehouse_name: z.string().optional(),
    original_warehouse_name: z.string().optional(),
    delay_threshold_days: z.coerce.number().int().min(0).optional(),
    min_days_in_transit: z.coerce.number().int().min(1).optional(),
    origin_country_code: z.array(z.string()).optional(),
    destination_country_code: z.array(z.string()).optional(),
    destination_region: z.array(z.enum(FC_REGIONS)).optional(),
    destination_fulfillment_center: z.array(z.string()).optional(),
    include_received: z.boolean().default(false).optional(),
    include_terminal_status: z.boolean().default(false).optional(),
    signal: z.array(z.enum(['Ghost Shipment', 'Delayed', 'Overdue', 'On Track', 'Early Arrival'])).optional(),
    shipped_after: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    shipped_before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    eta_before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    search: z.string().optional(),
    ref_number: z.string().optional(),
    sku: z.array(z.string()).optional(),
    sort_field: z
      .enum(['delay_days', 'days_in_transit', 'tracked_eta', 'p80_eta', 'date_shipped', 'shipment_name', 'urgency_score'])
      .default('delay_days')
      .optional(),
    sort_direction: z.enum(['asc', 'desc']).default('desc').optional(),
    limit: z.coerce.number().int().min(1).max(500).default(50).optional(),
    aggregate_by_route: z.boolean().default(false).optional(),
    split_routes_by_destination_region: z.boolean().default(false).optional(),
  })
  .strict();

export type Input = z.infer<typeof inputSchema>;

function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

function escapeLike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function toSqlStringList(items: string[]): string {
  return items.map((s) => `'${s.replace(/'/g, "''")}'`).join(', ');
}

export const LANE_HISTORY_DAYS = 365;
export const LANE_MIN_SAMPLES = 5;

/**
 * Seller SKU -> inventory ids, from ClickHouse etl.sku_dimensions (fed by the app.* CDC
 * tables). The Iceberg app_products copy cannot be used: its join from inventory_items
 * returns no SKU for current items (seen 2026-12-02, company 106), so a SKU filter over it
 * matched nothing.
 */
export function buildSkuInventoryIdsSql(companyId: number, skus: string[]): string {
  return `SELECT DISTINCT toInt64(inventory_id) AS inventory_id
FROM etl.sku_dimensions
WHERE company_id = ${Math.trunc(companyId)} AND sku IN (${skus.map(sqlStringLiteral).join(', ')})`;
}

async function resolveSkuInventoryIds(companyId: number, skus: string[]): Promise<number[]> {
  const result = await runClickHouseQuery({ query: buildSkuInventoryIdsSql(companyId, skus), timeoutMs: 30_000 });
  return result.rows.map((r) => Number(r.inventory_id)).filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * skuInventoryIds: inventory ids resolved from input.sku. undefined = the lookup was not
 * available, so the SKU filter falls back to the Iceberg product join.
 */
export function buildTemplateData(
  input: Input,
  fcRegionCte: string,
  skuInventoryIds?: number[],
): Record<string, string | number> {
  // Build template data - ALWAYS define all variables with defaults (1=1 for no filter)
  const filters = input;
  const isRouteMode = input.aggregate_by_route === true;

  const splitByRegion = input.split_routes_by_destination_region === true;

  const templateData: Record<string, string | number> = {
    company_id: input.company_id,
    fc_region_cte: fcRegionCte,
    // Lane history used for ETAs when the snapshot has none
    lane_history_days: LANE_HISTORY_DAYS,
    lane_min_samples: LANE_MIN_SAMPLES,
    received_sample: 's.arrived_at IS NOT NULL AND s.total_items_received > 0',
    destination_region_filter: '1=1',
    destination_fc_filter: '1=1',
    route_region_select: splitByRegion ? 's.destination_region' : 'CAST(NULL AS VARCHAR)',
    shipment_type_filter: '1=1',
    // Terminal = closed/cancelled/deleted/error on the snapshot, the shipment document
    // (status 8 Closed, 9 Cancelled, 10 Deleted, 11 Error) or the Amazon inbound shipment.
    shipment_status_filter:
      "(s.shipment_status NOT IN ('CLOSED', 'CANCELLED', 'DELETED', 'ERROR', 'ABANDONED')" +
      ' AND COALESCE(s.document_status_code, -1) NOT IN (8, 9, 10, 11)' +
      " AND UPPER(COALESCE(s.amazon_status, '')) NOT IN ('CLOSED', 'CANCELLED', 'DELETED', 'ERROR', 'ABANDONED'))",
    destination_warehouse_filter: '1=1',
    original_warehouse_filter: '1=1',
    origin_country_filter: '1=1',
    destination_country_filter: '1=1',
    delay_threshold_filter: '1=1',
    min_days_in_transit_filter: '1=1',
    exclude_received_filter: '1=1',
    // New filter defaults
    signal_filter: '1=1',
    shipped_after_filter: '1=1',
    shipped_before_filter: '1=1',
    eta_before_filter: '1=1',
    // Search filter defaults
    search_filter: '1=1',
    sku_filter: '1=1',
  };

  // Shipment type filter (logistics model: REGULAR, FBA INBOUND, AWD INBOUND)
  if (filters.shipment_type && filters.shipment_type.length > 0) {
    templateData.shipment_type_filter = `s.shipment_type IN (${toSqlStringList(filters.shipment_type)})`;
  }

  // Shipment status filter: by default excludes CLOSED, CANCELLED, DELETED, ERROR
  // Disabled when: searching (search/ref_number) or include_terminal_status=true
  if (filters.include_terminal_status || filters.search || filters.ref_number) {
    templateData.shipment_status_filter = '1=1';
  } else if (isRouteMode) {
    // Lane statistics need closed (received) shipments; only drop ones that never travelled.
    templateData.shipment_status_filter =
      "(COALESCE(s.document_status_code, -1) NOT IN (9, 10, 11)" +
      " AND UPPER(COALESCE(s.amazon_status, '')) NOT IN ('CANCELLED', 'DELETED', 'ERROR', 'ABANDONED'))";
  }

  // Warehouse filters (partial match)
  if (filters.destination_warehouse_name) {
    const escaped = filters.destination_warehouse_name.replace(/'/g, "''");
    templateData.destination_warehouse_filter = `LOWER(s.destination_warehouse_name) LIKE LOWER('%${escaped}%')`;
  }

  if (filters.original_warehouse_name) {
    const escaped = filters.original_warehouse_name.replace(/'/g, "''");
    templateData.original_warehouse_filter = `LOWER(s.original_warehouse_name) LIKE LOWER('%${escaped}%')`;
  }

  // Country filters
  if (filters.origin_country_code && filters.origin_country_code.length > 0) {
    templateData.origin_country_filter = `s.origin_country_code IN (${toSqlStringList(filters.origin_country_code)})`;
  }

  if (filters.destination_country_code && filters.destination_country_code.length > 0) {
    templateData.destination_country_filter = `s.destination_country_code IN (${toSqlStringList(filters.destination_country_code)})`;
  }

  // Amazon destination region / fulfillment center filters (FBA inbound shipments only)
  if (filters.destination_region && filters.destination_region.length > 0) {
    templateData.destination_region_filter = `s.destination_region IN (${toSqlStringList(filters.destination_region)})`;
  }

  if (filters.destination_fulfillment_center && filters.destination_fulfillment_center.length > 0) {
    const fcs = filters.destination_fulfillment_center.map((fc) => fc.trim().toUpperCase()).filter(Boolean);
    if (fcs.length > 0) {
      templateData.destination_fc_filter = `UPPER(s.destination_fulfillment_center) IN (${toSqlStringList(fcs)})`;
    }
  }

  // Delay threshold filter
  if (filters.delay_threshold_days !== undefined) {
    templateData.delay_threshold_filter = `s.delay_days >= ${filters.delay_threshold_days}`;
  }

  // Min days in transit filter
  if (filters.min_days_in_transit !== undefined) {
    templateData.min_days_in_transit_filter = `s.days_in_transit >= ${filters.min_days_in_transit}`;
  }

  // Exclude received shipments by default (in-transit only)
  if (!filters.include_received) {
    templateData.exclude_received_filter = 's.arrived_at IS NULL';
  }

  // Signal filter (NEW)
  if (filters.signal && filters.signal.length > 0) {
    // Build OR conditions for each signal type
    const signalConditions = filters.signal.map((sig) => {
      switch (sig) {
        case 'Ghost Shipment':
          return "(s.arrived_at IS NOT NULL AND (s.total_items_received IS NULL OR s.total_items_received = 0))";
        case 'Delayed':
          return '(s.delay_days > 0)';
        case 'Overdue':
          return '(s.is_overdue = TRUE)';
        case 'On Track':
          return '(s.arrived_at IS NULL AND (s.delay_days IS NULL OR s.delay_days <= 0))';
        case 'Early Arrival':
          return "(s.arrived_at IS NOT NULL AND s.p50_eta IS NOT NULL AND CAST(s.arrived_at AS DATE) < s.p50_eta)";
        default:
          return '1=1';
      }
    });
    templateData.signal_filter = `(${signalConditions.join(' OR ')})`;
  }

  // Search: anywhere in shipment_name, or the start of ref_number. A substring match on refs
  // made short name codes match unrelated refs (e.g. "SC" matched FBA19SCZXD5C).
  if (filters.search) {
    const escaped = escapeLike(filters.search.replace(/'/g, "''"));
    templateData.search_filter = `(LOWER(s.shipment_name) LIKE LOWER('%${escaped}%') ESCAPE '\\' OR LOWER(s.ref_number) LIKE LOWER('${escaped}%') ESCAPE '\\')`;
  } else if (filters.ref_number) {
    // Exact match for ref_number if specified directly
    const escaped = filters.ref_number.replace(/'/g, "''");
    templateData.search_filter = `s.ref_number = '${escaped}'`;
  }

  // SKU filter: shipments carrying any of these seller SKUs (on either side of the move)
  const skus = (filters.sku ?? []).map((v) => v.trim()).filter(Boolean);
  if (skus.length > 0 && skuInventoryIds) {
    const ids = skuInventoryIds.length > 0 ? skuInventoryIds.join(', ') : 'NULL';
    templateData.sku_filter = `s.shipment_id IN (
      SELECT isi.shipment_id
      FROM neonpanel_iceberg.inventory_shipment_items isi
      WHERE isi.original_inventory_id IN (${ids}) OR isi.destination_inventory_id IN (${ids})
    )`;
  } else if (skus.length > 0) {
    templateData.sku_filter = `s.shipment_id IN (
      SELECT isi.shipment_id
      FROM neonpanel_iceberg.inventory_shipment_items isi
      JOIN neonpanel_iceberg.inventory_items ii
        ON ii.id = isi.original_inventory_id OR ii.id = isi.destination_inventory_id
      JOIN neonpanel_iceberg.app_products ap ON ap.id = ii.product_id
      WHERE ap.sku IN (${toSqlStringList(skus)})
    )`;
  }

  // Date range filters (NEW)
  if (filters.shipped_after) {
    templateData.shipped_after_filter = `CAST(s.date_shipped AS DATE) >= DATE '${filters.shipped_after}'`;
  }

  if (filters.shipped_before) {
    templateData.shipped_before_filter = `CAST(s.date_shipped AS DATE) <= DATE '${filters.shipped_before}'`;
  }

  if (filters.eta_before) {
    templateData.eta_before_filter = `(COALESCE(s.tracked_eta, s.p80_eta) <= DATE '${filters.eta_before}')`;
  }

  // Sort clause
  const sortField = input.sort_field || 'delay_days';
  const sortDirection = input.sort_direction || 'desc';

  // Map sort fields to SQL columns (different for route mode)
  const sortColumnMap: Record<string, string> = isRouteMode
    ? {
        delay_days: 'avg_delay_days',
        days_in_transit: 'avg_days_in_transit',
        tracked_eta: 'latest_p80_eta',
        p80_eta: 'latest_p80_eta',
        date_shipped: 'total_shipments',
        shipment_name: 'origin_warehouse',
        urgency_score: 'delayed_count',
      }
    : {
        delay_days: 's.delay_days',
        days_in_transit: 's.days_in_transit',
        tracked_eta: 's.tracked_eta',
        p80_eta: 's.p80_eta',
        date_shipped: 's.date_shipped',
        shipment_name: 's.shipment_name',
        urgency_score: 'urgency_score',
      };

  const sortColumn = sortColumnMap[sortField] || (isRouteMode ? 'avg_delay_days' : 'delay_days');
  templateData.sort_clause = `${sortColumn} ${sortDirection.toUpperCase()} NULLS LAST`;

  // Limit
  templateData.limit = input.limit || 50;

  return templateData;
}

export function registerShipmentArrivalOracle(registry: ToolRegistry): void {
  const toolDir = __dirname;
  const specPath = path.join(toolDir, 'tool.json');
  const queryPath = path.join(toolDir, 'query.sql');
  const routesQueryPath = path.join(toolDir, 'query-routes.sql');

  let specJson: ToolSpecJson;
  try {
    const specText = fs.readFileSync(specPath, 'utf-8');
    specJson = JSON.parse(specText) as ToolSpecJson;
  } catch (err) {
    throw new Error(
      `[shipment_arrival_oracle] Failed to load tool.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  registry.register({
    name: specJson.name,
    description: specJson.description,
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args: unknown, context: ToolExecutionContext) => {
      const input = inputSchema.parse(args);
      const companyId = input.company_id;

      // Verify user has permission for this company - needs at least ONE of these permissions
      const permissions = [
        'view:quicksight_group.inventory_management_new',
        'view:quicksight_group.finance-new',
      ];

      const allPermittedCompanyIds = new Set<number>();
      for (const permission of permissions) {
        try {
          const companiesResponse = await neonPanelRequest<CompaniesWithPermissionResponse>({
            token: context.userToken,
            path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
          });

          const companies = companiesResponse.companies || [];
          companies.forEach((c: { company_id?: number; companyId?: number; id?: number }) => {
            const id = c.company_id ?? c.companyId ?? c.id;
            if (typeof id === 'number' && id > 0) {
              allPermittedCompanyIds.add(id);
            }
          });
        } catch (err) {
          // Continue if one permission check fails
        }
      }

      const hasPermission = allPermittedCompanyIds.has(companyId);

      if (!hasPermission) {
        return {
          content: [
            {
              type: 'text',
              text: `Permission denied: You don't have access to company_id=${companyId}. Requires view:quicksight_group.inventory_management_new OR view:quicksight_group.finance-new permission.`,
            },
          ],
        };
      }

      // Amazon FC -> US region map (ClickHouse). The tool still answers without it;
      // regions then come back as 'Unknown' and a warning explains why.
      const warnings: string[] = [];
      let fcRegionMap = new Map<string, FcRegionEntry>();
      try {
        fcRegionMap = await loadFcRegionMap();
      } catch (err) {
        logger.warn({ err }, '[shipment_arrival_oracle] FC region map unavailable');
        warnings.push('Amazon fulfillment center region lookup is unavailable; destination_region is reported as Unknown.');
      }
      // SKU filter: resolve seller SKUs to inventory ids first (see buildSkuInventoryIdsSql).
      const skus = (input.sku ?? []).map((v) => v.trim()).filter(Boolean);
      let skuInventoryIds: number[] | undefined;
      if (skus.length > 0) {
        try {
          skuInventoryIds = await resolveSkuInventoryIds(companyId, skus);
          if (skuInventoryIds.length === 0) {
            warnings.push(`None of the SKUs (${skus.join(', ')}) is a NeonPanel inventory item of company ${companyId}.`);
          }
        } catch (err) {
          logger.warn({ err }, '[shipment_arrival_oracle] SKU lookup unavailable');
          warnings.push('SKU lookup is unavailable; the sku filter used the Iceberg product catalog and may miss shipments.');
        }
      }
      const templateData = buildTemplateData(input, fcRegionCteSql(fcRegionMap), skuInventoryIds);
      const isRouteMode = input.aggregate_by_route === true;
      const splitByRegion = input.split_routes_by_destination_region === true;

      // Choose query based on mode
      const selectedQueryPath = isRouteMode ? routesQueryPath : queryPath;
      const queryTemplate = await loadTextFile(selectedQueryPath);
      const sql = renderSqlTemplate(queryTemplate, templateData);

      // Execute query
      const result = await runAthenaQuery({
        query: sql,
        database: config.athena.database,
        workGroup: config.athena.workgroup,
        outputLocation: config.athena.outputLocation,
        maxRows: templateData.limit as number,
      });

      const rows = result.rows || [];

      // Route aggregation mode returns different response structure
      if (isRouteMode) {
        return {
          mode: 'route_aggregation',
          ...(warnings.length > 0 ? { warnings } : {}),
          summary: {
            total_routes: rows.length,
            total_shipments: rows.reduce((sum: number, r: any) => sum + (Number(r.total_shipments) || 0), 0),
            routes_with_delays: rows.filter((r: any) => Number(r.delayed_count) > 0).length,
            routes_with_ghost_shipments: rows.filter((r: any) => Number(r.ghost_shipment_count) > 0).length,
          },
          routes: rows.map((row: any) => ({
            origin_warehouse: row.origin_warehouse,
            destination_warehouse: row.destination_warehouse,
            ...(splitByRegion ? { destination_region: row.destination_region ?? null } : {}),
            origin_country: row.origin_country_code,
            destination_country: row.destination_country_code,
            shipment_counts: {
              total: Number(row.total_shipments) || 0,
              in_transit: Number(row.in_transit_count) || 0,
              completed: Number(row.completed_count) || 0,
            },
            transit_time_days: {
              avg: row.avg_days_in_transit ? Number(row.avg_days_in_transit).toFixed(1) : null,
              median: row.median_days_in_transit ? Number(row.median_days_in_transit) : null,
              p80: row.p80_days_in_transit != null && row.p80_days_in_transit !== '' ? Number(row.p80_days_in_transit) : null,
              p95: row.p95_days_in_transit != null && row.p95_days_in_transit !== '' ? Number(row.p95_days_in_transit) : null,
              max: row.max_days_in_transit ? Number(row.max_days_in_transit) : null,
              sample_size: Number(row.transit_sample_size) || 0,
              basis: 'shipped to arrived, received shipments only',
            },
            oldest_in_transit_days:
              row.oldest_in_transit_days != null && row.oldest_in_transit_days !== '' ? Number(row.oldest_in_transit_days) : null,
            performance: {
              avg_delay_days: row.avg_delay_days ? Number(row.avg_delay_days).toFixed(1) : null,
              reliability_pct: row.reliability_pct ? Number(row.reliability_pct).toFixed(1) : null,
              delayed_count: Number(row.delayed_count) || 0,
              ghost_shipment_count: Number(row.ghost_shipment_count) || 0,
            },
            historical_data: {
              latest_p50_eta: row.latest_p50_eta,
              latest_p80_eta: row.latest_p80_eta,
              latest_p95_eta: row.latest_p95_eta,
            },
          })),
        };
      }

      // Standard shipment-level response
      // Calculate summary with direct data analysis (not relying on signals column)
      const ghostShipments = rows.filter(
        (r: any) =>
          !isTrue(r.is_terminal) &&
          r.arrived_at &&
          (r.total_items_received === null || Number(r.total_items_received) === 0),
      );
      const delayedShipments = rows.filter((r: any) => r.delay_days && Number(r.delay_days) > 0);
      const severelyDelayed = rows.filter((r: any) => r.delay_days && Number(r.delay_days) > 7);
      // Open shipments past their P95 date, or open > 45 days when the lane has no history
      const stuckInTransit = rows.filter(
        (r: any) =>
          !r.arrived_at &&
          !isTrue(r.is_terminal) &&
          (isTrue(r.is_overdue) || (!r.p95_eta && r.days_in_transit && Number(r.days_in_transit) > 45)),
      );

      // Group by destination for summary
      const byDestination: Record<string, number> = {};
      rows.forEach((r: any) => {
        const dest = r.destination_warehouse_name || 'Unknown';
        byDestination[dest] = (byDestination[dest] || 0) + 1;
      });

      // Group FBA inbound shipments by Amazon destination region (West / Central / East)
      const byDestinationRegion: Record<string, number> = {};
      rows.forEach((r: any) => {
        if (!r.destination_region) return;
        byDestinationRegion[r.destination_region] = (byDestinationRegion[r.destination_region] || 0) + 1;
      });

      const summary = {
        total_shipments: rows.length,
        in_transit_count: rows.filter((r: any) => !r.arrived_at).length,
        delayed_count: delayedShipments.length,
        ghost_shipment_count: ghostShipments.length,
        // Enhanced summary
        action_required: {
          ghost_shipments: ghostShipments.length,
          severely_delayed: severelyDelayed.length,
          stuck_in_transit: stuckInTransit.length,
        },
        by_destination: byDestination,
        by_destination_region: byDestinationRegion,
      };

      return {
        ...(warnings.length > 0 ? { warnings } : {}),
        summary,
        shipments: rows.map((row: any) => ({
          shipment_id: row.shipment_id,
          shipment_name: row.shipment_name,
          ref_number: row.ref_number,
          shipment_type: row.shipment_type,
          shipment_status: row.shipment_status,
          amazon_status: row.amazon_status ?? null,
          route: {
            origin: row.original_warehouse_name,
            origin_country: row.origin_country_code,
            destination: row.destination_warehouse_name,
            destination_country: row.destination_country_code,
            destination_fulfillment_center: row.destination_fulfillment_center ?? null,
            destination_state: row.destination_state ?? null,
            destination_region: row.destination_region ?? null,
          },
          timing: {
            date_shipped: row.date_shipped,
            days_in_transit: row.days_in_transit,
            tracked_eta: row.tracked_eta,
            first_tracked_eta: row.first_tracked_eta,
          },
          statistical_etas: {
            p50_eta: row.p50_eta,
            p80_eta: row.p80_eta,
            p95_eta: row.p95_eta,
            delay_days: row.delay_days,
            has_historical_data: isTrue(row.has_historical_data),
            eta_source: row.eta_source || null,
            lane_history:
              row.lane_sample_size != null && row.lane_sample_size !== ''
                ? {
                    sample_size: Number(row.lane_sample_size),
                    p50_days: Number(row.lane_p50_days),
                    p80_days: Number(row.lane_p80_days),
                    p95_days: Number(row.lane_p95_days),
                  }
                : null,
          },
          is_overdue: isTrue(row.is_overdue),
          is_terminal: isTrue(row.is_terminal),
          urgency_score: row.urgency_score ? Number(row.urgency_score) : 0,
          status: {
            signals: row.signals,
            arrived_at: row.arrived_at,
            total_items_received: row.total_items_received,
          },
          tracking: row.shipment_tracking_details
            ? JSON.parse(row.shipment_tracking_details as string)
            : null,
        })),
      };
    },
  });
}