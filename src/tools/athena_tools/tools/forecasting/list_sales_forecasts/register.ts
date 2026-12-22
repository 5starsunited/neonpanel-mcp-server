import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import type { ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { athenaBigintArray, athenaVarcharArray, runLakehouseQuery } from '../../supply_chain/lakehouse';
import {
  addAmounts,
  addMonths,
  emptyAmounts,
  forecastDataset,
  formatTimestamp,
  isPinnedForecast,
  loadForecastPlans,
  loadForecastReferenceSafe,
  matchesHeaderFilters,
  parseJsonArray,
  PLAN_DATASET,
  round,
  selectForecasts,
  type ForecastPlan,
  type ForecastReference,
} from '../forecast-read';
import type { ForecastHeader } from '../forecast-api';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type CompaniesWithPermissionResponse = {
  companies?: Array<{
    company_id?: number;
    companyId?: number;
    id?: number;
  }>;
};

// ---------------------------------------------------------------------------
// Zod schema
// ---------------------------------------------------------------------------

const inputSchema = z
  .object({
    query: z
      .object({
        filters: z
          .object({
            company: z.string().optional(),
            company_id: z.coerce.number().int().min(1).optional(),
            scenario: z.array(z.string()).optional(),
            marketplace: z.array(z.string()).optional(),
            sales_channel: z.array(z.string()).optional(),
            country_code: z.array(z.string()).optional(),
            calc_period: z.array(z.string()).optional(),
            status: z.array(z.enum(['draft', 'approved', 'superseded'])).optional(),
          })
          .catchall(z.unknown()),
        limit: z.coerce.number().int().min(1).max(500).default(50).optional(),
      })
      .strict(),
  })
  .strict();

const fallbackOutputSchema = { type: 'object', additionalProperties: true } as const;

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

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerForecastingListSalesForecastsTool(registry: ToolRegistry) {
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
    name: 'forecasting_list_sales_forecasts',
    description:
      'List all available forecast runs for a company (automatic runs and actuals from the Lakehouse, approved NeonPanel forecasts live from the API; drafts and superseded ones with filters.status). Returns one row per distinct forecast run with summary stats. Use limit=1 to get the latest run.',
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? fallbackOutputSchema,
    specJson,
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const filters = parsed.query.filters as any;
      const warnings: string[] = [];

      // ---- Company ID ----
      const { companyId, error } = normalizeCompanyId(filters);
      if (error) {
        return { items: [], meta: { warnings: [error] } };
      }
      if (!companyId) {
        return { items: [], meta: { warnings: ['query.filters.company_id is required.'] } };
      }

      // ---- Authorization ----
      const permission = 'view:quicksight_group.sales_and_marketing_new';
      const permissionResponse = await neonPanelRequest<CompaniesWithPermissionResponse>({
        token: context.userToken,
        path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
      });

      const permittedCompanyIds = (permissionResponse.companies ?? [])
        .map((c) => c.company_id ?? c.companyId ?? c.id)
        .filter((id): id is number => typeof id === 'number' && Number.isFinite(id) && id > 0);

      if (!permittedCompanyIds.includes(companyId)) {
        return {
          items: [],
          meta: { warnings: ['Requested company_id is not permitted for this token.'] },
        };
      }

      const allowedCompanyIds = [companyId];

      // ---- Filter extraction ----
      const scenarios = ((filters.scenario ?? []) as unknown[])
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim());

      const marketplaces = ((filters.marketplace ?? []) as unknown[])
        .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
        .filter((v) => v.length > 0);

      const salesChannels = ((filters.sales_channel ?? []) as unknown[])
        .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
        .filter((v) => v.length > 0);

      const countryCodes = ((filters.country_code ?? []) as unknown[])
        .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
        .filter((v) => v.length > 0);

      const calcPeriods = ((filters.calc_period ?? []) as unknown[])
        .filter((v): v is string => typeof v === 'string' && /^\d{4}-\d{2}$/.test(v.trim()))
        .map((v) => v.trim());

      const limit = Math.min(500, parsed.query.limit ?? 50);

      // ---- Automatic runs (Athena) ----
      const template = await loadTextFile(sqlPath);
      const query = renderSqlTemplate(template, {
        company_ids_array: athenaBigintArray(allowedCompanyIds),
        datasets_array: athenaVarcharArray(scenarios.map((v) => v.toLowerCase())),
        marketplaces_array: athenaVarcharArray(marketplaces),
        sales_channels_array: athenaVarcharArray(salesChannels),
        country_codes_array: athenaVarcharArray(countryCodes),
        calc_periods_array: athenaVarcharArray(calcPeriods),
        limit_top_n: Number(limit),
      });

      // ---- Forecast plans (live NeonPanel Forecasts API) ----
      const statuses = (filters.status ?? []) as string[];
      const [autoResult, reference, loaded] = await Promise.all([
        runLakehouseQuery(query, limit),
        loadForecastReferenceSafe(companyId, warnings),
        loadForecastPlans(context.userToken, companyId, { selectors: scenarios, countryCodes, salesChannels }),
      ]);
      warnings.push(...loaded.warnings);

      const autoItems: ForecastRunSummary[] = autoResult.rows.map((r) => ({
        company_id: r.company_id != null ? Number(r.company_id) : undefined,
        calc_period: (r.calc_period ?? undefined) as string | undefined,
        updated_at: (r.updated_at ?? undefined) as string | undefined,
        dataset: (r.dataset ?? undefined) as string | undefined,
        scenario_uuid: (r.scenario_uuid ?? undefined) as string | undefined,
        scenario_id: r.scenario_id != null ? Number(r.scenario_id) : undefined,
        scenario_name: (r.scenario_name ?? undefined) as string | undefined,
        item_count: r.item_count != null ? Number(r.item_count) : undefined,
        period_count: r.period_count != null ? Number(r.period_count) : undefined,
        period_start: (r.period_start ?? undefined) as string | undefined,
        period_end: (r.period_end ?? undefined) as string | undefined,
        total_rows: r.total_rows != null ? Number(r.total_rows) : undefined,
        total_units: r.total_units != null ? Number(r.total_units) : undefined,
        total_sales_amount: r.total_sales_amount != null ? Number(r.total_sales_amount) : undefined,
        marketplace_ids: parseJsonArray<unknown>(r.marketplace_ids).map(String).sort(),
        currencies: parseJsonArray<unknown>(r.currencies).map(String).sort(),
        sales_channels: parseJsonArray<unknown>(r.sales_channels).map(String).sort(),
        country_codes: parseJsonArray<unknown>(r.country_codes).map(String).sort(),
        sku_count: r.sku_count != null ? Number(r.sku_count) : undefined,
      }));

      const planRuns = listForecastRuns(loaded.headers, loaded.plans, reference, companyId, {
        selectors: scenarios,
        statuses,
        countryCodes,
        salesChannels,
      }).filter(
        (run) =>
          (calcPeriods.length === 0 || (run.calc_period !== undefined && calcPeriods.includes(run.calc_period))) &&
          (marketplaces.length === 0 || [...run.marketplace_ids, ...run.country_codes].some((value) => marketplaces.includes(value.toLowerCase()))),
      );
      const items = mergeForecastRuns(statuses.length > 0 ? [] : autoItems, planRuns, limit);

      return {
        items,
        meta: {
          total_runs: items.length,
          warnings: warnings.length > 0 ? warnings : undefined,
        },
      };
    },
  });
}

