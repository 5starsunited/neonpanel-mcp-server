import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runClickHouseQuery } from '../../../../../clients/clickhouse';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import type { ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { buildItemPresentation } from '../../../runtime/presentation';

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

function toInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.trunc(n);
}

function sanitizeSnapshot(record: Record<string, unknown>): Record<string, unknown> {
  const snapshot: Record<string, unknown> = { ...record };

  // Drop Amazon-provided ship-by dates from the dataset output. They are often forward-looking
  // even when the item is overdue, which creates UX confusion.
  delete snapshot.recommended_ship_by_date;
  delete snapshot.recommended_ship_date;
  delete snapshot.recommendedShipByDate;
  delete snapshot.recommendedShipDate;

  // Rename Amazon-provided replenishment quantity for clarity.
  if (
    snapshot.recommended_by_amazon_replenishment_quantity === undefined &&
    snapshot.recommended_replenishment_qty !== undefined
  ) {
    snapshot.recommended_by_amazon_replenishment_quantity = snapshot.recommended_replenishment_qty;
    delete snapshot.recommended_replenishment_qty;
  }

  // Naming fix: this metric represents average *purchase* price.
  // The upstream snapshot column is average_item_price; expose as average_purchase_price.
  if (snapshot.average_purchase_price === undefined && snapshot.average_item_price !== undefined) {
    snapshot.average_purchase_price = snapshot.average_item_price;
  }
  if (snapshot.average_purchase_price === undefined && snapshot.averageItemPrice !== undefined) {
    snapshot.average_purchase_price = snapshot.averageItemPrice;
  }

  delete snapshot.average_item_price;
  delete snapshot.averageItemPrice;

  return snapshot;
}

function sqlEscapeString(value: string): string {
  return value.replace(/'/g, "''");
}

function sqlStringLiteral(value: string): string {
  return `'${sqlEscapeString(value)}'`;
}

function sqlCompanyIdArrayExpr(values: number[]): string {
  // ClickHouse: compared against toUInt64(pil.company_id).
  if (values.length === 0) return "CAST([], 'Array(UInt64)')";
  return `CAST([${values.map((n) => String(Math.trunc(n))).join(',')}], 'Array(UInt64)')`;
}

/**
 * ClickHouse returns typed JSON (numbers, nulls). The Athena-backed version of this tool
 * returned every snapshot column as a string (or null), and that is the shape callers rely
 * on, so scalar values are stringified to keep the output contract unchanged.
 */
function toAthenaShapedRow(row: Record<string, unknown>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) out[key] = null;
    else if (typeof value === 'string') out[key] = value;
    else if (typeof value === 'object') out[key] = JSON.stringify(value);
    else out[key] = String(value);
  }
  return out;
}

async function runSnapshotQuery(query: string): Promise<Array<Record<string, string | null>>> {
  const result = await runClickHouseQuery({ query });
  return (result.rows ?? []).map(toAthenaShapedRow);
}

const inputSchema = z.object({
  sku: z.string().min(1).optional(),
  marketplace: z.enum(['US', 'UK']).optional(),
  company_id: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(25).default(5).optional(),
  debug: z.boolean().default(false).optional(),
});

