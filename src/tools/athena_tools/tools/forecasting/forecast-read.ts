import { runLakehouseQuery } from '../supply_chain/lakehouse';
import { resolveCompanyUuid } from '../supply_chain/planning-rest';
import { listForecasts, type ForecastListFilters, type ForecastListItem } from './write_sales_forecast/forecast-api';

/**
 * Shared sources of the forecasting read tools.
 *
 * - Automatic forecasts and actuals: the Lakehouse mart lh_marts.sales_forecast_all (Athena), every
 *   period of the forecasting Glue job's runs, deduplicated (newest updated_at per row) and with
 *   ClickHouse's 24-month calc_period TTL. The tools read it rather than lh_marts.sales_forecast_current
 *   because they also need past months (run history, actuals, runs pinned to an old calc_period).
 * - Manual forecasts: the NeonPanel Forecast API (Aurora forecasts_v2), read live so a row written
 *   with forecasting_write_sales_forecast shows up at once. The mart's manual rows (dataset 'manual')
 *   are never read, so nothing is counted twice.
 */

/** One forecast row in the shape of lh_marts.sales_forecast_current. */
export type ForecastRow = {
  company_id: number;
  inventory_id: number | null;
  sku: string | null;
  amazon_marketplace_id: string | null;
  country_code: string | null;
  sales_channel: string | null;
  forecast_period: string;
  units_sold: number;
  sales_amount: number;
  currency: string | null;
  dataset: string;
  scenario_uuid: string | null;
  scenario_id: number | null;
  scenario_name: string | null;
  calc_period: string | null;
  updated_at: string | null;
  origin: string | null;
};

export type ForecastReference = {
  /** Scenario id -> Aurora scenarios.uuid / name (system scenarios and the company's own). */
  scenarios: Map<number, { uuid: string | null; name: string | null }>;
  /** Marketplace code (US, UK, ...) -> Amazon marketplace id, the non-MCF marketplace first. */
  marketplaceIds: Map<string, string>;
};

export async function loadForecastReference(companyId: number): Promise<ForecastReference> {
  const query = `SELECT 'scenario' AS kind, CAST(s.id AS varchar) AS ref_key, s.uuid AS ref_value, s.scenario_name AS ref_name
FROM lh_aurora.scenarios AS s
WHERE s.company_id IS NULL OR s.company_id = ${Math.trunc(companyId)}
UNION ALL
SELECT 'marketplace', upper(m.code), m.amazon_marketplace_id, CAST(NULL AS varchar)
FROM (
  SELECT code, amazon_marketplace_id,
         row_number() OVER (PARTITION BY upper(code) ORDER BY coalesce(is_mcf, 0), coalesce(main, 0) DESC, id) AS rn
  FROM lh_aurora.amazon_marketplaces
  WHERE code IS NOT NULL AND amazon_marketplace_id IS NOT NULL
) AS m
WHERE m.rn = 1`;
  const { rows } = await runLakehouseQuery(query, 10000);
  const scenarios = new Map<number, { uuid: string | null; name: string | null }>();
  const marketplaceIds = new Map<string, string>();
  for (const row of rows) {
    if (row.kind === 'scenario') {
      const id = Number(row.ref_key);
      if (Number.isInteger(id)) {
        scenarios.set(id, { uuid: nullableString(row.ref_value), name: nullableString(row.ref_name) });
      }
    } else if (row.kind === 'marketplace' && typeof row.ref_key === 'string' && typeof row.ref_value === 'string') {
      marketplaceIds.set(row.ref_key, row.ref_value);
    }
  }
  return { scenarios, marketplaceIds };
}

function nullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

/** Timestamps as 'YYYY-MM-DD HH:MM:SS.mmm' (UTC), the format the tools have always returned. */
export function formatTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  const athena = text.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/);
  if (athena) return `${athena[1]} ${athena[2]}${(athena[3] ?? '.000').padEnd(4, '0').slice(0, 4)}`;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  return date.toISOString().replace('T', ' ').slice(0, 23);
}

export function toManualForecastRow(
  item: ForecastListItem,
  companyId: number,
  reference: ForecastReference | null,
): ForecastRow {
  const scenarioId = item.scenario && Number.isInteger(Number(item.scenario.id)) ? Number(item.scenario.id) : null;
  const scenario = scenarioId !== null ? reference?.scenarios.get(scenarioId) : undefined;
  const countryCode = nullableString(item.marketplace)?.toUpperCase() ?? null;
  const updatedAt = formatTimestamp(item.updated_at);
  return {
    company_id: companyId,
    inventory_id: item.inventory_id === null || item.inventory_id === undefined ? null : Number(item.inventory_id),
    sku: nullableString(item.sku),
    amazon_marketplace_id: countryCode ? reference?.marketplaceIds.get(countryCode) ?? null : null,
    country_code: countryCode,
    sales_channel: nullableString(item.sales_channel),
    forecast_period: String(item.period),
    units_sold: Number(item.units_sold ?? 0) || 0,
    sales_amount: Number(item.sales_amount ?? 0) || 0,
    currency: nullableString(item.currency),
    dataset: 'manual',
    scenario_uuid: scenario?.uuid ?? null,
    scenario_id: scenarioId,
    scenario_name: nullableString(item.scenario?.name) ?? scenario?.name ?? null,
    calc_period: updatedAt ? updatedAt.slice(0, 7) : null,
    updated_at: updatedAt,
    origin: nullableString(item.origin),
  };
}

