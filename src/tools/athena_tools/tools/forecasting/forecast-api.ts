import { neonPanelRequest } from '../../../../clients/neonpanel-api';

/**
 * Reads of the NeonPanel Forecasts API. A forecast is a 24-month plan of one marketplace and sales
 * channel: a header (ForecastResource) and one item per inventory item with a unit price and the
 * units of each month, counted from the header's `period`.
 */
export type ForecastStatus = 'draft' | 'approved' | 'superseded';

export type ForecastHeader = {
  uuid: string;
  marketplace: string;
  sales_channel: string | null;
  currency: string | null;
  /** First month, YYYY-MM: units[0] of every item. */
  period: string;
  source: string | null;
  status: ForecastStatus;
  parent_uuid: string | null;
  items_count: number | null;
  origin: string | null;
  /** user, ai or system (a system client, e.g. the forecasting job). */
  author_type?: string | null;
  user?: { id: number } | null;
  approved_by?: { id: number } | null;
  updated_at: string | null;
};

export type ForecastItem = {
  inventory_id: number;
  sku: string | null;
  scenario: { id: number; name: string } | null;
  price: number | null;
  units: number[];
};

const LIST_PAGE_SIZE = 500;
/** A forecast can hold 10,000 items x 24 months, more than the default request timeout allows for. */
const DETAIL_TIMEOUT_MS = 60000;
const STATUSES: ReadonlySet<unknown> = new Set(['draft', 'approved', 'superseded']);
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

function forecastsPath(companyUuid: string, forecastUuid?: string): string {
  const base = `/api/v1/companies/${encodeURIComponent(companyUuid)}/forecasts`;
  return forecastUuid === undefined ? base : `${base}/${encodeURIComponent(forecastUuid)}`;
}

/**
 * The API changed shape once while the tools kept reading it, which showed up as empty plans rather
 * than as an error. So the fields the tools depend on are checked, and anything else is refused.
 */
function assertShape(valid: boolean, what: string): asserts valid {
  if (!valid) throw new Error(`Unexpected ${what} in the NeonPanel Forecasts API response; the tool needs an update.`);
}

function assertHeader(value: unknown): asserts value is ForecastHeader {
  const header = value as Partial<ForecastHeader> | null;
  assertShape(
    typeof header === 'object' && header !== null && typeof header.uuid === 'string' && typeof header.marketplace === 'string' &&
      typeof header.period === 'string' && PERIOD.test(header.period) && STATUSES.has(header.status),
    'forecast',
  );
}

function assertItem(value: unknown): asserts value is ForecastItem {
  const item = value as Partial<ForecastItem> | null;
  assertShape(
    typeof item === 'object' && item !== null && Number.isInteger(item.inventory_id) && Array.isArray(item.units) &&
      item.units.every((units) => Number.isFinite(units)) &&
      (item.price === null || Number.isFinite(item.price)),
    'forecast item',
  );
}

/** Every forecast of the company (all statuses, newest first), without items. */
export async function listForecastHeaders(token: string, companyUuid: string): Promise<ForecastHeader[]> {
  const headers: ForecastHeader[] = [];
  for (let page = 1; ; page += 1) {
    const response = await neonPanelRequest<{ last_page?: number; data?: unknown }>({
      token,
      path: forecastsPath(companyUuid),
      query: { page, per_page: LIST_PAGE_SIZE },
    });
    assertShape(Array.isArray(response?.data), 'forecast list');
    for (const header of response.data as unknown[]) {
      assertHeader(header);
      headers.push(header);
    }
    if ((response.data as unknown[]).length === 0 || page >= (Number(response.last_page) || 1)) return headers;
  }
}

/** One forecast with all its items. */
export async function getForecast(
  token: string,
  companyUuid: string,
  forecastUuid: string,
): Promise<{ header: ForecastHeader; items: ForecastItem[] }> {
  const response = await neonPanelRequest<unknown>({
    token,
    path: forecastsPath(companyUuid, forecastUuid),
    timeoutMs: DETAIL_TIMEOUT_MS,
  });
  assertHeader(response);
  const items = (response as { items?: unknown }).items;
  assertShape(Array.isArray(items), 'forecast items');
  for (const item of items as unknown[]) assertItem(item);
  return { header: response, items: items as ForecastItem[] };
}
