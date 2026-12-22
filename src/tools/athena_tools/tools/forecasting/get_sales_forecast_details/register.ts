import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { athenaBigintArray, athenaVarcharArray, runLakehouseQuery } from '../../supply_chain/lakehouse';
import {
  addAmounts,
  amountFields,
  compareNullable,
  emptyAmounts,
  expandPlan,
  loadForecastPlans,
  loadForecastReferenceSafe,
  missingPriceWarning,
  parseJsonArray,
  PLAN_DATASET,
  type Amounts,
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
// Plan assembly: automatic plan (Athena) with forecast plans (NeonPanel Forecasts API) laid over it
// ---------------------------------------------------------------------------

/** Which forecast a month comes from; set only when an approved forecast applies to the item. */
type PointSource = 'forecast' | 'automatic' | 'mixed';

type PlanPoint = { currency: string; period: string; source?: PointSource } & Amounts;

type SelectedRun = {
  dataset: string | null;
  scenario_uuid: string | null;
  scenario_id: number | null;
  calc_period: string | null;
  updated_at: string | null;
  forecast_uuids: string[] | null;
  forecast_status: string | null;
  plan: PlanPoint[];
};

export type PlanSelection = {
  /** tool_specific.scenario_uuid, if given. */
  scenarios: string[];
  calcPeriod?: string;
  /** The current month, YYYY-MM. */
  currentPeriod: string;
};

type MonthAmounts = {
  currency: string | null;
  period: string;
  units_sold: number;
  sales_amount: number | null;
  country_code?: string;
  source?: PointSource;
};

/** Per (currency, period) totals, sorted by period. */
function sumByCurrencyPeriod(points: MonthAmounts[]): PlanPoint[] {
  const totals = new Map<string, PlanPoint>();
  for (const point of points) {
    const currency = point.currency ?? 'UNKNOWN';
    const key = `${currency}\u0000${point.period}`;
    const total = totals.get(key) ?? { currency, period: point.period, ...emptyAmounts() };
    addAmounts(total, point.units_sold, point.sales_amount);
    if (point.source) total.source = total.source && total.source !== point.source ? 'mixed' : point.source;
    totals.set(key, total);
  }
  return [...totals.values()].sort((a, b) => a.period.localeCompare(b.period));
}

/** The {currency, period, units_sold, sales_amount} arrays of query.sql; the plan's also have country_code. */
function parseAthenaPoints(json: unknown): MonthAmounts[] {
  return parseJsonArray<Record<string, unknown>>(json).map((point) => ({
    currency: point.currency == null ? null : String(point.currency),
    period: String(point.period),
    country_code: String(point.country_code ?? '').trim().toUpperCase(),
    units_sold: Number(point.units_sold ?? 0) || 0,
    sales_amount: Number(point.sales_amount ?? 0) || 0,
  }));
}

/** The marketplace code of automatic forecasts of items kept on the EU pool. */
const EU_POOL = 'EU';
/** Its countries: the children of EU in lh_aurora.amazon_marketplaces. UK, AT or CH are not among them. */
const EU_POOL_COUNTRIES = new Set(['EU', 'BE', 'CZ', 'DE', 'ES', 'FR', 'IE', 'IT', 'NL', 'PL', 'SE', 'SK']);

/**
 * The approved months laid over the automatic run, per marketplace and month: the API stores months
 * left out of a forecast as 0, so a month without units uses the automatic forecast, like a month the
 * forecast doesn't cover. Sales channels are added up first. An automatic forecast of the EU pool
 * can't be split by country, so approved units of any of its countries replace it. A month neither has is 0.
 */
function overlayApproved(rows: ForecastRow[], automatic: MonthAmounts[], currentPeriod: string): MonthAmounts[] {
  const planned = new Map<string, Set<string>>();
  const plannedCountries = (period: string) => planned.get(period) ?? new Set<string>();
  for (const row of rows) {
    if (row.units_sold > 0) planned.set(row.forecast_period, plannedCountries(row.forecast_period).add(row.country_code));
  }
  const kept = automatic.filter((point) => {
    const countries = plannedCountries(point.period);
    const code = point.country_code ?? '';
    const replaced =
      code === EU_POOL
        ? [...countries].some((country) => EU_POOL_COUNTRIES.has(country))
        : code === '' ? countries.size > 0 : countries.has(code); // no country: any approved units replace it
    return point.period >= currentPeriod && !replaced;
  });
  const automaticMonths = new Set(kept.map((point) => point.period));
  const approved = rows.filter((row) => row.units_sold > 0 || !automaticMonths.has(row.forecast_period));
  return [
    ...approved.map((row) => ({ ...row, period: row.forecast_period, source: 'forecast' as const })),
    ...kept.map((point) => ({ ...point, source: 'automatic' as const })),
  ];
}

/**
 * The item's forecast plan, if any, from the rows of the forecasts the request selected. It outranks
 * any automatic run regardless of age, the precedence selected_sales_forecast applies. An item can be
 * in several approved forecasts at once (sales channels, or countries sharing an EU pool item): they
 * are parts of one plan and are added up. Past months are left out, as the horizon counts from now,
 * unless the request pins a forecast or a calc_period; a plan with only past months doesn't apply.
 * Months without units come from the automatic run, except in a pinned forecast, shown as it is.
 */
export function selectPlan(rows: ForecastRow[], automatic: MonthAmounts[], selection: PlanSelection): SelectedRun | null {
  const pinned = selection.scenarios.some((value) => value.trim().toLowerCase() !== PLAN_DATASET);
  const eligible = rows.filter((row) => {
    if (pinned) return true;
    return selection.calcPeriod ? row.calc_period === selection.calcPeriod : row.forecast_period >= selection.currentPeriod;
  });
  if (eligible.length === 0) return null;
  // Nothing planned: the automatic run applies as a whole.
  if (!pinned && automatic.length > 0 && !eligible.some((row) => row.units_sold > 0)) return null;
  const newest = eligible.reduce((a, b) => ((b.updated_at ?? '') > (a.updated_at ?? '') ? b : a));
  return {
    dataset: newest.dataset,
    scenario_uuid: newest.scenario_uuid,
    scenario_id: newest.scenario_id,
    calc_period: newest.calc_period,
    updated_at: newest.updated_at,
    forecast_uuids: [...new Set(eligible.map((row) => row.forecast_uuid))].sort(),
    forecast_status: newest.forecast_status,
    plan: sumByCurrencyPeriod(
      pinned
        ? eligible.map((row) => ({ ...row, period: row.forecast_period }))
        : overlayApproved(eligible, automatic, selection.calcPeriod ? '' : selection.currentPeriod),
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
 * single 'UNKNOWN' row) and picks its plan: the forecast plan if one applies, else the automatic run.
 */
export function buildItemCurrencyRows(
  item: Record<string, unknown>,
  planRows: ForecastRow[],
  selection: PlanSelection,
  horizonMonths: number,
): ItemCurrencyRow[] {
  const automatic = parseAthenaPoints(item.auto_plan_json);
  const forecastPlan = selectPlan(planRows, automatic, selection);
  const run: SelectedRun = forecastPlan ?? {
    dataset: item.sales_forecast_scenario_name == null ? null : String(item.sales_forecast_scenario_name),
    scenario_uuid: item.sales_forecast_scenario_uuid == null ? null : String(item.sales_forecast_scenario_uuid),
    scenario_id: item.sales_forecast_scenario_id == null ? null : Number(item.sales_forecast_scenario_id),
    calc_period: item.forecast_run_period == null ? null : String(item.forecast_run_period),
    updated_at: item.forecast_run_updated_at == null ? null : String(item.forecast_run_updated_at),
    forecast_uuids: null,
    forecast_status: null,
    plan: sumByCurrencyPeriod(automatic),
  };
  const actuals = sumByCurrencyPeriod(parseAthenaPoints(item.actuals_json));
  const hasRun = forecastPlan !== null || item.auto_plan_json != null;
  const currencies = [...new Set([...run.plan, ...actuals].map((point) => point.currency))].sort();
  const sku = item.sku ?? (forecastPlan ? planRows.find((row) => row.sku)?.sku ?? null : null);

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
      forecast_uuids: run.forecast_uuids,
      forecast_status: run.forecast_status,
    },
    plan: run.plan.filter((point) => point.currency === currency).slice(0, horizonMonths),
    actuals: actuals.filter((point) => point.currency === currency),
  }));
}