export type ForecastRunSummary = {
  company_id?: number;
  calc_period?: string;
  updated_at?: string;
  dataset?: string;
  scenario_uuid?: string;
  scenario_id?: number;
  scenario_name?: string;
  item_count?: number;
  period_count?: number;
  period_start?: string;
  period_end?: string;
  total_rows?: number;
  total_units?: number;
  total_sales_amount?: number;
  marketplace_ids: string[];
  currencies: string[];
  sales_channels: string[];
  country_codes: string[];
  sku_count?: number;
  items_without_price?: number;
  forecast_uuid?: string;
  forecast_status?: string;
  forecast_source?: string;
  parent_forecast_uuid?: string;
};

const PLAN_MONTHS = 24;

/**
 * One run per forecast: the approved plans (or the requested statuses) and any asked for by uuid. The
 * forecasting job's own forecasts are listed by status or uuid only: their runs come from the Lakehouse.
 * Totals need the items, which are read for approved and pinned forecasts only.
 */
export function listForecastRuns(
  headers: ForecastHeader[],
  plans: ForecastPlan[],
  reference: ForecastReference | null,
  companyId: number,
  filters: { selectors: string[]; statuses: string[]; countryCodes: string[]; salesChannels: string[] },
): ForecastRunSummary[] {
  const planByUuid = new Map(plans.map((plan) => [plan.header.uuid, plan]));
  const matching = headers.filter((header) => matchesHeaderFilters(header, filters));
  // A status asks for all forecasts in it, unless the selectors name something else.
  const datasets = new Set(filters.selectors.map((value) => value.toLowerCase()));
  const listed = filters.statuses.length === 0
    ? selectForecasts(matching, filters.selectors)
    : matching.filter((header) => filters.statuses.includes(header.status) && (datasets.size === 0 || datasets.has(forecastDataset(header)) || isPinnedForecast(header, filters.selectors)));
  return listed.map((header) => summarizeForecast(header, planByUuid.get(header.uuid), reference, companyId));
}

