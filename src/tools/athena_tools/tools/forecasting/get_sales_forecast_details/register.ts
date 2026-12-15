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
  matchesScenarioSelector,
  parseJsonArray,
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

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const sharedQuerySchema = z
  .object({
    filters: z
      .object({
        company: z.string().optional(),
        company_id: z.coerce.number().int().min(1).optional(),
        brand: z.array(z.string()).optional(),
        marketplace: z.array(z.string()).optional(),
        sales_channel: z.array(z.string()).optional(),
        country_code: z.array(z.string()).optional(),
        currency: z.array(z.string()).optional(),
        product_family: z.array(z.string()).optional(),
        parent_asin: z.array(z.string()).optional(),
        asin: z.array(z.string()).optional(),
        sku: z.array(z.string()).optional(),
        revenue_abcd_class: z.array(z.enum(['A', 'B', 'C', 'D'])).optional(),
        pareto_abc_class: z.array(z.enum(['A', 'B', 'C'])).optional(),
        tags: z.array(z.string()).optional(),
      })
      .catchall(z.unknown())
      .optional(),
    aggregation: z
      .object({
        group_by: z
          .array(z.enum(['company', 'brand', 'marketplace', 'product_family', 'parent_asin', 'asin']))
          .optional(),
      })
      .optional(),
    sort: z
      .object({
        field: z.string().optional(),
        direction: z.enum(['asc', 'desc']).default('desc').optional(),
        nulls: z.enum(['first', 'last']).default('last').optional(),
      })
      .optional(),
    select_fields: z.array(z.string()).optional(),
    limit: z.coerce.number().int().min(1).default(50).optional(),
    cursor: z.string().optional(),
  })
  .strict();

const toolSpecificSchema = z
  .object({
    scenario_uuid: z.string().optional(),
    calc_period: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    horizon_months: z.coerce.number().int().min(1).max(24).default(24),
    include_plan_series: z.boolean().default(true),
    include_sales_history_signals: z.boolean().default(true),
    include_actuals: z.boolean().default(false),
    debug: z.boolean().default(false),
  })
  .strict();

const inputSchema = z
  .object({
    query: sharedQuerySchema,
    tool_specific: z.unknown().optional(),
  })
  .strict();

