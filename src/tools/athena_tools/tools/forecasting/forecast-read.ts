import { runLakehouseQuery } from '../supply_chain/lakehouse';
import { resolveCompanyUuid } from '../supply_chain/planning-rest';
import { getForecast, listForecastHeaders, type ForecastHeader, type ForecastItem, type ForecastStatus } from './forecast-api';

/**
 * Shared sources of the forecasting read tools.
 *
 * - Automatic forecasts and actuals: the Lakehouse mart lh_marts.sales_forecast_all (Athena), every
 *   period of the forecasting Glue job's runs, deduplicated (newest updated_at per row) and with
 *   ClickHouse's 24-month calc_period TTL. The tools read it rather than lh_marts.sales_forecast_current
 *   because they also need past months (run history, actuals, runs pinned to an old calc_period).
 * - Forecast plans: the NeonPanel Forecasts API (Aurora forecasts_v2), read live so an approval shows
 *   up at once. Only an approved forecast is the plan of its marketplace and sales channel and outranks
 *   the automatic runs; a draft or superseded one is read only when it is asked for by its uuid. The
 *   forecasting job writes its results there too: those are automatic runs, see isAutomaticForecast. The
 *   mart's own copy of them (dataset 'manual') is never read, so nothing is counted twice.
 */

/** One month of one item of a forecast plan. */
export type ForecastRow = {
  company_id: number;
  forecast_uuid: string;
  forecast_status: ForecastStatus;
  dataset: ForecastDataset;
  inventory_id: number;
  sku: string | null;
  country_code: string;
  sales_channel: string | null;
  forecast_period: string;
  units_sold: number;
  /** units x price; null when the item has units but no price. */
  sales_amount: number | null;
  currency: string | null;
  scenario_uuid: string | null;
  scenario_id: number | null;
  scenario_name: string | null;
  calc_period: string | null;
  updated_at: string | null;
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

/** The dataset name of forecast plans in the tools' output and selectors, as in the Lakehouse marts. */
export const PLAN_DATASET = 'manual';
/** The dataset name of the forecasting job's forecasts in the NeonPanel API, when one is asked for. */
export const AUTO_DATASET = 'auto';
export type ForecastDataset = typeof PLAN_DATASET | typeof AUTO_DATASET;

/**
 * Whether a forecast is the forecasting job's own: calculated, and not approved by a person. The job
 * approves its latest forecast where no person's plan is approved, but that makes it no more than the
 * automatic run the Lakehouse already has: it must not outrank automatic runs or be listed twice. The
 * job creates and approves as the same system user (or none). The Lakehouse marts use the same rule.
 */
export function isAutomaticForecast(header: ForecastHeader): boolean {
  const approver = header.approved_by?.id ?? null;
  return header.source === 'auto' && header.author_type === 'system' && (approver === null || approver === (header.user?.id ?? null));
}

export function forecastDataset(header: ForecastHeader): ForecastDataset {
  return isAutomaticForecast(header) ? AUTO_DATASET : PLAN_DATASET;
}

/** A forecast with its items. */
export type ForecastPlan = { company_id: number; header: ForecastHeader; items: ForecastItem[] };

/** Month `offset` months after `period` (YYYY-MM). */
export function addMonths(period: string, offset: number): string {
  const months = Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7)) - 1 + offset;
  return `${String(Math.floor(months / 12)).padStart(4, '0')}-${String((months % 12) + 1).padStart(2, '0')}`;
}

/** The label of a forecast in the comparison output, also accepted as a selector. */
export function planLabel(uuid: string, dataset: ForecastDataset = PLAN_DATASET): string {
  return `${dataset}:${uuid}`;
}

/**
 * The forecasts a request asks for. Without selectors: the approved plans. 'manual' is the approved
 * plans too; a forecast uuid (or its 'manual:<uuid>' / 'auto:<uuid>' label) is that forecast in any status. Any other selector
 * (method, scenario name / id / uuid) names automatic runs: the scenario of a plan's item only tells
 * how it was forecast, and by default is the same system scenario the automatic runs use.
 */
