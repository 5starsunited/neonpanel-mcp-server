import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

/** Fake NeonPanel API: companies and a paginated GET /forecasts (manual forecasts, forecasts_v2). */
const requests: URL[] = [];
const manualItem = (period: string, units: number, extra: Record<string, unknown> = {}) => ({
  uuid: `u-${period}`,
  scenario: { id: 3, name: 'Promo Q1' },
  marketplace: 'US',
  sales_channel: 'Amazon',
  inventory_id: 4502,
  sku: 'FSE-MEK-001',
  period,
  units_sold: units,
  sales_amount: units * 10,
  currency: 'USD',
  origin: 'mcp',
  author_type: 'ai',
  author_name: 'forecast-agent',
  user: null,
  reason: 'promo',
  note: null,
  updated_at: '2026-12-14T10:00:00.000000Z',
  ...extra,
});
const pages = [
  [manualItem('2027-01', 100), manualItem('2027-02', 200)],
  [manualItem('2027-03', 300, { updated_at: '2026-12-15T09:30:00.000000Z' })],
  [manualItem('2027-04', 400)],
];

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '', 'http://x');
  requests.push(url);
  const send = (status: number, payload: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  if (url.pathname === '/api/v1/companies') {
    // 61 companies, 60 per page: company 9 is alone on page 2.
    const all = [{ id: 7, uuid: 'cu-7' }, { id: 8, uuid: 'cu-8' }, ...Array.from({ length: 58 }, (_, i) => ({ id: 100 + i, uuid: `cu-${100 + i}` })), { id: 9, uuid: 'cu-9' }];
    const page = Number(url.searchParams.get('page') ?? 1);
    return send(200, { data: all.slice((page - 1) * 60, page * 60) });
  }
  if (url.pathname === '/api/v1/companies/cu-7/forecasts' && req.method === 'GET') {
    const page = Number(url.searchParams.get('page') ?? 1);
    return send(200, { current_page: page, per_page: 500, last_page: pages.length, total: 4, data: pages[page - 1] ?? [] });
  }
  if (url.pathname === '/api/v1/companies/cu-8/forecasts') return send(403, { message: 'Forbidden' });
  return send(404, {});
});

let api: typeof import('../src/tools/athena_tools/tools/forecasting/write_sales_forecast/forecast-api');
let read: typeof import('../src/tools/athena_tools/tools/forecasting/forecast-read');
let details: typeof import('../src/tools/athena_tools/tools/forecasting/get_sales_forecast_details/register');
let list: typeof import('../src/tools/athena_tools/tools/forecasting/list_sales_forecasts/register');
let compare: typeof import('../src/tools/athena_tools/tools/forecasting/compare_sales_forecast_scenarios/register');

const reference = Promise.resolve({
  scenarios: new Map([[3, { uuid: 'scen-uuid-3', name: 'Promo Q1' }]]),
  marketplaceIds: new Map([['US', 'ATVPDKIKX0DER']]),
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.NEONPANEL_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api = await import('../src/tools/athena_tools/tools/forecasting/write_sales_forecast/forecast-api');
  read = await import('../src/tools/athena_tools/tools/forecasting/forecast-read');
  details = await import('../src/tools/athena_tools/tools/forecasting/get_sales_forecast_details/register');
  list = await import('../src/tools/athena_tools/tools/forecasting/list_sales_forecasts/register');
  compare = await import('../src/tools/athena_tools/tools/forecasting/compare_sales_forecast_scenarios/register');
});

after(() => server.close());

test('listForecasts follows every page with the filters and reports truncation', async () => {
  requests.length = 0;
  const all = await api.listForecasts('t', 'cu-7', { scenario_id: 3, period_from: '2027-01' });
  assert.deepEqual(all.rows.map((row) => row.period), ['2027-01', '2027-02', '2027-03', '2027-04']);
  assert.equal(all.truncated, false);
  const listed = requests.filter((url) => url.pathname.endsWith('/forecasts'));
  assert.deepEqual(listed.map((url) => url.searchParams.get('page')), ['1', '2', '3']);
  for (const url of listed) {
    assert.equal(url.searchParams.get('per_page'), '500');
    assert.equal(url.searchParams.get('scenario_id'), '3');
    assert.equal(url.searchParams.get('period_from'), '2027-01');
  }

  const capped = await api.listForecasts('t', 'cu-7', {}, { maxPages: 2 });
  assert.equal(capped.rows.length, 3);
  assert.equal(capped.truncated, true);
});

