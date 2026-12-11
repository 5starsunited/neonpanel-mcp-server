import { neonPanelRequest, NeonPanelApiError } from '../../../../../clients/neonpanel-api';

/**
 * Manual forecast overrides are stored through the NeonPanel Forecast API (Aurora `forecasts` /
 * `forecast_items`), the same tables the Data Uploads page writes. Downstream, a monthly
 * `type=target` forecast with parameter `units_sold` (and optionally `sales_price`) becomes
 * `dataset='manual'` rows (ClickHouse etl.ui_sales_forecast_ingest, the lakehouse marts).
 *
 * One scenario of one marketplace is one forecast per parameter:
 *   name = scenario slug, version = "mcp-<marketplace code>[-<sales channel>]".
 * The API keeps (company, marketplace, name, version, parameter) unique, and the version prefix
 * marks MCP-written plans so readers can keep the scenario slug equal to `name`.
 * The API has no upsert: an existing (sku, period) item is updated with PUT, a new one is
 * created with POST (at most 12 items per request).
 */

export const MCP_VERSION_PREFIX = 'mcp-';
export const ITEMS_PER_POST = 12;
const PAGE_SIZE = 60;

export type ForecastRow = {
  scenario: string;
  marketplaceCode: string;
  salesChannel: string;
  sku: string;
  /** YYYY-MM */
  period: string;
  units: number;
  salesAmount: number;
  currency: string;
};

export type UpsertResult = {
  forecastsCreated: number;
  itemsCreated: number;
  itemsUpdated: number;
  itemsUnchanged: number;
};

type Page<T> = { data?: T[]; current_page?: number; last_page?: number };
type ForecastEntry = { uuid?: string; name?: string; version?: string; parameter?: string };
type ForecastItemEntry = { uuid?: string; sku?: string; period?: string; value?: string | number | null };

export function forecastVersion(marketplaceCode: string, salesChannel: string): string {
  const channel = salesChannel.trim();
  const suffix = !channel || channel.toLowerCase() === 'amazon'
    ? ''
    : `-${channel.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  return `${MCP_VERSION_PREFIX}${marketplaceCode.trim().toUpperCase()}${suffix}`.slice(0, 90);
}

/** Value strings as the API stores them; a price is revenue per unit (0 when no units). */
export function itemValues(row: ForecastRow): { units_sold: string; sales_price: string } {
  const price = row.units > 0 ? row.salesAmount / row.units : 0;
  return { units_sold: formatNumber(row.units), sales_price: formatNumber(price) };
}

function formatNumber(value: number): string {
  return String(Math.round(value * 1e6) / 1e6);
}

function samePeriod(a: string | undefined, period: string): boolean {
  return (a ?? '').slice(0, 7) === period;
}

async function listAll<T>(token: string, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page += 1) {
    const response = await neonPanelRequest<Page<T>>({ token, path, query: { page, per_page: PAGE_SIZE } });
    out.push(...(response?.data ?? []));
    if (!response?.last_page || page >= response.last_page) return out;
  }
}

const key = (...parts: string[]) => parts.join('\u0000');

export async function upsertForecastRows(
  token: string,
  companyUuid: string,
  rows: ForecastRow[],
): Promise<UpsertResult> {
  const base = `/api/v1/companies/${encodeURIComponent(companyUuid)}/forecasts`;
  const result: UpsertResult = { forecastsCreated: 0, itemsCreated: 0, itemsUpdated: 0, itemsUnchanged: 0 };

  let forecasts = await listAll<ForecastEntry>(token, base);
  const forecastUuid = (name: string, version: string, parameter: string) =>
    forecasts.find((f) => f.name === name && f.version === version && f.parameter === parameter)?.uuid;

  const groups = new Map<string, ForecastRow[]>();
  for (const row of rows) {
    const k = key(row.scenario, row.marketplaceCode.toUpperCase(), row.salesChannel);
    const group = (groups.get(k) ?? []).filter((r) => !(r.sku === row.sku && r.period === row.period));
    groups.set(k, [...group, row]); // a repeated (sku, period) in one call: the last value wins
  }

  for (const groupRows of groups.values()) {
    const first = groupRows[0];
    const version = forecastVersion(first.marketplaceCode, first.salesChannel);
    for (const parameter of ['units_sold', 'sales_price'] as const) {
      let uuid = forecastUuid(first.scenario, version, parameter);
      if (!uuid) {
        try {
          const created = await neonPanelRequest<ForecastEntry>({
            token,
            path: base,
            method: 'POST',
            body: {
              name: first.scenario,
              version,
              periodicity: 'month',
              unit: parameter === 'units_sold' ? 'units' : first.currency.toUpperCase(),
              type: 'target',
              parameter,
              marketplace: first.marketplaceCode.toUpperCase(),
              sales_channel: first.salesChannel || 'Amazon',
            },
          });
          uuid = created?.uuid;
          result.forecastsCreated += 1;
        } catch (error) {
          // 409: created concurrently by another writer; read it back.
          if (!(error instanceof NeonPanelApiError && error.status === 409)) throw error;
          forecasts = await listAll<ForecastEntry>(token, base);
          uuid = forecastUuid(first.scenario, version, parameter);
        }
        if (!uuid) {
          throw new NeonPanelApiError(`Forecast ${first.scenario}/${version}/${parameter} could not be created or found.`, {
            status: 502,
            code: 'forecast_not_found',
          });
        }
      }

      const itemsPath = `${base}/${encodeURIComponent(uuid)}/items`;
      const existing = await listAll<ForecastItemEntry>(token, itemsPath);
      const toCreate: Array<{ sku: string; period: string; value: string }> = [];
      for (const row of groupRows) {
        const value = itemValues(row)[parameter];
        const current = existing.find((item) => item.sku === row.sku && samePeriod(item.period, row.period));
        if (!current?.uuid) {
          toCreate.push({ sku: row.sku, period: `${row.period}-01`, value });
        } else if (String(current.value ?? '') === value) {
          result.itemsUnchanged += 1;
        } else {
          await neonPanelRequest({
            token,
            path: `${itemsPath}/${encodeURIComponent(current.uuid)}`,
            method: 'PUT',
            body: { value },
          });
          result.itemsUpdated += 1;
        }
      }
      for (let i = 0; i < toCreate.length; i += ITEMS_PER_POST) {
        const items = toCreate.slice(i, i + ITEMS_PER_POST);
        await neonPanelRequest({ token, path: itemsPath, method: 'POST', body: { items } });
        result.itemsCreated += items.length;
      }
    }
  }
  return result;
}
