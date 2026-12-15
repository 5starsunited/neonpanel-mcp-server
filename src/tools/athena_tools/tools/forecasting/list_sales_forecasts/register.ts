import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import type { ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { athenaBigintArray, athenaVarcharArray, runLakehouseQuery } from '../../supply_chain/lakehouse';
import {
  fetchManualForecastRows,
  groupManualRuns,
  loadForecastReferenceSafe,
  matchesScenarioSelector,
  parseJsonArray,
  round,
  type ForecastRow,
} from '../forecast-read';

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
      'List all available forecast runs for a company (automatic runs and actuals from the Lakehouse, manual forecasts live from the NeonPanel Forecast API). Returns one row per distinct forecast run with summary stats. Use limit=1 to get the latest run.',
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

      // ---- Manual runs (live NeonPanel Forecast API) ----
      const reference = loadForecastReferenceSafe(companyId, warnings);
      const [autoResult, manual] = await Promise.all([
        runLakehouseQuery(query, limit),
        fetchManualForecastRows(context.userToken, companyId, reference),
      ]);
      warnings.push(...manual.warnings);

      const manualRows = manual.rows.filter(
        (row) =>
          matchesScenarioSelector(scenarios, row) &&
          (marketplaces.length === 0 || marketplaces.includes((row.amazon_marketplace_id ?? '').trim().toLowerCase())) &&
          (salesChannels.length === 0 || salesChannels.includes((row.sales_channel ?? '').trim().toLowerCase())) &&
          (countryCodes.length === 0 || countryCodes.includes((row.country_code ?? '').trim().toLowerCase())),
      );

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

      // A manual run's calc_period is the month of its newest row, so the filter applies to whole runs.
      const manualRuns = summarizeManualRuns(manualRows).filter(
        (run) => calcPeriods.length === 0 || (run.calc_period !== undefined && calcPeriods.includes(run.calc_period)),
      );
      const items = mergeForecastRuns(autoItems, manualRuns, limit);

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
};

/** One run per manual scenario (see groupManualRuns): its current rows, dated by the newest. */
export function summarizeManualRuns(rows: ForecastRow[]): ForecastRunSummary[] {
  const distinct = (values: Array<string | null>) => [...new Set(values.map((v) => v ?? 'UNKNOWN'))].sort();
  return groupManualRuns(rows).map((run) => {
    const group = run.rows;
    const periods = group.map((row) => row.forecast_period).sort();
    return {
      company_id: group[0].company_id,
      calc_period: run.calc_period ?? undefined,
      updated_at: run.updated_at ?? undefined,
      dataset: 'manual',
      scenario_uuid: run.scenario_uuid ?? undefined,
      scenario_id: run.scenario_id ?? undefined,
      scenario_name: run.scenario_name ?? undefined,
      item_count: new Set(group.map((row) => row.inventory_id)).size,
      period_count: new Set(periods).size,
      period_start: periods[0],
      period_end: periods.at(-1),
      total_rows: group.length,
      total_units: round(group.reduce((sum, row) => sum + row.units_sold, 0), 0),
      total_sales_amount: round(group.reduce((sum, row) => sum + row.sales_amount, 0), 2),
      marketplace_ids: distinct(group.map((row) => row.amazon_marketplace_id)),
      currencies: distinct(group.map((row) => row.currency)),
      sales_channels: distinct(group.map((row) => row.sales_channel)),
      country_codes: distinct(group.map((row) => row.country_code)),
      sku_count: new Set(group.map((row) => row.sku).filter((sku) => sku !== null)).size,
    };
  });
}

/** Most recent first (calc_period DESC, updated_at DESC), as the catalog always sorted. */
export function mergeForecastRuns(
  autoRuns: ForecastRunSummary[],
  manualRuns: ForecastRunSummary[],
  limit: number,
): ForecastRunSummary[] {
  return [...autoRuns, ...manualRuns]
    .sort((a, b) =>
      (b.calc_period ?? '').localeCompare(a.calc_period ?? '') || (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))
    .slice(0, limit);
}