export function selectForecasts(headers: ForecastHeader[], selectors: string[]): ForecastHeader[] {
  const wanted = new Set(selectors.map((value) => value.trim().toLowerCase()).filter((value) => value.length > 0));
  const approved = wanted.size === 0 || wanted.has(PLAN_DATASET);
  return headers.filter(
    (header) => (approved && header.status === 'approved' && !isAutomaticForecast(header)) || isPinned(header, wanted),
  );
}

function isPinned(header: ForecastHeader, wanted: Set<string>): boolean {
  const uuid = header.uuid.toLowerCase();
  return wanted.has(uuid) || wanted.has(planLabel(uuid)) || wanted.has(planLabel(uuid, AUTO_DATASET));
}

/** Whether one of the selectors is the uuid of this forecast. */
export function isPinnedForecast(header: ForecastHeader, selectors: string[]): boolean {
  return isPinned(header, new Set(selectors.map((value) => value.trim().toLowerCase())));
}

/**
 * People's drafts where no person's plan is approved: the user may expect their numbers to apply.
 * Null when there are none.
 */
export function unapprovedDraftsWarning(headers: ForecastHeader[]): string | null {
  const planKey = (header: ForecastHeader) => `${header.marketplace}|${header.sales_channel ?? ''}`.toLowerCase();
  const manual = headers.filter((header) => !isAutomaticForecast(header));
  const approved = new Set(manual.filter((header) => header.status === 'approved').map(planKey));
  const drafts = manual.filter((header) => header.status === 'draft' && !approved.has(planKey(header)));
  if (drafts.length === 0) return null;
  const shown = drafts.slice(0, 5).map((header) => `${header.uuid} (${header.marketplace} ${header.sales_channel ?? ''} from ${header.period})`);
  const more = drafts.length > shown.length ? ` and ${drafts.length - shown.length} more` : '';
  return `Not applied: ${drafts.length} draft forecast(s) with no approved manual forecast for their marketplace and sales channel. Only an approved forecast overrides the automatic one. Drafts: ${shown.join(', ')}${more}.`;
}

const PARALLEL_READS = 4;

export type ForecastPlanRequest = {
  selectors: string[];
  /** Lower-cased; empty means all. */
  countryCodes?: string[];
  salesChannels?: string[];
};

export function matchesHeaderFilters(header: ForecastHeader, request: Pick<ForecastPlanRequest, 'countryCodes' | 'salesChannels'>): boolean {
  const countryCodes = request.countryCodes ?? [];
  const salesChannels = request.salesChannels ?? [];
  return (
    (countryCodes.length === 0 || countryCodes.includes(header.marketplace.trim().toLowerCase())) &&
    (salesChannels.length === 0 || salesChannels.includes((header.sales_channel ?? '').trim().toLowerCase()))
  );
}

/**
 * The forecasts of a company that a request asks for, with their items, and the headers of all of
 * them. A failure (e.g. the user lacks the permission) does not fail the read tool: it is a warning,
 * and what could be read is returned.
 */
export async function loadForecastPlans(
  token: string,
  companyId: number,
  request: ForecastPlanRequest,
): Promise<{ plans: ForecastPlan[]; headers: ForecastHeader[]; warnings: string[] }> {
  const warnings: string[] = [];
  const plans: ForecastPlan[] = [];
  let headers: ForecastHeader[] = [];
  const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

  let companyUuid: string;
  try {
    companyUuid = await resolveCompanyUuid({ company_id: companyId }, token);
    headers = await listForecastHeaders(token, companyUuid);
  } catch (error) {
    return {
      plans,
      headers: [],
      warnings: [`Forecast plans of company ${companyId} could not be read from the NeonPanel Forecasts API; showing automatic forecasts only. ${describe(error)}`],
    };
  }

  const matching = headers.filter((header) => matchesHeaderFilters(header, request));
  const selected = selectForecasts(matching, request.selectors);
  for (let index = 0; index < selected.length; index += PARALLEL_READS) {
    const batch = selected.slice(index, index + PARALLEL_READS);
    const results = await Promise.allSettled(batch.map((header) => getForecast(token, companyUuid, header.uuid)));
    results.forEach((result, position) => {
      if (result.status === 'fulfilled') {
        plans.push({ company_id: companyId, ...result.value });
      } else {
        const header = batch[position];
        warnings.push(`Forecast ${header.uuid} (${header.marketplace} ${header.sales_channel ?? ''}, ${header.status}) could not be read and is missing from the result. ${describe(result.reason)}`);
      }
    });
  }

  if (request.selectors.length === 0 || request.selectors.some((value) => value.trim().toLowerCase() === PLAN_DATASET)) {
    const drafts = unapprovedDraftsWarning(matching);
    if (drafts) warnings.push(drafts);
  }
  for (const selector of request.selectors) {
    const value = selector.trim().toLowerCase();
    if (/^(manual|auto):/.test(value) && !matching.some((header) => isPinnedForecast(header, [value]))) {
      warnings.push(`No forecast ${selector.trim()} in company ${companyId} for the given filters.`);
    }
  }
  return { plans, headers, warnings };
}

