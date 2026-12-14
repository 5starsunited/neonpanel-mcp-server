import { neonPanelRequest } from '../../../../../clients/neonpanel-api';

export type ForecastWrite = {
  inventory_id?: number;
  sku?: string;
  marketplace: string;
  sales_channel?: string;
  scenario_id?: number;
  scenario?: string;
  forecast_period: string;
  units_sold: number;
  sales_amount: number;
  currency?: string;
  note?: string;
};

export type ForecastUpsertRequest = {
  reason: string;
  origin: 'mcp';
  author_type: 'user' | 'ai';
  author_name?: string;
  dry_run: boolean;
  items: Array<Record<string, unknown>>;
};

export type ForecastUpsertResponse = {
  dry_run: boolean;
  items: Array<{ index: number; status: 'created' | 'updated' | 'unchanged'; uuid: string | null }>;
};

type Scenario = { id: number; name: string };

function companyPath(companyUuid: string, resource: 'forecasts' | 'scenarios'): string {
  return `/api/v1/companies/${encodeURIComponent(companyUuid)}/${resource}`;
}

export async function listScenarios(token: string, companyUuid: string): Promise<Scenario[]> {
  const response = await neonPanelRequest<unknown>({ token, path: companyPath(companyUuid, 'scenarios') });
  const rows = Array.isArray(response)
    ? response
    : Array.isArray((response as { data?: unknown })?.data) ? (response as { data: unknown[] }).data : [];
  return rows
    .map((row) => row as { id?: unknown; name?: unknown })
    .filter((row) => Number.isInteger(Number(row.id)) && typeof row.name === 'string')
    .map((row) => ({ id: Number(row.id), name: String(row.name) }));
}

/**
 * Maps scenario names to ids (case-insensitive, trimmed). Returns the names that matched no scenario
 * so the caller can reject the batch before writing.
 */
export function resolveScenarioNames(
  names: string[],
  scenarios: Scenario[],
): { ids: Map<string, number>; unknown: string[] } {
  const byName = new Map(scenarios.map((scenario) => [scenario.name.trim().toLowerCase(), scenario.id]));
  const ids = new Map<string, number>();
  const unknown: string[] = [];
  for (const name of names) {
    const id = byName.get(name.trim().toLowerCase());
    if (id === undefined) unknown.push(name);
    else ids.set(name, id);
  }
  return { ids, unknown };
}

export function toApiItem(write: ForecastWrite, scenarioId: number): Record<string, unknown> {
  const item: Record<string, unknown> = {
    scenario_id: scenarioId,
    marketplace: write.marketplace.trim().toUpperCase(),
    period: write.forecast_period,
    units_sold: write.units_sold,
    sales_amount: write.sales_amount,
  };
  if (write.inventory_id !== undefined) item.inventory_id = write.inventory_id;
  if (write.sku?.trim()) item.sku = write.sku.trim();
  if (write.sales_channel?.trim()) item.sales_channel = write.sales_channel.trim();
  if (write.currency?.trim()) item.currency = write.currency.trim().toUpperCase();
  if (write.note !== undefined) item.note = write.note;
  return item;
}

export function upsertForecasts(
  token: string,
  companyUuid: string,
  body: ForecastUpsertRequest,
): Promise<ForecastUpsertResponse> {
  return neonPanelRequest<ForecastUpsertResponse>({
    token,
    method: 'PUT',
    path: companyPath(companyUuid, 'forecasts'),
    body,
  });
}

/** Groups 422 `items.{index}.{field}` errors by row; other keys are batch-level. */
export function itemErrorsByIndex(errors: unknown): { byIndex: Map<number, string[]>; batch: string[] } {
  const byIndex = new Map<number, string[]>();
  const batch: string[] = [];
  if (!errors || typeof errors !== 'object' || Array.isArray(errors)) return { byIndex, batch };
  for (const [key, value] of Object.entries(errors as Record<string, unknown>)) {
    const messages = (Array.isArray(value) ? value : [value]).map(String);
    const match = key.match(/^items\.(\d+)\.(.+)$/);
    if (!match) {
      batch.push(...messages.map((message) => `${key}: ${message}`));
      continue;
    }
    const index = Number(match[1]);
    byIndex.set(index, [...(byIndex.get(index) ?? []), ...messages.map((message) => `${match[2]}: ${message}`)]);
  }
  return { byIndex, batch };
}