/**
 * Live manual forecast rows of a company. A failure (e.g. the user lacks the forecasts permission)
 * does not fail the read tool: it returns no manual rows and a warning instead.
 */
export async function fetchManualForecastRows(
  token: string,
  companyId: number,
  reference: Promise<ForecastReference | null>,
  filters: ForecastListFilters = {},
): Promise<{ rows: ForecastRow[]; warnings: string[] }> {
  try {
    const companyUuid = await resolveCompanyUuid({ company_id: companyId }, token);
    const [listed, ref] = await Promise.all([listForecasts(token, companyUuid, filters), reference]);
    const warnings = listed.truncated
      ? [`Only the first ${listed.rows.length} of ${listed.total} manual forecast rows were read from the NeonPanel Forecast API.`]
      : [];
    return { rows: listed.rows.map((item) => toManualForecastRow(item, companyId, ref)), warnings };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { rows: [], warnings: [`Manual forecasts could not be read from the NeonPanel Forecast API; showing automatic forecasts only. ${message}`] };
  }
}

/** Reference data is optional decoration (scenario uuid, Amazon marketplace id): never fail on it. */
export function loadForecastReferenceSafe(companyId: number, warnings: string[]): Promise<ForecastReference | null> {
  return loadForecastReference(companyId).catch((error) => {
    warnings.push(`Scenario/marketplace reference data unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
}

/** Manual rows of several companies (one Forecast API read per company, in parallel). */
export async function fetchManualForecastRowsByCompany(
  token: string,
  companyIds: number[],
  filters: ForecastListFilters,
  warnings: string[],
): Promise<Map<number, ForecastRow[]>> {
  const results = await Promise.all(
    [...new Set(companyIds)].map(async (companyId) => {
      const companyWarnings: string[] = [];
      const reference = loadForecastReferenceSafe(companyId, companyWarnings);
      const manual = await fetchManualForecastRows(token, companyId, reference, filters);
      return { companyId, rows: manual.rows, warnings: [...companyWarnings, ...manual.warnings] };
    }),
  );
  const byCompany = new Map<number, ForecastRow[]>();
  for (const result of results) {
    byCompany.set(result.companyId, result.rows);
    warnings.push(...result.warnings);
  }
  return byCompany;
}

/**
 * A manual plan is one run per scenario: forecasts_v2 rows are overwritten in place (no run history)
 * and each carries its own updated_at, so the run is dated by its newest row.
 */
export type ManualRun = {
  scenario_uuid: string | null;
  scenario_id: number | null;
  scenario_name: string | null;
  calc_period: string | null;
  updated_at: string | null;
  rows: ForecastRow[];
};

export function groupManualRuns(rows: ForecastRow[]): ManualRun[] {
  const byScenario = new Map<string, ForecastRow[]>();
  for (const row of rows) {
    const key = row.scenario_id !== null ? `id:${row.scenario_id}` : `name:${row.scenario_name ?? ''}`;
    const group = byScenario.get(key);
    if (group) group.push(row);
    else byScenario.set(key, [row]);
  }
  return [...byScenario.values()].map((group) => {
    const updatedAt = group.map((row) => row.updated_at ?? '').sort().at(-1) || null;
    const first = group[0];
    return {
      scenario_uuid: first.scenario_uuid,
      scenario_id: first.scenario_id,
      scenario_name: first.scenario_name,
      calc_period: updatedAt ? updatedAt.slice(0, 7) : null,
      updated_at: updatedAt,
      rows: group,
    };
  });
}

/** The label a manual scenario has always had in the comparison output: 'manual:<scenario_uuid>'. */
export function manualScenarioLabel(row: Pick<ForecastRow, 'scenario_uuid' | 'scenario_id'>): string {
  return `manual:${row.scenario_uuid ?? (row.scenario_id !== null ? String(row.scenario_id) : 'unknown')}`;
}

/**
 * Whether a row belongs to one of the requested scenarios. Selectors match the dataset/method
 * ('rwlt_monthly_plan', 'manual'), the scenario uuid, the scenario name or the numeric scenario id,
 * case-insensitively, plus any extra labels (e.g. 'manual:<uuid>').
 */
export function matchesScenarioSelector(
  selectors: string[],
  row: Pick<ForecastRow, 'dataset' | 'scenario_uuid' | 'scenario_id' | 'scenario_name'>,
  extraLabels: string[] = [],
): boolean {
  if (selectors.length === 0) return true;
  const wanted = new Set(selectors.map((value) => value.trim().toLowerCase()).filter((value) => value.length > 0));
  const candidates = [row.dataset, row.scenario_uuid, row.scenario_name, row.scenario_id === null ? null : String(row.scenario_id), ...extraLabels];
  return candidates.some((candidate) => candidate !== null && candidate !== undefined && wanted.has(String(candidate).trim().toLowerCase()));
}

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function unitPrice(units: number, sales: number): number | null {
  return units > 0 ? round(sales / units, 3) : null;
}

export function parseJsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** Comparator with NULLs last in both directions (the tools' historical sort order). */
export function compareNullable(a: unknown, b: unknown, direction: 'asc' | 'desc' = 'asc'): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) return aNull === bNull ? 0 : aNull ? 1 : -1;
  const result = typeof a === 'number' && typeof b === 'number' ? a - b : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  return direction === 'asc' ? result : -result;
}