function seriesPoint(point: PlanPoint) {
  return { period: point.period, ...amountFields(point) };
}

export function toDetailRow(
  row: ItemCurrencyRow,
  options: { horizonMonths: number; includePlanSeries: boolean; includeActuals: boolean },
): Record<string, unknown> {
  return {
    ...row.fields,
    forecast_series_json: options.includePlanSeries
      ? JSON.stringify(row.plan.map((point) => ({
          ...seriesPoint(point),
          seasonality_index: seasonalityIndex(row.fields.seasonality_pattern, point.period),
          ...(point.source ? { source: point.source } : {}),
        })))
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
    const total = target.get(point.period) ?? { currency: point.currency, period: point.period, ...emptyAmounts() };
    addAmounts(total, point.units_sold, point.sales_amount, point.priced_units);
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
    description: 'Get forecast plan details per item. By default returns the approved NeonPanel forecast of the item, else its latest automatic run; optionally pin to a specific run via scenario_uuid + calc_period, or to a forecast (a draft included) by its uuid (query envelope).',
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
      const planSelection: PlanSelection = {
        scenarios: runScenarios,
        calcPeriod: toolSpecific.calc_period,
        currentPeriod: new Date().toISOString().slice(0, 7),
      };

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

      // ---- Forecast plans (live NeonPanel Forecasts API) for the companies of the result ----
      const inventoryIdsByCompany = new Map<number, Set<number>>();
      for (const item of items) {
        const id = Number(item.company_id);
        inventoryIdsByCompany.set(id, (inventoryIdsByCompany.get(id) ?? new Set<number>()).add(Number(item.inventory_id)));
      }
      const planRows = (
        await Promise.all(
          [...inventoryIdsByCompany].map(async ([id, inventoryIds]) => {
            const [reference, loaded] = await Promise.all([
              loadForecastReferenceSafe(id, warnings),
              loadForecastPlans(context.userToken, id, { selectors: runScenarios, countryCodes, salesChannels }),
            ]);
            warnings.push(...loaded.warnings);
            return loaded.plans.flatMap((plan) => expandPlan(plan, reference, inventoryIds));
          }),
        )
      ).flat();
      const priceWarning = missingPriceWarning(planRows);
      if (priceWarning) warnings.push(priceWarning);
      const planRowsByItem = new Map<string, ForecastRow[]>();
      for (const row of planRows) {
        const key = `${row.company_id}:${row.inventory_id}`;
        const list = planRowsByItem.get(key);
        if (list) list.push(row);
        else planRowsByItem.set(key, [row]);
      }

      const itemCurrencyRows = items.flatMap((item) =>
        buildItemCurrencyRows(item, planRowsByItem.get(`${Number(item.company_id)}:${Number(item.inventory_id)}`) ?? [], planSelection, horizonMonths),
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
