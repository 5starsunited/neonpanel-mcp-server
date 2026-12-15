import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { athenaBigintArray, athenaVarcharArray, runLakehouseQuery } from '../../supply_chain/lakehouse';
import {
  compareNullable,
  fetchManualForecastRowsByCompany,
  groupManualRuns,
  manualScenarioLabel,
  matchesScenarioSelector,
  round,
  unitPrice,
  type ForecastRow,
} from '../forecast-read';

type CompaniesWithPermissionResponse = {
  companies?: Array<{
    company_id?: number;
    companyId?: number;
    id?: number;
  }>;
};

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlNullableStringExpr(value: string | null | undefined): string {
  if (value === null || value === undefined) return 'CAST(NULL AS varchar)';
  const trimmed = String(value).trim();
  if (trimmed.length === 0) return 'CAST(NULL AS varchar)';
  return sqlStringLiteral(trimmed);
}

/** A run_selector bound as an Athena timestamp(3) literal (UTC, the zone the mart's updated_at is in). */
function parseRunBound(value: string | null | undefined): { sql: string; iso: string | null; invalid: boolean } {
  const empty = { sql: 'CAST(NULL AS timestamp(3))', iso: null, invalid: false };
  const trimmed = value?.trim();
  if (!trimmed) return empty;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00:00Z` : trimmed.replace(' ', 'T');
  const date = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : `${normalized}Z`);
  if (Number.isNaN(date.getTime())) return { ...empty, invalid: true };
  const text = date.toISOString().replace('T', ' ').slice(0, 23);
  return { sql: `TIMESTAMP '${text}'`, iso: text, invalid: false };
}

function sqlBooleanLiteral(value: boolean): string {
  return value ? 'TRUE' : 'FALSE';
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const querySchema = z
  .object({
    filters: z
      .object({
        company: z.string().optional(),
        company_id: z.coerce.number().int().min(1).optional(),

        inventory_ids: z.array(z.coerce.number().int().min(1)).min(1).max(10).optional(),
        sku: z.array(z.string()).min(1).max(10).optional(),
        marketplace: z.array(z.string()).min(1).max(1).optional(),
        country_code: z.array(z.string()).min(1).max(1).optional(),

        parent_asin: z.array(z.string()).min(1).max(10).optional(),
        product_family: z.array(z.string()).min(1).max(5).optional(),
        asin: z.array(z.string()).max(5).optional(),
        sales_channel: z.array(z.string()).optional(),
      })
      .catchall(z.unknown()),
    aggregation: z
      .object({
        group_by: z
          .array(z.enum(['company', 'brand', 'product_family', 'parent_asin', 'asin']))
          .optional(),
      })
      .optional(),
    country_code: z.array(z.string()).min(1).max(1).optional(),
    marketplace: z.array(z.string()).min(1).max(1).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200).optional(),
  })
  .strict();

const toolSpecificSchema = z
  .object({
    compare: z
      .object({
        mode: z.enum(['scenarios', 'runs', 'scenarios_and_runs']).default('scenarios').optional(),

        scenario_ids: z.array(z.coerce.number().int().min(1)).optional(),
        scenario_uuids: z.array(z.string()).optional(),
        scenario_names: z.array(z.string()).optional(),

        run_selector: z
          .object({
            type: z.enum(['latest_n', 'date_range']).default('latest_n').optional(),
            n: z.coerce.number().int().min(1).max(10).default(3).optional(),
            updated_at_from: z.string().optional(),
            updated_at_to: z.string().optional(),
          })
          .default({ type: 'latest_n', n: 3 })
          .optional(),

        include_actuals: z.boolean().default(true).optional(),

        period: z
          .object({
            start: z.string().optional(),
            end: z.string().optional(),
          })
          .optional(),

        debug_sql: z.boolean().optional(),
      })
      .default({ mode: 'scenarios', include_actuals: true, run_selector: { type: 'latest_n', n: 3 } })
      .optional(),
  })
  .strict();

const inputSchema = z
  .object({
    query: querySchema,
    tool_specific: toolSpecificSchema.optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeCompanyId(filters: any): { companyId?: number; error?: string } {
  const companyId = filters.company_id ? Number(filters.company_id) : undefined;
  if (companyId && Number.isFinite(companyId) && companyId > 0) {
    return { companyId: Math.trunc(companyId) };
  }

  if (typeof filters.company === 'string' && filters.company.trim().length > 0) {
    const raw = filters.company.trim();
    if (!/^\d+$/.test(raw)) {
      return {
        error:
          'query.filters.company must be a numeric string (company_id). Do not pass a company name. Call account_list_companies and use query.filters.company_id.',
      };
    }
    return { companyId: Math.trunc(Number(raw)) };
  }

  return {};
}

async function getAllowedCompanyIds(requestedCompanyId: number, context: ToolExecutionContext) {
  const permission = 'view:quicksight_group.sales_and_marketing_new';
  const permissionResponse = await neonPanelRequest<CompaniesWithPermissionResponse>({
    token: context.userToken,
    path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
  });

  const permittedCompanyIds = (permissionResponse.companies ?? [])
    .map((c) => c.company_id ?? c.companyId ?? c.id)
    .filter((id): id is number => typeof id === 'number' && Number.isFinite(id) && id > 0);

  const allowedCompanyIds = permittedCompanyIds.includes(requestedCompanyId) ? [requestedCompanyId] : [];
  return { permittedCompanyIds, allowedCompanyIds };
}

// ---------------------------------------------------------------------------
// Group-by dimension helpers (shared pattern with list_latest tool)
// ---------------------------------------------------------------------------

type DimColumn = { baseExpr: string; alias: string };

function buildGroupByDimensions(groupBy: string[]): DimColumn[] {
  const dims: DimColumn[] = [
    { baseExpr: 'b.company_id', alias: 'company_id' },
  ];

  for (const key of groupBy) {
    switch (key) {
      case 'company':
        break; // already included
      case 'brand':
        dims.push({ baseExpr: "COALESCE(b.brand, '__UNKNOWN__')", alias: 'brand' });
        break;
      case 'product_family':
        dims.push({ baseExpr: "COALESCE(b.product_family, '__UNKNOWN__')", alias: 'product_family' });
        break;
      case 'parent_asin':
        dims.push({ baseExpr: "COALESCE(b.parent_asin, '__UNKNOWN__')", alias: 'parent_asin' });
        break;
      case 'asin':
        dims.push({ baseExpr: "COALESCE(b.child_asin, '__UNKNOWN__')", alias: 'child_asin' });
        break;
    }
  }

  return dims;
}

function buildGroupTemplateVars(dims: DimColumn[]): Record<string, string> {
  return {
    group_select_base: dims.map((d) => `${d.baseExpr} AS ${d.alias}`).join(',\n    '),
    group_by_clause_base: dims.map((d) => d.baseExpr).join(', '),
    group_select_raw: dims.map((d) => `latest_rows.${d.alias}`).join(', '),
  };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerForecastingCompareSalesForecastScenariosTool(registry: ToolRegistry) {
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
    name: 'forecasting_compare_sales_forecast_scenarios',
    description:
      'Deep-dive comparison across forecast scenarios and/or run history; overlays actuals by default. Use country_code (e.g., US/UK/AU) for SKU-based lookups.',
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const filters = (parsed.query.filters ?? {}) as any;
      const toolSpecific = parsed.tool_specific ?? {};
      const compare = toolSpecific.compare ?? {};

      const warnings: string[] = [];

      // ---- Company ID resolution ----
      const { companyId, error } = normalizeCompanyId(filters);
      if (error) {
        return { rows: [], meta: { warnings, error } };
      }
      if (!companyId) {
        return {
          rows: [],
          meta: {
            warnings,
            error: 'query.filters.company_id is required for authorization (or query.filters.company as numeric string).',
          },
        };
      }

      // ---- Selector parsing ----
      const inventoryIds = Array.isArray(filters.inventory_ids)
        ? filters.inventory_ids
            .map((n: any) => Number(n))
            .filter((n: number) => Number.isFinite(n) && n > 0)
            .slice(0, 10)
        : [];

      const skuList = Array.isArray(filters.sku)
        ? filters.sku
            .map((s: any) => String(s).trim())
            .filter((s: string) => s.length > 0)
            .slice(0, 10)
        : [];

      const countryCodeRaw = Array.isArray(filters.country_code)
        ? String(filters.country_code[0] ?? '').trim()
        : Array.isArray(filters.marketplace)
          ? String(filters.marketplace[0] ?? '').trim()
          : Array.isArray(parsed.query.country_code)
            ? String(parsed.query.country_code[0] ?? '').trim()
            : Array.isArray(parsed.query.marketplace)
              ? String(parsed.query.marketplace[0] ?? '').trim()
              : '';

      const parentAsins = Array.isArray(filters.parent_asin)
        ? filters.parent_asin
            .map((s: any) => String(s).trim())
            .filter((s: string) => s.length > 0)
            .slice(0, 10)
        : [];

      const productFamilies = Array.isArray(filters.product_family)
        ? filters.product_family
            .map((s: any) => String(s).trim())
            .filter((s: string) => s.length > 0)
            .slice(0, 5)
        : [];

      const selectorFlags = {
        inventory: inventoryIds.length > 0,
        sku: skuList.length > 0,
        parent_asin: parentAsins.length > 0,
        product_family: productFamilies.length > 0,
      };

      const activeSelectors = Object.entries(selectorFlags)
        .filter(([, active]) => active)
        .map(([key]) => key);

      // ---- Aggregation mode ----
      const validGroupByKeys = new Set(['company', 'brand', 'product_family', 'parent_asin', 'asin']);
      const groupBy = [...new Set((parsed.query.aggregation?.group_by ?? []).filter((g) => validGroupByKeys.has(g)))];
      const isAggregated = groupBy.length > 0;
      const useAllCompanyItems = isAggregated && activeSelectors.length === 0;

      if (activeSelectors.length === 0 && !isAggregated) {
        return {
          rows: [],
          meta: {
            warnings,
            error:
              'Item selector required: inventory_ids OR (sku + country_code) OR parent_asin OR product_family must be provided.',
          },
        };
      }

      if (activeSelectors.length > 1) {
        return {
          rows: [],
          meta: {
            warnings,
            error: `Provide exactly one selector type. Found: ${activeSelectors.join(', ')}. Precedence is inventory_ids > sku > parent_asin > product_family.`,
          },
        };
      }

      if (selectorFlags.sku && countryCodeRaw.length === 0) {
        return {
          rows: [],
          meta: {
            warnings,
            error: 'query.filters.country_code (or marketplace) is required when selecting by sku.',
          },
        };
      }

      // A selector matches the dataset / method (rwlt_monthly_plan), scenario uuid, scenario name or
      // id, or the 'manual:<uuid>' label. scenario_ids, when given, take precedence over the others.
      const scenarioIds = (Array.isArray(compare.scenario_ids) ? compare.scenario_ids : []).map((id: number) => String(Math.trunc(id)));
      const scenarioSelectors = (
        scenarioIds.length > 0
          ? scenarioIds
          : [
              ...(Array.isArray(compare.scenario_names) ? compare.scenario_names : []),
              ...(Array.isArray(compare.scenario_uuids) ? compare.scenario_uuids : []),
            ]
      )
        .map((value: unknown) => String(value).trim())
        .filter((value: string) => value.length > 0);

      // ---- Authorization ----
      const { permittedCompanyIds, allowedCompanyIds } = await getAllowedCompanyIds(companyId, context);
      if (permittedCompanyIds.length === 0 || allowedCompanyIds.length === 0) {
        return { rows: [], meta: { warnings, error: 'Not authorized for requested company_id.' } };
      }

      // ---- Limits ----
      const limit = Math.min(500, parsed.query.limit ?? 200);
      const selectorCount = selectorFlags.inventory
        ? inventoryIds.length
        : selectorFlags.sku
          ? skuList.length
          : selectorFlags.parent_asin
            ? parentAsins.length
            : selectorFlags.product_family
              ? productFamilies.length
              : 0;
      const fallbackMaxItems = Math.min(limit, 20);
      const maxItems =
        useAllCompanyItems
          ? 0
          : selectorFlags.inventory || selectorFlags.sku
          ? Math.max(1, Math.min(selectorCount, 20))
          : Math.max(1, fallbackMaxItems);
      const rowsPerItemEstimate = isAggregated ? 150 : 250;
      const rowLimit = Math.min(5000, Math.max(limit, maxItems * rowsPerItemEstimate));
      const maxRows = rowLimit;
      const debugSqlEnabled = Boolean(compare.debug_sql);

      const compareMode = String(compare.mode ?? 'scenarios');
      const runSelectorType = String(compare.run_selector?.type ?? 'latest_n');
      const updatedAtFrom = parseRunBound(compare.run_selector?.updated_at_from ?? null);
      const updatedAtTo = parseRunBound(compare.run_selector?.updated_at_to ?? null);
      if (updatedAtFrom.invalid || updatedAtTo.invalid) {
        warnings.push('compare.run_selector.updated_at_from / updated_at_to could not be parsed as a timestamp and was ignored.');
      }
      const salesChannels: string[] = (Array.isArray(filters.sales_channel) ? filters.sales_channel : [])
        .map((s: any) => String(s).trim().toLowerCase())
        .filter((s: string) => s.length > 0);
      const includeActuals = Boolean(compare.include_actuals ?? true);
      const periodStart = compare.period?.start?.trim() || null;
      const periodEnd = compare.period?.end?.trim() || null;

      // ---- Template variables ----
      const itemsTemplate = await loadTextFile(path.join(__dirname, 'items.sql'));
      const itemsSql = renderSqlTemplate(itemsTemplate, {
        company_ids_array: athenaBigintArray(allowedCompanyIds),
        inventory_ids_array: athenaBigintArray(inventoryIds),
        sku_array: athenaVarcharArray(skuList),
        sku_lower_array: athenaVarcharArray(skuList.map((s: string) => s.toLowerCase())),
        sku_normalized_array: athenaVarcharArray(skuList.map((s: string) => s.trim().toLowerCase())),
        marketplace_lower_sql: sqlNullableStringExpr(countryCodeRaw.trim().toLowerCase()),
        parent_asins_array: athenaVarcharArray(parentAsins),
        parent_asins_lower_array: athenaVarcharArray(parentAsins.map((s: string) => s.toLowerCase())),
        product_families_array: athenaVarcharArray(productFamilies),
        product_families_lower_array: athenaVarcharArray(productFamilies.map((s: string) => s.toLowerCase())),
        apply_inventory_id_filter_sql: sqlBooleanLiteral(selectorFlags.inventory),
        apply_sku_filter_sql: sqlBooleanLiteral(selectorFlags.sku),
        apply_parent_asin_filter_sql: sqlBooleanLiteral(selectorFlags.parent_asin),
        apply_product_family_filter_sql: sqlBooleanLiteral(selectorFlags.product_family),
        apply_all_items_filter_sql: sqlBooleanLiteral(useAllCompanyItems),
        max_items: maxItems,
      });

      const templateVars: Record<string, string | number> = {
        items_sql: itemsSql,
        company_ids_array: athenaBigintArray(allowedCompanyIds),
        scenario_selectors_array: athenaVarcharArray(scenarioSelectors.map((s: string) => s.toLowerCase())),
        sales_channels_array: athenaVarcharArray(salesChannels),
        compare_mode_sql: sqlStringLiteral(compareMode),
        run_selector_type_sql: sqlStringLiteral(runSelectorType),
        run_latest_n: Number(compare.run_selector?.n ?? 3),
        updated_at_from_sql: updatedAtFrom.sql,
        updated_at_to_sql: updatedAtTo.sql,
        include_actuals_sql: sqlBooleanLiteral(includeActuals),
        period_start_sql: sqlNullableStringExpr(periodStart),
        period_end_sql: sqlNullableStringExpr(periodEnd),
        limit_top_n: Number(rowLimit),
      };

      const dims = buildGroupByDimensions(groupBy);
      const template = await loadTextFile(path.join(__dirname, isAggregated ? 'query_grouped.sql' : 'query.sql'));
      const renderedQuery = renderSqlTemplate(
        template,
        isAggregated ? { ...templateVars, ...buildGroupTemplateVars(dims) } : templateVars,
      );

      // ---- Automatic runs and actuals (Athena), selected items, manual forecasts (Forecast API) ----
      const [autoResult, itemResult, manualByCompany] = await Promise.all([
        runLakehouseQuery(renderedQuery, maxRows),
        runLakehouseQuery(itemsSql, MAX_ITEMS),
        fetchManualForecastRowsByCompany(context.userToken, allowedCompanyIds, skuList.length === 1 ? { sku: skuList[0] } : {}, warnings),
      ]);

      const manualRows = selectManualCompareRows(manualByCompany.get(companyId) ?? [], {
        scenarioSelectors,
        compareMode,
        runSelectorType,
        latestN: Number(compare.run_selector?.n ?? 3),
        updatedAtFrom: updatedAtFrom.iso,
        updatedAtTo: updatedAtTo.iso,
        periodStart,
        periodEnd,
        salesChannels,
      });
      const items = itemResult.rows as Array<Record<string, unknown>>;
      const manualOutput = isAggregated
        ? groupManualCompareRows(manualRows, items, dims.map((d) => d.alias))
        : manualCompareDetailRows(manualRows, items);

      const rows = mergeCompareRows(autoResult.rows as Array<Record<string, unknown>>, manualOutput, rowLimit)
        // Defensive: enforce company_id filter client-side.
        .filter((r) => String(r.company_id) === String(companyId));

      return {
        rows,
        meta: {
          warnings,
          group_by: isAggregated ? groupBy : undefined,
          applied_compare: compare,
          debug_sql: debugSqlEnabled ? renderedQuery : undefined,
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// Manual forecasts (live NeonPanel Forecast API) in the comparison
// ---------------------------------------------------------------------------

const MAX_ITEMS = 10000;

export type ManualCompareSelection = {
  scenarioSelectors: string[];
  compareMode: string;
  runSelectorType: string;
  latestN: number;
  updatedAtFrom: string | null;
  updatedAtTo: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  salesChannels: string[];
};

/** Manual rows that join the comparison, each labelled with its run (one per manual scenario). */
export type ManualCompareRow = ForecastRow & { scenario_label: string; run_updated_at: string | null };

/**
 * Each manual scenario is one series 'manual:<scenario_uuid>' with a single run dated by its newest
 * row, so latest_n always keeps it and date_range keeps it when that date is in range.
 */
export function selectManualCompareRows(rows: ForecastRow[], selection: ManualCompareSelection): ManualCompareRow[] {
  if (selection.compareMode === 'runs' && selection.scenarioSelectors.length === 0) return [];
  if (selection.runSelectorType === 'latest_n' && selection.latestN < 1) return [];
  const selected: ManualCompareRow[] = [];
  for (const run of groupManualRuns(rows)) {
    const label = manualScenarioLabel(run);
    if (!matchesScenarioSelector(selection.scenarioSelectors, run.rows[0], [label])) continue;
    if (selection.runSelectorType === 'date_range') {
      if (selection.updatedAtFrom && (run.updated_at ?? '') < selection.updatedAtFrom) continue;
      if (selection.updatedAtTo && (run.updated_at ?? '') >= selection.updatedAtTo) continue;
    }
    for (const row of run.rows) {
      if (selection.periodStart && row.forecast_period < selection.periodStart) continue;
      if (selection.periodEnd && row.forecast_period > selection.periodEnd) continue;
      if (selection.salesChannels.length > 0 && !selection.salesChannels.includes((row.sales_channel ?? '').trim().toLowerCase())) continue;
      selected.push({ ...row, scenario_label: label, run_updated_at: run.updated_at });
    }
  }
  return selected;
}

type Totals = { units: number; sales: number; inventoryIds: Set<unknown>; skus: Set<unknown> };

function totalsFields(totals: Totals) {
  return {
    units_sold: Math.round(totals.units),
    sales_amount: round(totals.sales, 2),
    unit_price: unitPrice(totals.units, totals.sales),
  };
}

function accumulate<T extends Record<string, unknown>>(
  rows: ManualCompareRow[],
  items: Array<Record<string, unknown>>,
  keyFields: (item: Record<string, unknown>, row: ManualCompareRow) => T,
): Array<{ fields: T; totals: Totals }> {
  const byItem = new Map(items.map((item) => [`${item.company_id}:${item.inventory_id}`, item]));
  const groups = new Map<string, { fields: T; totals: Totals }>();
  for (const row of rows) {
    const item = byItem.get(`${row.company_id}:${row.inventory_id}`);
    if (!item) continue;
    const fields = keyFields(item, row);
    const key = JSON.stringify(fields);
    let group = groups.get(key);
    if (!group) {
      group = { fields, totals: { units: 0, sales: 0, inventoryIds: new Set(), skus: new Set() } };
      groups.set(key, group);
    }
    group.totals.units += row.units_sold;
    group.totals.sales += row.sales_amount;
    group.totals.inventoryIds.add(item.inventory_id);
    if (item.sku !== null && item.sku !== undefined) group.totals.skus.add(item.sku);
  }
  return [...groups.values()];
}

/** Detail rows (one per item x manual scenario x period x currency) of the selected items only. */
export function manualCompareDetailRows(rows: ManualCompareRow[], items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return accumulate(rows, items, (item, row) => ({
    company_id: item.company_id,
    inventory_id: item.inventory_id,
    sku: item.sku,
    marketplace: item.marketplace_key,
    child_asin: item.child_asin,
    parent_asin: item.parent_asin,
    asin: item.asin,
    product_name: item.product_name,
    product_family: item.product_family,
    brand: item.brand,
    snapshot_date: item.snapshot_date,
    series_type: 'forecast',
    scenario_name: row.scenario_label,
    run_updated_at: row.run_updated_at,
    period: row.forecast_period,
    currency: row.currency,
  })).map(({ fields, totals }) => {
    const { currency, ...rest } = fields;
    return { ...rest, ...totalsFields(totals), currency };
  });
}

/** Grouped rows of the manual scenarios, in the shape query_grouped.sql returns. */
export function groupManualCompareRows(
  rows: ManualCompareRow[],
  items: Array<Record<string, unknown>>,
  dimensionAliases: string[],
): Array<Record<string, unknown>> {
  const itemColumn: Record<string, string> = {
    company_id: 'company_id', brand: 'brand', product_family: 'product_family', parent_asin: 'parent_asin', child_asin: 'child_asin',
  };
  return accumulate(rows, items, (item, row) => {
    const fields: Record<string, unknown> = {};
    for (const alias of dimensionAliases) {
      const value = item[itemColumn[alias] ?? alias];
      fields[alias] = alias === 'company_id' ? value : value ?? '__UNKNOWN__';
    }
    return {
      ...fields,
      series_type: 'forecast',
      scenario_name: row.scenario_label,
      run_updated_at: row.run_updated_at,
      period: row.forecast_period,
      currency: row.currency,
    };
  }).map(({ fields, totals }) => ({
    ...fields,
    ...totalsFields(totals),
    inventory_count: totals.inventoryIds.size,
    sku_count: totals.skus.size,
  }));
}

/**
 * Automatic and manual rows in the comparison's order: the most recent `limit` rows (period DESC,
 * scenario, series, run DESC), returned chronologically.
 */
export function mergeCompareRows(
  autoRows: Array<Record<string, unknown>>,
  manualRows: Array<Record<string, unknown>>,
  limit: number,
): Array<Record<string, unknown>> {
  const order = (periodDirection: 'asc' | 'desc') => (a: Record<string, unknown>, b: Record<string, unknown>) =>
    compareNullable(a.period, b.period, periodDirection) ||
    compareNullable(a.scenario_name, b.scenario_name) ||
    compareNullable(a.series_type, b.series_type) ||
    compareNullable(a.run_updated_at, b.run_updated_at, 'desc');
  return [...autoRows, ...manualRows].sort(order('desc')).slice(0, limit).sort(order('asc'));
}
