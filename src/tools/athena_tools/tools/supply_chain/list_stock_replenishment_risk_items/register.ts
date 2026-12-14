import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { athenaBigintArray, athenaVarcharArray, runLakehouseQuery } from '../lakehouse';
import { applySelectFields } from '../../brand_analytics/select-fields';

type CompaniesWithPermissionResponse = {
  companies?: Array<{
    company_id?: number;
    companyId?: number;
    id?: number;
  }>;
};

function sqlEscapeString(value: string): string {
  return value.replace(/'/g, "''");
}

function sqlStringLiteral(value: string): string {
  return `'${sqlEscapeString(value)}'`;
}

function sqlVarcharArrayExpr(values: string[]): string {
  return athenaVarcharArray(values);
}

function sqlCompanyIdArrayExpr(values: number[]): string {
  return athenaBigintArray(values);
}

function sqlBooleanLiteral(value: boolean): string {
  return value ? 'true' : 'false';
}

function sqlIntegerLiteral(value: number): string {
  return String(Math.trunc(value));
}

function sqlDoubleLiteral(value: number): string {
  return String(value);
}

// Output columns callers may sort by. Risk tiers sort by severity (high first when ascending).
const SORTABLE_FIELDS: Record<string, string> = {
  stockout_risk_tier: 'stockout_risk_rank',
  supply_buffer_risk_tier: 'supply_buffer_risk_rank',
  sku: 'sku',
  country_code: 'country_code',
  child_asin: 'child_asin',
  brand: 'brand',
  product_family: 'product_family',
  revenue_abcd_class: 'revenue_abcd_class',
  current_fba_stock: 'current_fba_stock',
  warehouse_stock: 'warehouse_stock',
  warehouse_transfer_stock: 'warehouse_transfer_stock',
  total_available_stock: 'total_available_stock',
  sales_velocity_30d: 'sales_velocity_30d',
  sales_velocity_7d: 'sales_velocity_7d',
  sales_velocity_3d: 'sales_velocity_3d',
  weighted_velocity: 'weighted_velocity',
  inbound_units: 'inbound_units',
  inbound_forecastable_units: 'inbound_forecastable_units',
  inbound_unestimated_units: 'inbound_unestimated_units',
  inbound_shipment_count: 'inbound_shipment_count',
  inbound_overdue_units: 'inbound_overdue_units',
  inbound_p50_days: 'inbound_p50_days',
  inbound_p80_days: 'inbound_p80_days',
  inbound_p95_days: 'inbound_p95_days',
  stockout_gap_days_p50: 'stockout_gap_days_p50',
  stockout_gap_days_p80: 'stockout_gap_days_p80',
  stockout_gap_days_p95: 'stockout_gap_days_p95',
  fba_days_of_supply: 'fba_days_of_supply',
  total_supply_days: 'total_supply_days',
};

const DEFAULT_ORDER_BY = 'stockout_risk_rank ASC, supply_buffer_risk_rank ASC, stockout_gap_days_p80 DESC';

export function buildOrderByClause(
  sort: { field?: string; direction?: 'asc' | 'desc'; nulls?: 'first' | 'last' } | undefined,
): { clause: string; applied: { field: string; direction: 'asc' | 'desc' }; warning?: string } {
  const defaultApplied = { field: 'stockout_risk_tier', direction: 'asc' as const };
  const field = sort?.field?.trim();
  if (!field) return { clause: DEFAULT_ORDER_BY, applied: defaultApplied };
  const column = SORTABLE_FIELDS[field];
  if (!column) {
    return {
      clause: DEFAULT_ORDER_BY,
      applied: defaultApplied,
      warning: `sort.field '${field}' is not sortable; allowed: ${Object.keys(SORTABLE_FIELDS).join(', ')}. Default order used.`,
    };
  }
  const direction = sort?.direction === 'desc' ? 'desc' : 'asc';
  const nulls = sort?.nulls === 'first' ? 'NULLS FIRST' : 'NULLS LAST';
  // Tie-break with the default risk order so results stay stable.
  return {
    clause: `${column} ${direction.toUpperCase()} ${nulls}, ${DEFAULT_ORDER_BY}`,
    applied: { field, direction },
  };
}

export const inputSchema = z
  .object({
    // --- Selector filters & pagination ---
    company_id: z.coerce.number().int().min(1),
    brand: z.array(z.string()).optional(),
    marketplace: z.array(z.string()).optional(),
    marketplaces: z.array(z.string()).optional(),
    product_family: z.array(z.string()).optional(),
    parent_asin: z.array(z.string()).optional(),
    asin: z.array(z.string()).optional(),
    sku: z.array(z.string()).optional(),
    inventory_id: z.array(z.string()).optional(),
    revenue_abcd_class: z.array(z.enum(['A', 'B', 'C', 'D'])).optional(),
    tags: z.array(z.string()).optional(),
    sort: z
      .object({
        field: z.string().optional(),
        direction: z.enum(['asc', 'desc']).default('asc').optional(),
        nulls: z.enum(['first', 'last']).default('last').optional(),
      })
      .optional(),
    select_fields: z.array(z.string()).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(50).optional(),
    cursor: z.string().optional(),
    // --- Replenishment analysis knobs ---
    min_days_of_supply: z.coerce.number().int().min(1).max(90).default(28).optional(),
    velocity_weighting: z
      .object({
        weight_30d: z.coerce.number().min(0).max(1).default(0.5).optional(),
        weight_7d: z.coerce.number().min(0).max(1).default(0.3).optional(),
        weight_3d: z.coerce.number().min(0).max(1).default(0.2).optional(),
      })
      .optional(),
    velocity_weighting_mode: z.enum(['balanced', 'conservative', 'aggressive']).optional(),
    include_warehouse_stock: z.boolean().default(true).optional(),
    include_inbound_details: z.boolean().default(true).optional(),
    p80_arrival_buffer_days: z.coerce.number().int().min(0).max(30).default(0).optional(),
    stockout_risk_filter: z.array(z.enum(['high', 'moderate', 'low', 'ok', 'unknown'])).optional(),
    supply_buffer_risk_filter: z.array(z.enum(['high', 'moderate', 'low', 'ok'])).optional(),
  })
  .strict();

const fallbackOutputSchema = { type: 'object', additionalProperties: true } as const;

async function getPermittedCompanyIds(context: ToolExecutionContext): Promise<number[]> {
  try {
    const permissions = [
      'view:quicksight_group.inventory_management_new',
      'view:quicksight_group.finance-new',
    ];

    const allPermittedCompanyIds = new Set<number>();
    for (const permission of permissions) {
      try {
        const response = await neonPanelRequest<CompaniesWithPermissionResponse>({
          token: context.userToken,
          path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
        });
        const companies = response.companies ?? [];
        companies.forEach((c) => {
          const id = c.company_id ?? c.companyId ?? c.id;
          if (typeof id === 'number' && id > 0) {
            allPermittedCompanyIds.add(id);
          }
        });
      } catch {
        // Continue if one permission check fails
      }
    }
    return Array.from(allPermittedCompanyIds);
  } catch {
    return [];
  }
}

function parseJsonField(value: unknown): unknown {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  // The query returns these objects as JSON strings (toJSONString).
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// Applies select_fields after enrichment so computed fields (po_recommended, parsed velocities) can be selected.
export function projectRiskItems(
  rows: Record<string, unknown>[],
  selectFields: string[] | undefined,
): { items: Record<string, unknown>[]; warning?: string } {
  const projected = applySelectFields(rows, selectFields);
  if (!projected._unrecognized_fields) return { items: projected.items };
  return {
    items: projected.items,
    warning: `select_fields not recognized: ${projected._unrecognized_fields.join(', ')}. Available: ${(projected._available_fields ?? []).join(', ')}.`,
  };
}

function enrichWithRecommendations(rows: any[]): any[] {
  return rows.map((row) => {
    const po_recommended =
      row.stockout_risk_tier === 'high' ||
      row.stockout_risk_tier === 'moderate' ||
      row.stockout_risk_tier === 'unknown' ||
      row.supply_buffer_risk_tier === 'high' ||
      row.supply_buffer_risk_tier === 'moderate';

    return {
      ...row,
      stockout_critical_velocity: parseJsonField(row.stockout_critical_velocity),
      supply_buffer_critical_velocity: parseJsonField(row.supply_buffer_critical_velocity),
      po_recommended,
      po_recommendation_note: 'Review supply_chain_list_po_placement_candidates for PO details.',
    };
  });
}

export function registerSupplyChainListStockReplenishmentRiskItemsTool(registry: ToolRegistry) {
  const toolJsonPath = path.join(__dirname, 'tool.json');

  let specJson: ToolSpecJson | undefined;
  try {
    if (fs.existsSync(toolJsonPath)) {
      specJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf8')) as ToolSpecJson;
    }
  } catch {
    specJson = undefined;
  }

  registry.register({
    name: 'supply_chain_list_stock_replenishment_risk_items',
    description: 'List items at risk of stockout or insufficient days-of-supply with replenishment recommendations',
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? fallbackOutputSchema,
    specJson,
    execute: async (args: unknown, context: ToolExecutionContext): Promise<any> => {
      try {
        // Parse and validate input
        const parsed = inputSchema.parse(args);

        const permittedCompanyIds = await getPermittedCompanyIds(context);
        if (!permittedCompanyIds.includes(parsed.company_id)) {
          return {
            items: [],
            meta: {
              warnings: ['No authorized company found for company_id'],
              risk_distribution: {},
            },
          };
        }
        const companyIds = [parsed.company_id];

        // Load SQL template
        const sqlPath = path.join(__dirname, 'query.sql');
        const sqlTemplate = await loadTextFile(sqlPath);

        // Resolve velocity weights based on mode or custom weights
        const mode = parsed.velocity_weighting_mode ?? 'balanced';
        let weight30d = 0.5, weight7d = 0.3, weight3d = 0.2;
        
        if (mode === 'conservative') {
          weight30d = 0.7; weight7d = 0.2; weight3d = 0.1;
        } else if (mode === 'aggressive') {
          weight30d = 0.2; weight7d = 0.3; weight3d = 0.5;
        } else if (mode === 'balanced' || mode === 'custom') {
          // Use provided weights or defaults
          weight30d = parsed.velocity_weighting?.weight_30d ?? 0.5;
          weight7d = parsed.velocity_weighting?.weight_7d ?? 0.3;
          weight3d = parsed.velocity_weighting?.weight_3d ?? 0.2;
        }

        const marketplaceFilter = parsed.marketplace ?? parsed.marketplaces ?? [];
        const marketplaces = (Array.isArray(marketplaceFilter) ? marketplaceFilter : [marketplaceFilter])
          .filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v: string) => v.trim());

        const orderBy = buildOrderByClause(parsed.sort);
        const warnings = orderBy.warning ? [orderBy.warning] : [];

        // Render template with parameters
        const renderedSql = renderSqlTemplate(sqlTemplate, {
          company_ids_array: sqlCompanyIdArrayExpr(companyIds),
          skus_array: sqlVarcharArrayExpr(parsed.sku ?? []),
          inventory_ids_array: sqlVarcharArrayExpr(parsed.inventory_id ?? []),
          asins_array: sqlVarcharArrayExpr(parsed.asin ?? []),
          parent_asins_array: sqlVarcharArrayExpr(parsed.parent_asin ?? []),
          brands_array: sqlVarcharArrayExpr(parsed.brand ?? []),
          product_families_array: sqlVarcharArrayExpr(parsed.product_family ?? []),
          countries_array: sqlVarcharArrayExpr(marketplaces),
          revenue_abcd_classes_array: sqlVarcharArrayExpr(parsed.revenue_abcd_class ?? []),

          min_days_of_supply: sqlIntegerLiteral(parsed.min_days_of_supply ?? 28),
          p80_arrival_buffer_days: sqlIntegerLiteral(parsed.p80_arrival_buffer_days ?? 0),
          include_warehouse_stock: sqlBooleanLiteral(parsed.include_warehouse_stock ?? true),
          weight_30d: sqlDoubleLiteral(weight30d),
          weight_7d: sqlDoubleLiteral(weight7d),
          weight_3d: sqlDoubleLiteral(weight3d),
          stockout_risk_filter_array: sqlVarcharArrayExpr(parsed.stockout_risk_filter ?? []),
          supply_buffer_risk_filter_array: sqlVarcharArrayExpr(parsed.supply_buffer_risk_filter ?? []),

          limit_top_n: sqlIntegerLiteral(parsed.limit ?? 50),
          order_by_clause: orderBy.clause,
        });

        // Execute query
        const results = await runLakehouseQuery(renderedSql);

        if (!results?.rows || results.rows.length === 0) {
          return {
            items: [],
            meta: {
              applied_sort: orderBy.applied,
              selected_fields: parsed.select_fields,
              included_fields: [
                'inventory_id',
                'sku',
                'country_code',
                'current_fba_stock',
                'warehouse_stock',
                'warehouse_transfer_stock',
                'sales_velocity_30d',
                'inbound_units',
                'inbound_forecastable_units',
                'inbound_unestimated_units',
                'stockout_gap_days_p50',
                'stockout_gap_days_p80',
                'stockout_gap_days_p95',
                'days_of_supply_p50',
                'days_of_supply_p80',
                'days_of_supply_p95',
                'stockout_risk_tier',
                'supply_buffer_risk_tier',
                'recommendation',
              ],
              risk_distribution: { stockout_risk: {}, supply_buffer_risk: {} },
              warnings,
            },
          };
        }

        // Enrich with recommendations
        const enriched = enrichWithRecommendations(results.rows);

        // Compute risk distribution
        const risk_dist = {
          stockout_risk: { high: 0, moderate: 0, low: 0, ok: 0, unknown: 0 },
          supply_buffer_risk: { high: 0, moderate: 0, low: 0, ok: 0 },
        };
        for (const row of enriched) {
          const stockout_tier = row.stockout_risk_tier as string | undefined;
          const buffer_tier = row.supply_buffer_risk_tier as string | undefined;
          if (stockout_tier && stockout_tier in risk_dist.stockout_risk) {
            risk_dist.stockout_risk[stockout_tier as keyof typeof risk_dist.stockout_risk]++;
          }
          if (buffer_tier && buffer_tier in risk_dist.supply_buffer_risk) {
            risk_dist.supply_buffer_risk[buffer_tier as keyof typeof risk_dist.supply_buffer_risk]++;
          }
        }

        const projected = projectRiskItems(enriched, parsed.select_fields);
        if (projected.warning) warnings.push(projected.warning);
        const projectedFields = parsed.select_fields?.length ? Object.keys(projected.items[0] ?? {}) : undefined;

        return {
          items: projected.items,
          meta: {
            applied_sort: orderBy.applied,
            selected_fields: parsed.select_fields,
            included_fields: projectedFields ?? [
              'inventory_id',
              'sku',
              'child_asin',
              'parent_asin',
              'brand',
              'product_family',
              'product_name',
              'country_code',
              'current_fba_stock',
              'warehouse_stock',
              'warehouse_transfer_stock',
              'total_available_stock',
              'sales_velocity_30d',
              'sales_velocity_7d',
              'sales_velocity_3d',
              'weighted_velocity',
              'inbound_units',
              'inbound_forecastable_units',
              'inbound_unestimated_units',
              'inbound_p50_days',
              'inbound_p80_days',
              'inbound_p95_days',
              'inbound_shipment_count',
              'inbound_overdue_units',
              'stockout_gap_days_p50',
              'stockout_gap_days_p80',
              'stockout_gap_days_p95',
              'days_of_supply_p50',
              'days_of_supply_p80',
              'days_of_supply_p95',
              'fba_days_of_supply',
              'total_supply_days',
              'stockout_risk_tier',
              'supply_buffer_risk_tier',
              'stockout_critical_velocity',
              'supply_buffer_critical_velocity',
              'po_recommended',
              'po_recommendation_note',
            ],
            snapshot_date: enriched[0]?.snapshot_date ?? null,
            risk_distribution: risk_dist,
            warnings,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          items: [],
          meta: {
            warnings: [message],
            risk_distribution: { stockout_risk: {}, supply_buffer_risk: {} },
            error: message,
          },
        };
      }
    },
  });
}