const fallbackOutputSchema = { type: 'object', additionalProperties: true } as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeCompanyIdFilters(filters: any): { companyId?: number; error?: string } {
  if (!filters) return {};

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

async function getAllowedCompanyIds(requestedCompanyId: number | undefined, context: ToolExecutionContext) {
  const permission = 'view:quicksight_group.sales_and_marketing_new';
  const permissionResponse = await neonPanelRequest<CompaniesWithPermissionResponse>({
    token: context.userToken,
    path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
  });

  const permittedCompanies = (permissionResponse.companies ?? []).filter(
    (c): c is { company_id?: number; companyId?: number; id?: number } => c !== null && typeof c === 'object',
  );

  const permittedCompanyIds = permittedCompanies
    .map((c) => c.company_id ?? c.companyId ?? c.id)
    .filter((id): id is number => typeof id === 'number' && Number.isFinite(id) && id > 0);

  const requestedCompanyIds = requestedCompanyId ? [requestedCompanyId] : permittedCompanyIds;
  const allowedCompanyIds = requestedCompanyIds.filter((id) => permittedCompanyIds.includes(id));

  return { permittedCompanyIds, allowedCompanyIds };
}


// ---------------------------------------------------------------------------
// Plan assembly: automatic plan (Athena) with manual forecasts (Forecast API) laid over it
// ---------------------------------------------------------------------------

type PlanPoint = { currency: string; period: string; units_sold: number; sales_amount: number };

type SelectedRun = {
  dataset: string | null;
  scenario_uuid: string | null;
  scenario_id: number | null;
  calc_period: string | null;
  updated_at: string | null;
  plan: PlanPoint[];
};

export type ManualSelection = { scenarios: string[]; calcPeriod?: string; salesChannels: string[]; countryCodes: string[] };

/** Per (currency, period) totals, sorted by period. */
function sumByCurrencyPeriod(points: PlanPoint[]): PlanPoint[] {
  const totals = new Map<string, PlanPoint>();
  for (const point of points) {
    const currency = point.currency ?? 'UNKNOWN';
    const key = `${currency}\u0000${point.period}`;
    const total = totals.get(key) ?? { currency, period: point.period, units_sold: 0, sales_amount: 0 };
    total.units_sold += Number(point.units_sold ?? 0) || 0;
    total.sales_amount += Number(point.sales_amount ?? 0) || 0;
    totals.set(key, total);
  }
  return [...totals.values()].sort((a, b) => a.period.localeCompare(b.period));
}

/**
 * The item's manual plan, if any: the newest manual scenario run among the rows that pass the run
 * selection (scenario, calc_period) and the sales channel / country filters. A manual forecast
 * outranks any automatic run regardless of age, the precedence selected_sales_forecast applies.
 */
export function selectManualRun(rows: ForecastRow[], selection: ManualSelection): SelectedRun | null {
  const eligible = rows.filter(
    (row) =>
      matchesScenarioSelector(selection.scenarios, row) &&
      (selection.salesChannels.length === 0 || selection.salesChannels.includes((row.sales_channel ?? '').trim().toLowerCase())) &&
      (selection.countryCodes.length === 0 || selection.countryCodes.includes((row.country_code ?? '').trim().toLowerCase())),
  );
  const runs = groupManualRuns(eligible)
    .filter((run) => !selection.calcPeriod || run.calc_period === selection.calcPeriod)
    .sort(
      (a, b) =>
        (b.calc_period ?? '').localeCompare(a.calc_period ?? '') ||
        (b.updated_at ?? '').localeCompare(a.updated_at ?? '') ||
        compareNullable(a.scenario_id, b.scenario_id),
    );
  const run = runs[0];
  if (!run) return null;
  return {
    dataset: 'manual',
    scenario_uuid: run.scenario_uuid,
    scenario_id: run.scenario_id,
    calc_period: run.calc_period,
    updated_at: run.updated_at,
    plan: sumByCurrencyPeriod(
      run.rows.map((row) => ({ currency: row.currency ?? 'UNKNOWN', period: row.forecast_period, units_sold: row.units_sold, sales_amount: row.sales_amount })),
    ),
  };
}

function seasonalityIndex(pattern: unknown, period: string): number {
  const month = Number(period.slice(5, 7));
  const parts = typeof pattern === 'string' ? pattern.split(';') : [];
  const value = Number.parseFloat(parts[month - 1] ?? '');
  return Number.isFinite(value) ? value : 1.0;
}

/** One item x currency of the latest snapshot with its selected plan and actuals. */
export type ItemCurrencyRow = {
  fields: Record<string, unknown>;
  plan: PlanPoint[];
  actuals: PlanPoint[];
};

/**
 * Splits an item row of query.sql by currency (one row per currency of its plan or actuals, or a
 * single 'UNKNOWN' row) and picks its plan: the manual run if one exists, else the automatic run.
 */
export function buildItemCurrencyRows(
  item: Record<string, unknown>,
  manualRows: ForecastRow[],
  selection: ManualSelection,
  horizonMonths: number,
): ItemCurrencyRow[] {
  const manual = selectManualRun(manualRows, selection);
  const run: SelectedRun = manual ?? {
    dataset: item.sales_forecast_scenario_name == null ? null : String(item.sales_forecast_scenario_name),
    scenario_uuid: item.sales_forecast_scenario_uuid == null ? null : String(item.sales_forecast_scenario_uuid),
    scenario_id: item.sales_forecast_scenario_id == null ? null : Number(item.sales_forecast_scenario_id),
    calc_period: item.forecast_run_period == null ? null : String(item.forecast_run_period),
    updated_at: item.forecast_run_updated_at == null ? null : String(item.forecast_run_updated_at),
    plan: sumByCurrencyPeriod(parseJsonArray<PlanPoint>(item.auto_plan_json)),
  };
  const actuals = sumByCurrencyPeriod(parseJsonArray<PlanPoint>(item.actuals_json));
  const hasRun = manual !== null || item.auto_plan_json != null;
  const currencies = [...new Set([...run.plan, ...actuals].map((point) => point.currency))].sort();
  const sku = item.sku ?? (manual ? manualRows.find((row) => row.sku)?.sku ?? null : null);

  return (currencies.length > 0 ? currencies : ['UNKNOWN']).map((currency) => ({
    fields: {
      company_id: item.company_id,
      company_name: item.company_name,
      company_short_name: item.company_short_name,
      company_uuid: item.company_uuid,
      inventory_id: item.inventory_id,
      sku,
      currency,
      country: item.country,
      country_code: item.country_code,
      child_asin: item.child_asin,
      parent_asin: item.parent_asin,
      asin: item.asin,
      fnsku: item.fnsku,
      merchant_sku: item.merchant_sku,
      brand: item.brand,
      product_family: item.product_family,
      revenue_abcd_class: item.revenue_abcd_class,
      revenue_abcd_class_description: item.revenue_abcd_class_description,
      pareto_abc_class: item.pareto_abc_class,
      revenue_share: item.revenue_share,
      cumulative_revenue_share: item.cumulative_revenue_share,
      sales_last_30_days: item.sales_last_30_days,
      units_sold_last_30_days: item.units_sold_last_30_days,
      revenue_30d: item.revenue_30d,
      units_30d: item.units_30d,
      sales_forecast_scenario_id: hasRun ? run.scenario_id : null,
      sales_forecast_scenario_name: hasRun ? run.dataset : null,
      sales_forecast_scenario_uuid: hasRun ? run.scenario_uuid : null,
      seasonality_pattern: item.seasonality_pattern,
      asin_img_path: item.asin_img_path,
      product_name: item.product_name,
      avg_units_30d: item.avg_units_30d,
      avg_units_7d: item.avg_units_7d,
      avg_units_3d: item.avg_units_3d,
      snapshot_date: item.snapshot_date,
      forecast_run_period: hasRun ? run.calc_period : null,
      forecast_run_updated_at: hasRun ? run.updated_at : null,
    },
    plan: run.plan.filter((point) => point.currency === currency).slice(0, horizonMonths),
    actuals: actuals.filter((point) => point.currency === currency),
  }));
}

function seriesPoint(point: PlanPoint) {
  return {
    period: point.period,
    units_sold: Math.round(point.units_sold),
    sales_amount: round(point.sales_amount, 2),
    unit_price: unitPrice(point.units_sold, point.sales_amount),
  };
}

export function toDetailRow(
  row: ItemCurrencyRow,
  options: { horizonMonths: number; includePlanSeries: boolean; includeActuals: boolean },
): Record<string, unknown> {
  return {
    ...row.fields,
    forecast_series_json: options.includePlanSeries
      ? JSON.stringify(row.plan.map((point) => ({ ...seriesPoint(point), seasonality_index: seasonalityIndex(row.fields.seasonality_pattern, point.period) })))
      : null,
    actuals_series_json: options.includeActuals && row.actuals.length > 0 ? JSON.stringify(row.actuals.map(seriesPoint)) : null,
    forecast_horizon_months: options.horizonMonths,
  };
}

/** Dimension columns of the grouped output (company_id and company_name always lead). */
function groupDimensions(groupBy: string[]): Array<{ alias: string; source: string }> {
  const dims = [
    { alias: 'company_id', source: 'company_id' },
    { alias: 'company_name', source: 'company_name' },
  ];
  for (const key of groupBy) {
    if (key === 'brand') dims.push({ alias: 'brand', source: 'brand' });
    if (key === 'product_family') dims.push({ alias: 'product_family', source: 'product_family' });
    if (key === 'parent_asin') dims.push({ alias: 'parent_asin', source: 'parent_asin' });
    if (key === 'marketplace') {
      dims.push({ alias: 'country_code', source: 'country_code' });
      dims.push({ alias: 'country', source: 'country' });
    }
    if (key === 'asin') dims.push({ alias: 'child_asin', source: 'child_asin' });
  }
  return dims;
}

/**
 * Aggregated mode: groups of (dimensions, currency), the top `limit` groups by recent sales, then
 * one row per group x series x period. When more than `limit` rows result, the most recent periods
 * are kept and returned in chronological order.
 */
export function buildGroupedRows(
  rows: ItemCurrencyRow[],
  groupBy: string[],
  options: { limit: number; horizonMonths: number; includePlanSeries: boolean; includeActuals: boolean },
): Array<Record<string, unknown>> {
  const dims = groupDimensions(groupBy);
  type Group = {
    fields: Record<string, unknown>;
    inventoryIds: Set<unknown>;
    skus: Set<unknown>;
    sales: number;
    units: number;
    revenue: number;
    units30d: number;
    snapshotDate: string | null;
    plan: Map<string, PlanPoint>;
    actuals: Map<string, PlanPoint>;
  };
  const groups = new Map<string, Group>();
  const num = (value: unknown) => Number(value ?? 0) || 0;
  const add = (target: Map<string, PlanPoint>, point: PlanPoint) => {
    const total = target.get(point.period) ?? { currency: point.currency, period: point.period, units_sold: 0, sales_amount: 0 };
    total.units_sold += point.units_sold;
    total.sales_amount += point.sales_amount;
    target.set(point.period, total);
  };

  for (const row of rows) {
    const fields: Record<string, unknown> = {};
    for (const dim of dims) {
      const value = row.fields[dim.source];
      fields[dim.alias] = dim.alias === 'company_id' || dim.alias === 'company_name' ? value ?? null : value ?? '__UNKNOWN__';
    }
    fields.currency = row.fields.currency;
    const key = JSON.stringify(fields);
    let group = groups.get(key);
    if (!group) {
      group = {
        fields, inventoryIds: new Set(), skus: new Set(), sales: 0, units: 0, revenue: 0, units30d: 0,
        snapshotDate: null, plan: new Map(), actuals: new Map(),
      };
      groups.set(key, group);
    }
    group.inventoryIds.add(row.fields.inventory_id);
    if (row.fields.sku !== null && row.fields.sku !== undefined) group.skus.add(row.fields.sku);
    group.sales += num(row.fields.sales_last_30_days);
    group.units += num(row.fields.units_sold_last_30_days);
    group.revenue += num(row.fields.revenue_30d);
    group.units30d += num(row.fields.units_30d);
    const snapshotDate = row.fields.snapshot_date == null ? null : String(row.fields.snapshot_date);
    if (snapshotDate && (!group.snapshotDate || snapshotDate < group.snapshotDate)) group.snapshotDate = snapshotDate;
    row.plan.forEach((point) => add(group!.plan, point));
    row.actuals.forEach((point) => add(group!.actuals, point));
  }

  const topGroups = [...groups.values()]
    .sort((a, b) => b.sales - a.sales || b.units - a.units)
    .slice(0, options.limit);

  const output: Array<Record<string, unknown>> = [];
  for (const group of topGroups) {
    const base = {
      ...group.fields,
      inventory_count: group.inventoryIds.size,
      sku_count: group.skus.size,
      sales_last_30_days: group.sales,
      units_sold_last_30_days: group.units,
      revenue_30d: group.revenue,
      units_30d: group.units30d,
      snapshot_date: group.snapshotDate,
      forecast_horizon_months: options.horizonMonths,
    };
    const series: Array<['forecast' | 'actual', Map<string, PlanPoint>]> = [];
    if (options.includePlanSeries) series.push(['forecast', group.plan]);
    if (options.includeActuals) series.push(['actual', group.actuals]);
    for (const [seriesType, points] of series) {
      for (const point of points.values()) output.push({ ...base, series_type: seriesType, ...seriesPoint(point) });
    }
    if (!options.includePlanSeries && !options.includeActuals) {
      output.push({ ...base, series_type: null, period: null, units_sold: null, sales_amount: null, unit_price: null });
    }
  }

  const order = (direction: 'asc' | 'desc') => (a: Record<string, unknown>, b: Record<string, unknown>) =>
    compareNullable(a.period, b.period, direction) ||
    compareNullable(a.company_id, b.company_id) ||
    compareNullable(a.company_name, b.company_name) ||
    compareNullable(a.series_type, b.series_type) ||
    compareNullable(a.currency, b.currency);
  return output.sort(order('desc')).slice(0, options.limit).sort(order('asc'));
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const MAX_SNAPSHOT_ITEMS = 10000;

export function registerForecastingGetSalesForecastDetailsTool(registry: ToolRegistry) {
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
    name: 'forecasting_get_sales_forecast_details',
    description: 'Get forecast plan details per item. By default returns the latest forecast run (a manual forecast outranks automatic runs); optionally pin to a specific run via scenario_uuid + calc_period (query envelope).',
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? fallbackOutputSchema,
    specJson,
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const query = parsed.query;
      const filters = (query.filters ?? {}) as any;
      const toolSpecific = toolSpecificSchema.parse((parsed.tool_specific ?? {}) as unknown);

      const warnings: string[] = [];

      // ---- Company ID resolution ----
      const { companyId, error } = normalizeCompanyIdFilters(filters);
      if (error) {
        return {
          items: [],
          meta: { warnings, error, applied_sort: query.sort ?? null, selected_fields: query.select_fields ?? null },
        };
      }

      // ---- Unsupported-filter warnings ----
      if (filters.tags && Array.isArray(filters.tags) && filters.tags.length > 0) {
        warnings.push('Unsupported filter ignored: query.filters.tags (no tags column in snapshot).');
      }
      if (filters.pareto_abc_class && Array.isArray(filters.pareto_abc_class) && filters.pareto_abc_class.length > 0) {
        warnings.push('Unsupported filter ignored: query.filters.pareto_abc_class (not supported by this tool yet).');
      }
      if (query.cursor) {
        warnings.push('Pagination cursor is not supported yet; ignoring query.cursor.');
      }
      if (query.sort?.field) {
        warnings.push('Server-side sorting is not implemented yet; using default sort (recent sales desc).');
      }

      // ---- Aggregation mode from query.aggregation.group_by ----
      const validGroupByKeys = new Set(['company', 'brand', 'marketplace', 'product_family', 'parent_asin', 'asin']);
      const groupBy = [...new Set((query.aggregation?.group_by ?? []).filter((g) => validGroupByKeys.has(g)))];
      const isAggregated = groupBy.length > 0;

      // ---- Authorization ----
      const { permittedCompanyIds, allowedCompanyIds } = await getAllowedCompanyIds(companyId, context);
      if (permittedCompanyIds.length === 0 || allowedCompanyIds.length === 0) {
        return {
          items: [],
          meta: {
            warnings,
            error: 'No permitted companies for this token (or requested company_id is not permitted).',
          },
        };
      }

      const limit = Math.min(2000, query.limit ?? 50);
      const skuList: string[] = Array.isArray(filters.sku)
        ? filters.sku.map((s: any) => String(s).trim()).filter((s: string) => s.length > 0)
        : [];
      const hasSkuFilter = skuList.length > 0;
      const limitTopN = hasSkuFilter ? Math.max(limit, Math.max(10, skuList.length)) : limit;
      const maxRows = hasSkuFilter ? Math.max(50, limit * 5) : limit;
      const horizonMonths = Number(toolSpecific.horizon_months ?? 24);

      const runScenarios = toolSpecific.scenario_uuid?.trim() ? [toolSpecific.scenario_uuid.trim()] : [];
      const salesChannels = ((filters.sales_channel ?? []) as unknown[]).map((s) => String(s).trim().toLowerCase()).filter((s) => s.length > 0);
      const countryCodes = ((filters.country_code ?? []) as unknown[]).map((c) => String(c).trim().toLowerCase()).filter((c) => c.length > 0);
      const manualSelection: ManualSelection = { scenarios: runScenarios, calcPeriod: toolSpecific.calc_period, salesChannels, countryCodes };

      // Grouped totals cover every matching item, so the item query is not cut to the top N.
      const itemLimit = isAggregated ? MAX_SNAPSHOT_ITEMS : limitTopN;
      const template = await loadTextFile(sqlPath);
      const rendered = renderSqlTemplate(template, {
        limit_top_n: itemLimit,
        include_actuals_sql: toolSpecific.include_actuals ? 'TRUE' : 'FALSE',
        run_scenarios_array: athenaVarcharArray(runScenarios.map((s) => s.toLowerCase())),
        run_calc_period_sql: sqlNullableStringExpr(toolSpecific.calc_period),
        company_ids_array: athenaBigintArray(allowedCompanyIds),
        skus_array: athenaVarcharArray(skuList),
        skus_lower_array: athenaVarcharArray(skuList.map((s) => s.toLowerCase())),
        asins_array: athenaVarcharArray((filters.asin ?? []).map(String)),
        parent_asins_array: athenaVarcharArray((filters.parent_asin ?? []).map(String)),
        brands_array: athenaVarcharArray((filters.brand ?? []).map(String)),
        product_families_array: athenaVarcharArray((filters.product_family ?? []).map(String)),
        marketplaces_array: athenaVarcharArray((filters.marketplace ?? []).map((m: any) => String(m).trim().toLowerCase())),
        sales_channels_array: athenaVarcharArray(salesChannels),
        country_codes_array: athenaVarcharArray(countryCodes),
        revenue_abcd_classes_array: athenaVarcharArray((filters.revenue_abcd_class ?? []).map(String)),
      });

      const itemResult = await runLakehouseQuery(rendered, itemLimit);
      // Defensive: enforce the company filter client-side.
      const items = itemResult.rows.filter((row) => allowedCompanyIds.includes(Number(row.company_id)));
      if (isAggregated && itemResult.rows.length >= MAX_SNAPSHOT_ITEMS) {
        warnings.push(`Grouped totals cover the first ${MAX_SNAPSHOT_ITEMS} items only; narrow the filters.`);
      }

      // ---- Manual forecasts (live NeonPanel Forecast API) for the companies of the result ----
      const manualByCompany = await fetchManualForecastRowsByCompany(
        context.userToken,
        [...new Set(items.map((row) => Number(row.company_id)))],
        skuList.length === 1 ? { sku: skuList[0] } : {},
        warnings,
      );
      const manualByItem = new Map<string, ForecastRow[]>();
      for (const [rowCompanyId, rows] of manualByCompany) {
        for (const row of rows) {
          const key = `${rowCompanyId}:${row.inventory_id}`;
          const list = manualByItem.get(key);
          if (list) list.push(row);
          else manualByItem.set(key, [row]);
        }
      }

      const itemCurrencyRows = items.flatMap((item) =>
        buildItemCurrencyRows(item, manualByItem.get(`${Number(item.company_id)}:${Number(item.inventory_id)}`) ?? [], manualSelection, horizonMonths),
      );
      const seriesOptions = {
        horizonMonths,
        includePlanSeries: toolSpecific.include_plan_series,
        includeActuals: toolSpecific.include_actuals,
      };

      if (isAggregated) {
        return {
          items: buildGroupedRows(itemCurrencyRows, groupBy, { ...seriesOptions, limit: limitTopN }),
          meta: {
            warnings,
            group_by: groupBy,
            applied_sort: query.sort ?? null,
            selected_fields: query.select_fields ?? null,
          },
        };
      }

      const detailRows = itemCurrencyRows.slice(0, maxRows).map((row) => toDetailRow(row, seriesOptions));

      // No rows for a single-SKU request: attach what the snapshot holds for that SKU.
      if (detailRows.length === 0 && skuList.length === 1) {
        const requestedSku = skuList[0];
        const skuExpr = 'coalesce(pil.sku, pil.merchant_sku)';
        const debugSql = `
WITH latest_snapshot AS (
  SELECT pil.year, pil.month, pil.day
  FROM lh_marts.inventory_planning_core AS pil
  WHERE contains(${athenaBigintArray(allowedCompanyIds)}, CAST(pil.company_id AS bigint))
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY CAST(pil.year AS integer) DESC, CAST(pil.month AS integer) DESC, CAST(pil.day AS integer) DESC
  LIMIT 1
)
SELECT
  pil.company_id, pil.inventory_id,
  ${skuExpr} AS coalesced_sku,
  lower(${skuExpr}) AS coalesced_sku_lower,
  ${sqlStringLiteral(requestedSku)} AS requested_sku,
  lower(${sqlStringLiteral(requestedSku)}) AS requested_sku_lower,
  ${skuExpr} = ${sqlStringLiteral(requestedSku)} AS match_exact,
  lower(${skuExpr}) = lower(${sqlStringLiteral(requestedSku)}) AS match_lower,
  pil.sku AS raw_sku, pil.merchant_sku AS raw_merchant_sku,
  pil.child_asin, pil.parent_asin, pil.country_code, pil.year, pil.month, pil.day
FROM lh_marts.inventory_planning_core AS pil
INNER JOIN latest_snapshot AS s ON pil.year = s.year AND pil.month = s.month AND pil.day = s.day
WHERE contains(${athenaBigintArray(allowedCompanyIds)}, CAST(pil.company_id AS bigint))
  AND lower(${skuExpr}) = lower(${sqlStringLiteral(requestedSku)})
LIMIT 25`;
        const debugResult = await runLakehouseQuery(debugSql, 25);
        return {
          items: [],
          meta: {
            warnings: [...warnings, 'No rows matched; debug probe attached.'],
            applied_sort: query.sort ?? null,
            selected_fields: query.select_fields ?? null,
            debug_probe: debugResult.rows,
          },
        };
      }

      return {
        items: detailRows,
        meta: {
          warnings,
          applied_sort: query.sort ?? null,
          selected_fields: query.select_fields ?? null,
        },
      };
    },
  });
}