export function registerSupplyChainInspectInventorySkuSnapshotTool(registry: ToolRegistry) {
  const toolJsonPath = path.join(__dirname, 'tool.json');
  const sqlPath = path.join(__dirname, 'query.sql');

  let specJson: ToolSpecJson | undefined;
  try {
    if (fs.existsSync(toolJsonPath)) {
      specJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf8')) as ToolSpecJson;
    }
  } catch {
    specJson = undefined;
  }

  registry.register({
    name: 'supply_chain_inspect_inventory_sku_snapshot',
    description: 'Inventory SKU deep dive (raw snapshot inspection) for a specific SKU + marketplace.',
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);

      // Permission gate - user needs at least ONE of these permissions
      const permissions = [
        'view:quicksight_group.inventory_management_new',
        'view:quicksight_group.finance-new',
      ];

      const allPermittedCompanyIds = new Set<number>();
      for (const permission of permissions) {
        try {
          const permissionResponse = await neonPanelRequest<CompaniesWithPermissionResponse>({
            token: context.userToken,
            path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
          });

          const permittedCompanies = (permissionResponse.companies ?? []).filter(
            (c): c is { company_id?: number; companyId?: number; id?: number } => c !== null && typeof c === 'object',
          );

          permittedCompanies.forEach((c) => {
            const id = c.company_id ?? c.companyId ?? c.id;
            if (typeof id === 'number' && Number.isFinite(id) && id > 0) {
              allPermittedCompanyIds.add(id);
            }
          });
        } catch (err) {
          // Continue if one permission check fails
        }
      }

      const permittedCompanyIds = Array.from(allPermittedCompanyIds);
      const requestedCompanyIds = parsed.company_id ? [parsed.company_id] : permittedCompanyIds;
      const allowedCompanyIds = requestedCompanyIds.filter((id) => permittedCompanyIds.includes(id));

      const limit = parsed.limit ?? 5;

      const includeDiagnostics = parsed.debug === true;

      // If auth yields no companies, return diagnostics (do not query the snapshot).
      if (permittedCompanyIds.length === 0 || allowedCompanyIds.length === 0) {
        return {
          items: [],
          diagnostics: {
            permitted_company_ids_count: permittedCompanyIds.length,
            allowed_company_ids: allowedCompanyIds.slice(0, 50),
          },
        };
      }

      const template = await loadTextFile(sqlPath);
      const query = renderSqlTemplate(template, {
        company_ids_array: sqlCompanyIdArrayExpr(allowedCompanyIds),
        sku_sql: sqlStringLiteral(parsed.sku ?? ''),
        marketplace_sql: sqlStringLiteral(parsed.marketplace ?? ''),
        apply_sku_filter_sql: parsed.sku ? 'TRUE' : 'FALSE',
        apply_marketplace_filter_sql: parsed.marketplace ? 'TRUE' : 'FALSE',
        limit_top_n: Number(limit),
      });

      const rows = await runSnapshotQuery(query);
      const shouldComputeDiagnostics = includeDiagnostics || rows.length === 0;

      let diagnostics:
        | {
            permitted_company_ids_count: number;
            allowed_company_ids: number[];
            selected_snapshot_partition?: { year?: string; month?: string; day?: string };
            available_countries_for_sku?: string[];
            sample_row_present?: boolean;
            sample_country?: string;
          }
        | undefined;

      if (shouldComputeDiagnostics) {
        // 1) Determine selected snapshot partition for these allowed companies.
        const latestSnapshotQuery = renderSqlTemplate(
          `SELECT pil.year AS year, pil.month AS month, pil.day AS day
FROM etl.inventory_planning_snapshot AS pil
WHERE has({{company_ids_array}}, toUInt64(pil.company_id))
GROUP BY pil.year, pil.month, pil.day
ORDER BY toInt32(pil.year) DESC, toInt32(pil.month) DESC, toInt32(pil.day) DESC
LIMIT 1`,
          {
            company_ids_array: sqlCompanyIdArrayExpr(allowedCompanyIds),
          },
        );

        const latestRow = (await runSnapshotQuery(latestSnapshotQuery))[0];
        const selected_snapshot_partition = latestRow
          ? {
              year: (latestRow.year ?? undefined) as string | undefined,
              month: (latestRow.month ?? undefined) as string | undefined,
              day: (latestRow.day ?? undefined) as string | undefined,
            }
          : undefined;

        // 1b) Probe whether that partition has any rows for allowed companies (fast existence check).
        let sample_row_present: boolean | undefined;
        let sample_country: string | undefined;
        if (selected_snapshot_partition?.year && selected_snapshot_partition?.month && selected_snapshot_partition?.day) {
          const sampleRowQuery = renderSqlTemplate(
            `SELECT pil.country AS country
FROM etl.inventory_planning_snapshot AS pil
WHERE
  has({{company_ids_array}}, toUInt64(pil.company_id))
  AND pil.year = {{year_sql}} AND pil.month = {{month_sql}} AND pil.day = {{day_sql}}
LIMIT 1`,
            {
              company_ids_array: sqlCompanyIdArrayExpr(allowedCompanyIds),
              year_sql: sqlStringLiteral(selected_snapshot_partition.year),
              month_sql: sqlStringLiteral(selected_snapshot_partition.month),
              day_sql: sqlStringLiteral(selected_snapshot_partition.day),
            },
          );

          const sr = (await runSnapshotQuery(sampleRowQuery))[0];
          sample_row_present = !!sr;
          sample_country = (sr?.country ?? undefined) as string | undefined;
        }

        // 2) If we have a snapshot partition, list available countries for this SKU (ignoring marketplace filter).
        let available_countries_for_sku: string[] | undefined;
        if (
          parsed.sku &&
          selected_snapshot_partition?.year &&
          selected_snapshot_partition?.month &&
          selected_snapshot_partition?.day
        ) {
          const skuCountriesQuery = renderSqlTemplate(
            `SELECT DISTINCT pil.country AS country
FROM etl.inventory_planning_snapshot AS pil
WHERE
  has({{company_ids_array}}, toUInt64(pil.company_id))
  AND pil.year = {{year_sql}} AND pil.month = {{month_sql}} AND pil.day = {{day_sql}}
  AND upper(trimBoth(replaceRegexpAll(coalesce(pil.sku, ''), '[‐‑‒–—−]', '-')))
      = upper(trimBoth(replaceRegexpAll({{sku_sql}}, '[‐‑‒–—−]', '-')))
LIMIT 50`,
            {
              company_ids_array: sqlCompanyIdArrayExpr(allowedCompanyIds),
              sku_sql: sqlStringLiteral(parsed.sku),
              year_sql: sqlStringLiteral(selected_snapshot_partition.year),
              month_sql: sqlStringLiteral(selected_snapshot_partition.month),
              day_sql: sqlStringLiteral(selected_snapshot_partition.day),
            },
          );

          available_countries_for_sku = (await runSnapshotQuery(skuCountriesQuery))
            .map((r) => r.country)
            .filter((c): c is string => typeof c === 'string' && c.length > 0);
        }

        diagnostics = {
          permitted_company_ids_count: permittedCompanyIds.length,
          allowed_company_ids: allowedCompanyIds.slice(0, 50),
          selected_snapshot_partition,
          available_countries_for_sku,
          sample_row_present,
          sample_country,
        };
      }

      const items = rows.map((row) => {
        const record = row as Record<string, unknown>;

        const item_ref = {
          company_id: toInt(record.company_id) ?? undefined,
          inventory_id: toInt(record.item_ref_inventory_id) ?? undefined,
          sku: (record.item_ref_sku ?? undefined) as string | undefined,
          asin: (record.item_ref_asin ?? undefined) as string | undefined,
          marketplace: (record.item_ref_marketplace ?? undefined) as 'US' | 'UK' | undefined,
          item_name: (record.item_ref_item_name ?? undefined) as string | undefined,
          item_icon_url: (record.item_ref_item_icon_url ?? undefined) as string | undefined,
        };

        const snapshot_partition = {
          year: (record.snapshot_year ?? record.year ?? undefined) as string | undefined,
          month: (record.snapshot_month ?? record.month ?? undefined) as string | undefined,
          day: (record.snapshot_day ?? record.day ?? undefined) as string | undefined,
        };

        const sales_forecast_scenario = {
          id: toInt(record.sales_forecast_scenario_id) ?? undefined,
          name: (record.sales_forecast_scenario_name ?? undefined) as string | undefined,
          uuid: (record.sales_forecast_scenario_uuid ?? undefined) as string | undefined,
        };

        return {
          item_ref,
          presentation: buildItemPresentation({
            sku: item_ref.sku,
            asin: item_ref.asin,
            inventory_id: item_ref.inventory_id,
            marketplace_code: item_ref.marketplace,
            image_url: item_ref.item_icon_url,
            image_source_field: 'item_ref.item_icon_url',
          }),
          sales_forecast_scenario,
          snapshot_partition,
          snapshot: sanitizeSnapshot(record),
        };
      });

      return diagnostics ? { items, diagnostics } : { items };
    },
  });
}