/** The months of a plan's items, optionally of some inventory items only. */
export function expandPlan(plan: ForecastPlan, reference: ForecastReference | null, inventoryIds?: Set<number>): ForecastRow[] {
  const { header } = plan;
  const updatedAt = formatTimestamp(header.updated_at);
  const rows: ForecastRow[] = [];
  for (const item of plan.items) {
    if (inventoryIds && !inventoryIds.has(item.inventory_id)) continue;
    const scenarioId = item.scenario ? Number(item.scenario.id) : null;
    const scenario = scenarioId === null ? undefined : reference?.scenarios.get(scenarioId);
    item.units.forEach((units, month) => {
      rows.push({
        company_id: plan.company_id,
        forecast_uuid: header.uuid,
        forecast_status: header.status,
        dataset: forecastDataset(header),
        inventory_id: item.inventory_id,
        sku: nullableString(item.sku),
        country_code: header.marketplace.toUpperCase(),
        sales_channel: nullableString(header.sales_channel),
        forecast_period: addMonths(header.period, month),
        units_sold: units,
        sales_amount: units === 0 ? 0 : item.price === null ? null : units * item.price,
        currency: nullableString(header.currency),
        scenario_uuid: scenario?.uuid ?? null,
        scenario_id: scenarioId,
        scenario_name: nullableString(item.scenario?.name) ?? scenario?.name ?? null,
        calc_period: updatedAt ? updatedAt.slice(0, 7) : null,
        updated_at: updatedAt,
      });
    });
  }
  return rows;
}

/** Sales of items without a price are unknown: they are left out of totals, and the caller says so. */
export function missingPriceWarning(rows: ForecastRow[]): string | null {
  const items = new Set(rows.filter((row) => row.sales_amount === null).map((row) => `${row.forecast_uuid}:${row.inventory_id}`));
  return items.size === 0
    ? null
    : `${items.size} forecast item(s) have units but no price: their sales_amount is unknown (null) and left out of sales totals.`;
}

/** Units and sales summed so that units without a known price don't distort the unit price. */
export type Amounts = { units_sold: number; sales_amount: number | null; priced_units: number };

export function emptyAmounts(): Amounts {
  return { units_sold: 0, sales_amount: null, priced_units: 0 };
}

export function addAmounts(total: Amounts, units: number, sales: number | null, pricedUnits = sales === null ? 0 : units): void {
  total.units_sold += units;
  if (sales === null) return;
  total.sales_amount = (total.sales_amount ?? 0) + sales;
  total.priced_units += pricedUnits;
}

/** The amounts as the tools return them. */
export function amountFields(total: Amounts) {
  return {
    units_sold: Math.round(total.units_sold),
    sales_amount: total.sales_amount === null ? null : round(total.sales_amount, 2),
    unit_price: total.sales_amount === null ? null : unitPrice(total.priced_units, total.sales_amount),
  };
}

/** Reference data is optional decoration (scenario uuid, Amazon marketplace id): never fail on it. */
export function loadForecastReferenceSafe(companyId: number, warnings: string[]): Promise<ForecastReference | null> {
  return loadForecastReference(companyId).catch((error) => {
    warnings.push(`Scenario/marketplace reference data unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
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