test('manual rows come back in the forecast row shape; an API failure is a warning, not an error', async () => {
  const { rows, warnings } = await read.fetchManualForecastRows('t', 7, reference);
  assert.deepEqual(warnings, []);
  assert.equal(rows.length, 4);
  assert.deepEqual(
    { ...rows[2] },
    {
      company_id: 7, inventory_id: 4502, sku: 'FSE-MEK-001', amazon_marketplace_id: 'ATVPDKIKX0DER', country_code: 'US',
      sales_channel: 'Amazon', forecast_period: '2027-03', units_sold: 300, sales_amount: 3000, currency: 'USD',
      dataset: 'manual', scenario_uuid: 'scen-uuid-3', scenario_id: 3, scenario_name: 'Promo Q1',
      calc_period: '2026-12', updated_at: '2026-12-15 09:30:00.000', origin: 'mcp',
    },
  );

  const denied = await read.fetchManualForecastRows('t', 8, reference);
  assert.deepEqual(denied.rows, []);
  assert.match(denied.warnings[0], /Manual forecasts could not be read/);
});

const autoItem = {
  company_id: 7, inventory_id: 4502, sku: 'FSE-MEK-001', seasonality_pattern: '1;1;1;1;1;1;1;1;1;1;1;1',
  sales_forecast_scenario_id: 42, sales_forecast_scenario_name: 'rwlt_monthly_plan', sales_forecast_scenario_uuid: 'rwlt_monthly_plan',
  forecast_run_period: '2026-12', forecast_run_updated_at: '2026-12-05 08:11:16.294',
  auto_plan_json: JSON.stringify([
    { currency: 'USD', period: '2027-02', units_sold: 20, sales_amount: 200 },
    { currency: 'USD', period: '2027-01', units_sold: 10.4, sales_amount: 100 },
  ]),
  actuals_json: JSON.stringify([{ currency: 'USD', period: '2026-11', units_sold: 5, sales_amount: 50 }]),
};

test('get_sales_forecast_details lays the API manual plan over the automatic run', async () => {
  const { rows: manual } = await read.fetchManualForecastRows('t', 7, reference);
  const options = { horizonMonths: 2, includePlanSeries: true, includeActuals: true };
  const selection = { scenarios: [], salesChannels: [], countryCodes: [] };

  const [merged] = details.buildItemCurrencyRows(autoItem, manual, selection, 2);
  const row = details.toDetailRow(merged, options);
  assert.equal(row.sales_forecast_scenario_name, 'manual');
  assert.equal(row.sales_forecast_scenario_uuid, 'scen-uuid-3');
  assert.equal(row.forecast_run_updated_at, '2026-12-15 09:30:00.000');
  assert.deepEqual(JSON.parse(String(row.forecast_series_json)), [
    { period: '2027-01', units_sold: 100, sales_amount: 1000, unit_price: 10, seasonality_index: 1 },
    { period: '2027-02', units_sold: 200, sales_amount: 2000, unit_price: 10, seasonality_index: 1 },
  ]);
  assert.deepEqual(JSON.parse(String(row.actuals_series_json)), [{ period: '2026-11', units_sold: 5, sales_amount: 50, unit_price: 10 }]);

  // Pinned to the automatic scenario, the manual plan does not apply.
  const [pinned] = details.buildItemCurrencyRows(autoItem, manual, { ...selection, scenarios: ['rwlt_monthly_plan'] }, 2);
  const autoRow = details.toDetailRow(pinned, options);
  assert.equal(autoRow.sales_forecast_scenario_name, 'rwlt_monthly_plan');
  assert.deepEqual(JSON.parse(String(autoRow.forecast_series_json)).map((p: any) => [p.period, p.units_sold]), [['2027-01', 10], ['2027-02', 20]]);

  // Selected by manual scenario name, it applies again.
  const [byName] = details.buildItemCurrencyRows(autoItem, manual, { ...selection, scenarios: ['promo q1'] }, 2);
  assert.equal(byName.fields.sales_forecast_scenario_id, 3);
});