function summarizeForecast(
  header: ForecastHeader,
  plan: ForecastPlan | undefined,
  reference: ForecastReference | null,
  companyId: number,
): ForecastRunSummary {
  const updatedAt = formatTimestamp(header.updated_at) ?? undefined;
  const countryCode = header.marketplace.toUpperCase();
  const run: ForecastRunSummary = {
    company_id: companyId,
    calc_period: updatedAt?.slice(0, 7),
    updated_at: updatedAt,
    dataset: forecastDataset(header),
    item_count: header.items_count ?? plan?.items.length,
    period_count: PLAN_MONTHS,
    period_start: header.period,
    period_end: addMonths(header.period, PLAN_MONTHS - 1),
    marketplace_ids: [reference?.marketplaceIds.get(countryCode) ?? 'UNKNOWN'],
    currencies: [header.currency ?? 'UNKNOWN'],
    sales_channels: [header.sales_channel ?? 'UNKNOWN'],
    country_codes: [countryCode],
    forecast_uuid: header.uuid,
    forecast_status: header.status,
    forecast_source: header.source ?? undefined,
    parent_forecast_uuid: header.parent_uuid ?? undefined,
  };
  if (!plan) return run;

  const totals = emptyAmounts();
  let missingPrices = 0;
  for (const item of plan.items) {
    const units = item.units.reduce((sum, value) => sum + value, 0);
    if (units > 0 && item.price === null) missingPrices += 1;
    addAmounts(totals, units, units === 0 ? 0 : item.price === null ? null : units * item.price);
  }
  // The scenario belongs to the items; it describes the forecast only when they all share it.
  const scenarios = new Map(plan.items.map((item) => [item.scenario?.id ?? null, item.scenario]));
  const scenario = scenarios.size === 1 ? [...scenarios.values()][0] : null;
  return {
    ...run,
    scenario_uuid: scenario ? reference?.scenarios.get(scenario.id)?.uuid ?? undefined : undefined,
    scenario_id: scenario?.id,
    scenario_name: scenario?.name,
    total_rows: plan.items.length * PLAN_MONTHS,
    total_units: round(totals.units_sold, 0),
    total_sales_amount: totals.sales_amount === null ? undefined : round(totals.sales_amount, 2),
    items_without_price: missingPrices > 0 ? missingPrices : undefined,
    sku_count: new Set(plan.items.map((item) => item.sku).filter((sku) => sku !== null)).size,
  };
}

/** Most recent first (calc_period DESC, updated_at DESC), as the catalog always sorted. */
export function mergeForecastRuns(
  autoRuns: ForecastRunSummary[],
  planRuns: ForecastRunSummary[],
  limit: number,
): ForecastRunSummary[] {
  return [...autoRuns, ...planRuns]
    .sort((a, b) =>
      (b.calc_period ?? '').localeCompare(a.calc_period ?? '') || (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))
    .slice(0, limit);
}