test('list_sales_forecasts adds one run per manual scenario, newest first', async () => {
  const { rows: manual } = await read.fetchManualForecastRows('t', 7, reference);
  const autoRun = {
    company_id: 7, calc_period: '2026-12', updated_at: '2026-12-05 08:11:16.294', dataset: 'rwlt_monthly_plan',
    marketplace_ids: [], currencies: [], sales_channels: [], country_codes: [],
  };
  const runs = list.mergeForecastRuns([autoRun], list.summarizeManualRuns(manual), 10);
  assert.deepEqual(runs.map((run) => run.dataset), ['manual', 'rwlt_monthly_plan']);
  assert.deepEqual(
    { ...runs[0], marketplace_ids: undefined, currencies: undefined, sales_channels: undefined, country_codes: undefined },
    {
      company_id: 7, calc_period: '2026-12', updated_at: '2026-12-15 09:30:00.000', dataset: 'manual', scenario_uuid: 'scen-uuid-3',
      scenario_id: 3, scenario_name: 'Promo Q1', item_count: 1, period_count: 4, period_start: '2027-01', period_end: '2027-04',
      total_rows: 4, total_units: 1000, total_sales_amount: 10000, marketplace_ids: undefined, currencies: undefined,
      sales_channels: undefined, country_codes: undefined, sku_count: 1,
    },
  );
  assert.equal(list.mergeForecastRuns([autoRun], list.summarizeManualRuns(manual), 1).length, 1);
});

test('compare_sales_forecast_scenarios merges manual series with the automatic rows, most recent periods kept', async () => {
  const { rows: manual } = await read.fetchManualForecastRows('t', 7, reference);
  const items = [{ company_id: 7, inventory_id: 4502, sku: 'FSE-MEK-001', marketplace_key: 'US', brand: 'FSE' }];
  const selection = {
    scenarioSelectors: [], compareMode: 'scenarios', runSelectorType: 'latest_n', latestN: 3, updatedAtFrom: null,
    updatedAtTo: null, periodStart: null, periodEnd: '2027-03', salesChannels: [],
  };
  const selected = compare.selectManualCompareRows(manual, selection);
  assert.deepEqual(selected.map((row) => row.forecast_period), ['2027-01', '2027-02', '2027-03']);

  const manualRows = compare.manualCompareDetailRows(selected, items);
  assert.equal(manualRows[0].scenario_name, 'manual:scen-uuid-3');
  assert.equal(manualRows[0].run_updated_at, '2026-12-15 09:30:00.000');
  const autoRows = ['2027-01', '2027-02', '2027-03'].map((period) => ({
    company_id: 7, inventory_id: 4502, series_type: 'forecast', scenario_name: 'rwlt_monthly_plan',
    run_updated_at: '2026-12-05 08:11:16.294', period, units_sold: 1, sales_amount: 1, unit_price: 1, currency: 'USD',
  }));
  const merged = compare.mergeCompareRows(autoRows, manualRows, 4);
  assert.deepEqual(merged.map((row) => `${row.period} ${row.scenario_name}`), [
    '2027-02 manual:scen-uuid-3',
    '2027-02 rwlt_monthly_plan',
    '2027-03 manual:scen-uuid-3',
    '2027-03 rwlt_monthly_plan',
  ]);

  const grouped = compare.groupManualCompareRows(selected, items, ['company_id', 'brand']);
  assert.deepEqual(
    { ...grouped[0] },
    {
      company_id: 7, brand: 'FSE', series_type: 'forecast', scenario_name: 'manual:scen-uuid-3', run_updated_at: '2026-12-15 09:30:00.000',
      period: '2027-01', currency: 'USD', units_sold: 100, sales_amount: 1000, unit_price: 10, inventory_count: 1, sku_count: 1,
    },
  );

  // Only the automatic scenario requested: no manual series.
  assert.deepEqual(compare.selectManualCompareRows(manual, { ...selection, scenarioSelectors: ['rwlt_monthly_plan'] }), []);
  assert.equal(compare.selectManualCompareRows(manual, { ...selection, scenarioSelectors: ['3'] }).length, 3);
});

test('the company UUID is found beyond the first page of /api/v1/companies', async () => {
  const { resolveCompanyUuid } = await import('../src/tools/athena_tools/tools/supply_chain/planning-rest');
  requests.length = 0;
  assert.equal(await resolveCompanyUuid({ company_id: 9 }, 't'), 'cu-9');
  assert.deepEqual(requests.filter((url) => url.pathname === '/api/v1/companies').map((url) => url.searchParams.get('page')), ['1', '2']);
  await assert.rejects(resolveCompanyUuid({ company_id: 999 }, 't'), /not found/);
});
