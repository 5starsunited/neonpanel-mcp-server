import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { AthenaClient } from '@aws-sdk/client-athena';

/** Fake NeonPanel API: companies, a paginated GET /forecasts (headers) and GET /forecasts/{uuid} (with items). */
const requests: URL[] = [];
const months = (...units: number[]) => Array.from({ length: 24 }, (_, i) => units[i] ?? 0);
const item = (inventoryId: number, units: number[], extra: Record<string, unknown> = {}) => ({
  inventory_id: inventoryId, sku: `SKU-${inventoryId}`, scenario: { id: 42, name: 'Recency-Weighted Growth' }, price: 10, units, ...extra,
});
const header = (uuid: string, extra: Record<string, unknown> = {}) => ({
  uuid, marketplace: 'DE', sales_channel: 'Amazon', currency: 'EUR', period: '2026-11', source: 'manual', status: 'approved',
  parent_uuid: null, items_count: 1, origin: 'mcp', author_type: 'ai', author_name: 'forecast-agent', user: null, reason: 'plan',
  note: null, approved_by: null, approved_at: null, created_at: '2026-12-14T10:00:00+00:00', updated_at: '2026-12-15T09:30:00+00:00', ...extra,
});
type Fixture = { header: ReturnType<typeof header>; items: ReturnType<typeof item>[] };
const forecasts: Record<string, Fixture[]> = {
  // Item 1 is an EU pool item: the approved DE and FR forecasts both plan it.
  'cu-7': [
    { header: header('de-approved', { items_count: 2 }), items: [item(1, months(5, 6, 100, 200)), item(2, months(1, 1, 1, 1), { price: null })] },
    { header: header('fr-approved', { marketplace: 'FR', period: '2027-01', updated_at: '2026-12-16T08:00:00+00:00' }), items: [item(1, months(10, 20), { price: 20 })] },
    { header: header('de-draft', { status: 'draft', parent_uuid: 'de-approved' }), items: [item(1, months(0, 0, 999))] },
    { header: header('us-draft', { status: 'draft', marketplace: 'US', currency: 'USD', period: '2027-01' }), items: [item(3, months(7))] },
  ],
  // The forecasting job's forecasts next to people's.
  'cu-12': [
    { header: header('job-us', { source: 'auto', author_type: 'system', user: { id: 1 }, marketplace: 'US', approved_by: { id: 1 } }), items: [item(1, months(1, 1, 50))] },
    { header: header('job-ca', { source: 'auto', author_type: 'system', marketplace: 'CA' }), items: [item(1, months(1, 1, 60))] },
    { header: header('chosen-uk', { source: 'auto', author_type: 'system', user: { id: 1 }, marketplace: 'UK', approved_by: { id: 5 } }), items: [item(1, months(1, 1, 70))] },
    { header: header('person-eu', { marketplace: 'EU', user: { id: 5 }, approved_by: { id: 5 } }), items: [item(1, months(1, 1, 80))] },
    { header: header('job-eu-draft', { source: 'auto', author_type: 'system', marketplace: 'EU', status: 'draft' }), items: [item(1, months(1, 1, 90))] },
    { header: header('job-mx-draft', { source: 'auto', author_type: 'system', marketplace: 'MX', status: 'draft' }), items: [item(1, months(1))] },
    { header: header('person-us-draft', { marketplace: 'US', status: 'draft' }), items: [item(1, months(1))] },
  ],
  'cu-10': [{ header: header('ok'), items: [item(1, months(1, 1, 1))] }, { header: header('broken', { marketplace: 'FR' }), items: [] }],
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '', 'http://x');
  requests.push(url);
  const send = (status: number, payload: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  if (url.pathname === '/api/v1/companies') {
    // 63 companies, 60 per page: company 9 is on page 2.
    const all = [
      { id: 7, uuid: 'cu-7' }, { id: 8, uuid: 'cu-8' }, { id: 10, uuid: 'cu-10' }, { id: 11, uuid: 'cu-11' }, { id: 12, uuid: 'cu-12' },
      ...Array.from({ length: 57 }, (_, i) => ({ id: 100 + i, uuid: `cu-${100 + i}` })), { id: 9, uuid: 'cu-9' },
    ];
    const page = Number(url.searchParams.get('page') ?? 1);
    return send(200, { data: all.slice((page - 1) * 60, page * 60) });
  }
  if (url.pathname.startsWith('/api/v1/permissions/')) return send(200, { companies: [{ id: 7 }] });
  const match = url.pathname.match(/^\/api\/v1\/companies\/([^/]+)\/forecasts(?:\/([^/]+))?$/);
  if (match?.[1] === 'cu-8') return send(403, { message: 'Forbidden' });
  // The row-per-month response of the previous API.
  if (match?.[1] === 'cu-11') return send(200, { last_page: 1, data: [{ uuid: 'u', marketplace: 'US', period: '2027-01', units_sold: 5, sales_amount: 50 }] });
  const company = match ? forecasts[match[1]] : undefined;
  if (!match || !company) return send(404, {});
  if (match[2] === 'broken') return send(500, { message: 'Server error' });
  if (match[2]) {
    const found = company.find((forecast) => forecast.header.uuid === match[2]);
    return found ? send(200, { ...found.header, items: found.items }) : send(404, { message: 'Forecast not found.' });
  }
  // Two headers a page, whatever per_page says, so paging is exercised.
  const page = Number(url.searchParams.get('page') ?? 1);
  return send(200, {
    current_page: page, per_page: 2, last_page: Math.ceil(company.length / 2), total: company.length,
    data: company.slice((page - 1) * 2, page * 2).map((forecast) => forecast.header),
  });
});

let api: typeof import('../src/tools/athena_tools/tools/forecasting/forecast-api');
let read: typeof import('../src/tools/athena_tools/tools/forecasting/forecast-read');
let details: typeof import('../src/tools/athena_tools/tools/forecasting/get_sales_forecast_details/register');
let list: typeof import('../src/tools/athena_tools/tools/forecasting/list_sales_forecasts/register');
let compare: typeof import('../src/tools/athena_tools/tools/forecasting/compare_sales_forecast_scenarios/register');

const reference = {
  scenarios: new Map([[42, { uuid: 'rwlt_monthly_plan', name: 'Recency-Weighted Growth' }]]),
  marketplaceIds: new Map([['DE', 'A1PA6795UKMFR9']]),
};

/** Fake Athena: answers the tools' queries by what they read. */
const athenaRows = (sql: string): Array<Record<string, string>> => {
  if (sql.includes("'scenario' AS kind")) return [{ kind: 'scenario', ref_key: '42', ref_value: 'rwlt_monthly_plan', ref_name: 'Recency-Weighted Growth' }];
  if (sql.includes('auto_plan_json')) return [1, 3].map((id) => ({ company_id: '7', inventory_id: String(id), sku: `SKU-${id}`, sales_forecast_scenario_name: 'rwlt_monthly_plan', auto_plan_json: autoItem.auto_plan_json }));
  if (sql.includes('forecast_runs')) return [{ company_id: '7', calc_period: '2026-12', dataset: 'rwlt_monthly_plan', updated_at: '2026-12-05 08:11:16.294' }];
  if (sql.includes('sales_forecast_all')) return [{ company_id: '7', inventory_id: '1', scenario_name: 'rwlt_monthly_plan', series_type: 'forecast', period: '2027-01' }];
  return [{ company_id: '7', inventory_id: '1', sku: 'SKU-1' }];
};
const realSend = AthenaClient.prototype.send;
const queries: string[] = [];
(AthenaClient.prototype as any).send = async (command: any) => {
  const { input } = command;
  if (command.constructor.name === 'StartQueryExecutionCommand') return { QueryExecutionId: String(queries.push(input.QueryString) - 1) };
  if (command.constructor.name === 'GetQueryExecutionCommand') return { QueryExecution: { Status: { State: 'SUCCEEDED' } } };
  const rows = athenaRows(queries[Number(input.QueryExecutionId)]);
  const names = Object.keys(rows[0]);
  const type = (name: string) => (['company_id', 'inventory_id'].includes(name) ? 'bigint' : 'varchar');
  return {
    ResultSet: {
      ResultSetMetadata: { ColumnInfo: names.map((Name) => ({ Name, Type: type(Name) })) },
      Rows: [names, ...rows.map((row) => names.map((name) => row[name]))].map((values) => ({ Data: values.map((VarCharValue) => ({ VarCharValue })) })),
    },
  };
};

before(async () => {
  process.env.AWS_REGION ??= 'us-east-1';
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.NEONPANEL_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api = await import('../src/tools/athena_tools/tools/forecasting/forecast-api');
  read = await import('../src/tools/athena_tools/tools/forecasting/forecast-read');
  details = await import('../src/tools/athena_tools/tools/forecasting/get_sales_forecast_details/register');
  list = await import('../src/tools/athena_tools/tools/forecasting/list_sales_forecasts/register');
  compare = await import('../src/tools/athena_tools/tools/forecasting/compare_sales_forecast_scenarios/register');
});

after(() => {
  AthenaClient.prototype.send = realSend;
  server.close();
});

async function rowsOf(selectors: string[], inventoryIds?: number[]) {
  const { plans } = await read.loadForecastPlans('t', 7, { selectors });
  return plans.flatMap((plan) => read.expandPlan(plan, reference, inventoryIds && new Set(inventoryIds)));
}

test('listForecastHeaders follows every page', async () => {
  requests.length = 0;
  const headers = await api.listForecastHeaders('t', 'cu-7');
  assert.deepEqual(headers.map((h) => h.uuid), ['de-approved', 'fr-approved', 'de-draft', 'us-draft']);
  assert.deepEqual(requests.map((url) => [url.searchParams.get('page'), url.searchParams.get('per_page')]), [['1', '500'], ['2', '500']]);
});

test('only approved forecasts are read by default; drafts without an approved plan are reported', async () => {
  requests.length = 0;
  const { plans, warnings } = await read.loadForecastPlans('t', 7, { selectors: [] });
  assert.deepEqual(plans.map((plan) => plan.header.uuid), ['de-approved', 'fr-approved']);
  assert.ok(!requests.some((url) => url.pathname.endsWith('-draft')), 'draft items are not fetched');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1 draft forecast\(s\).*us-draft \(US Amazon from 2027-01\)/);
  assert.doesNotMatch(warnings[0], /de-draft/);
});

test('selectors: a uuid pins any status, manual means approved, scenarios mean automatic runs', async () => {
  const uuids = async (...selectors: string[]) => (await read.loadForecastPlans('t', 7, { selectors })).plans.map((plan) => plan.header.uuid);
  assert.deepEqual(await uuids('de-draft'), ['de-draft']);
  assert.deepEqual(await uuids('MANUAL:DE-DRAFT', 'fr-approved'), ['fr-approved', 'de-draft']);
  assert.deepEqual(await uuids('manual'), ['de-approved', 'fr-approved']);
  // Every plan item carries scenario 42, the scenario of the automatic runs: it must not select plans.
  for (const selector of ['rwlt_monthly_plan', '42', 'Recency-Weighted Growth']) assert.deepEqual(await uuids(selector), []);
  assert.deepEqual((await read.loadForecastPlans('t', 7, { selectors: ['rwlt_monthly_plan'] })).warnings, []);

  const missing = await read.loadForecastPlans('t', 7, { selectors: ['manual:nope'] });
  assert.match(missing.warnings[0], /No forecast manual:nope/);

  const french = await read.loadForecastPlans('t', 7, { selectors: [], countryCodes: ['fr'], salesChannels: ['amazon'] });
  assert.deepEqual(french.plans.map((plan) => plan.header.uuid), ['fr-approved']);
});

test("the job's own approved forecasts are automatic runs, not plans", async () => {
  const load = (...selectors: string[]) => read.loadForecastPlans('t', 12, { selectors });
  const uuids = async (...selectors: string[]) => (await load(...selectors)).plans.map((plan) => plan.header.uuid);
  // A forecast the job calculated but a person approved is a plan; so is one of the EU marketplace.
  assert.deepEqual(await uuids(), ['chosen-uk', 'person-eu']);
  assert.deepEqual(await uuids('manual'), ['chosen-uk', 'person-eu']);
  assert.deepEqual(await uuids('job-us'), ['job-us']);
  assert.deepEqual(await uuids('auto:job-ca'), ['job-ca']);
  // The person's US draft is reported although the job approved a US forecast; the job's drafts are not.
  const { headers, plans, warnings } = await load();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1 draft forecast\(s\).*person-us-draft/);
  assert.match((await load('auto:nope')).warnings[0], /No forecast auto:nope/);

  const listed = (selectors: string[], statuses: string[]) =>
    list.listForecastRuns(headers, plans, reference, 12, { selectors, statuses, countryCodes: [], salesChannels: [] })
      .map((run) => `${run.dataset}:${run.forecast_uuid}`);
  assert.deepEqual(listed([], []), ['manual:chosen-uk', 'manual:person-eu']);
  assert.deepEqual(listed([], ['approved']), ['auto:job-us', 'auto:job-ca', 'manual:chosen-uk', 'manual:person-eu']);
  assert.deepEqual(listed(['manual'], ['draft']), ['manual:person-us-draft']);
  assert.deepEqual(listed(['auto'], ['draft']), ['auto:job-eu-draft', 'auto:job-mx-draft']);

  // Pinned, it keeps its own name in the details and in the comparison.
  const rows = (await load('job-us')).plans.flatMap((plan) => read.expandPlan(plan, reference));
  assert.equal(details.selectPlan(rows, [], { scenarios: ['job-us'], currentPeriod: '2027-01' })?.dataset, 'auto');
  assert.equal(compare.planCompareDetailRows(rows, [{ company_id: 12, inventory_id: 1 }])[0].scenario_name, 'auto:job-us');
});

test('an approved EU forecast replaces the automatic EU pool forecast', async () => {
  const rows = (await read.loadForecastPlans('t', 12, { selectors: ['person-eu'] })).plans.flatMap((plan) => read.expandPlan(plan, reference));
  const automatic = [{ currency: 'EUR', country_code: 'EU', period: '2027-01', units_sold: 7, sales_amount: 70 }];
  const run = details.selectPlan(rows, automatic, { scenarios: [], currentPeriod: '2027-01' });
  assert.deepEqual(run?.plan.filter((point) => point.period === '2027-01').map((point) => [point.units_sold, point.source]), [[80, 'forecast']]);
});

test('units become months counted from the period, across year ends', async () => {
  assert.equal(read.addMonths('2026-11', 1), '2026-12');
  assert.equal(read.addMonths('2026-11', 2), '2027-01');
  assert.equal(read.addMonths('2026-12', 23), '2028-11');
  const rows = (await rowsOf(['de-approved'], [1])).filter((row) => row.inventory_id === 1);
  assert.equal(rows.length, 24);
  assert.equal(rows.at(-1)?.forecast_period, '2028-10');
  assert.deepEqual(rows[2], {
    company_id: 7, forecast_uuid: 'de-approved', forecast_status: 'approved', dataset: 'manual', inventory_id: 1, sku: 'SKU-1', country_code: 'DE',
    sales_channel: 'Amazon', forecast_period: '2027-01', units_sold: 100, sales_amount: 1000, currency: 'EUR',
    scenario_uuid: 'rwlt_monthly_plan', scenario_id: 42, scenario_name: 'Recency-Weighted Growth', calc_period: '2026-12',
    updated_at: '2026-12-15 09:30:00.000',
  });
});

test('failures are warnings: no permission, one unreadable forecast, a response of another shape', async () => {
  const denied = await read.loadForecastPlans('t', 8, { selectors: [] });
  assert.deepEqual(denied.plans, []);
  assert.match(denied.warnings[0], /could not be read.*403/);

  const partial = await read.loadForecastPlans('t', 10, { selectors: [] });
  assert.deepEqual(partial.plans.map((plan) => plan.header.uuid), ['ok']);
  assert.match(partial.warnings[0], /Forecast broken \(FR Amazon, approved\) could not be read/);

  const oldShape = await read.loadForecastPlans('t', 11, { selectors: [] });
  assert.deepEqual(oldShape.plans, []);
  assert.match(oldShape.warnings[0], /Unexpected forecast in the NeonPanel Forecasts API response/);
});

const autoItem = {
  company_id: 7, inventory_id: 1, sku: 'SKU-1', seasonality_pattern: '1;1;1;1;1;1;1;1;1;1;1;1',
  sales_forecast_scenario_id: 42, sales_forecast_scenario_name: 'rwlt_monthly_plan', sales_forecast_scenario_uuid: 'rwlt_monthly_plan',
  forecast_run_period: '2026-12', forecast_run_updated_at: '2026-12-05 08:11:16.294',
  auto_plan_json: JSON.stringify([
    { currency: 'EUR', period: '2027-02', units_sold: 20, sales_amount: 200 },
    { currency: 'EUR', period: '2027-01', units_sold: 10.4, sales_amount: 100 },
  ]),
  actuals_json: JSON.stringify([{ currency: 'EUR', period: '2026-11', units_sold: 5, sales_amount: 50 }]),
};
const seriesOptions = { horizonMonths: 2, includePlanSeries: true, includeActuals: true };
const units = (row: Record<string, unknown>) => JSON.parse(String(row.forecast_series_json)).map((p: any) => [p.period, p.units_sold]);

test('get_sales_forecast_details: approved forecasts of an item add up and start at the current month', async () => {
  const [merged] = details.buildItemCurrencyRows(autoItem, await rowsOf([], [1]), { scenarios: [], currentPeriod: '2027-01' }, 2);
  const row = details.toDetailRow(merged, seriesOptions);
  assert.equal(row.sales_forecast_scenario_name, 'manual');
  assert.deepEqual(row.forecast_uuids, ['de-approved', 'fr-approved']);
  assert.equal(row.forecast_status, 'approved');
  assert.equal(row.forecast_run_updated_at, '2026-12-16 08:00:00.000');
  // DE 100 x 10 + FR 10 x 20, DE 200 x 10 + FR 20 x 20; the past months 2026-11 and 2026-12 don't use up the horizon.
  assert.deepEqual(JSON.parse(String(row.forecast_series_json)), [
    { period: '2027-01', units_sold: 110, sales_amount: 1200, unit_price: 10.909, seasonality_index: 1, source: 'forecast' },
    { period: '2027-02', units_sold: 220, sales_amount: 2400, unit_price: 10.909, seasonality_index: 1, source: 'forecast' },
  ]);
  assert.deepEqual(JSON.parse(String(row.actuals_series_json)), [{ period: '2026-11', units_sold: 5, sales_amount: 50, unit_price: 10 }]);
});

test('get_sales_forecast_details: the automatic run applies without a plan, or when the plan is over', async () => {
  const auto = [['2027-01', 10], ['2027-02', 20]];
  const [none] = details.buildItemCurrencyRows(autoItem, [], { scenarios: ['rwlt_monthly_plan'], currentPeriod: '2027-01' }, 2);
  assert.deepEqual(units(details.toDetailRow(none, seriesOptions)), auto);
  assert.equal(none.fields.forecast_uuids, null);
  const [over] = details.buildItemCurrencyRows(autoItem, await rowsOf([], [1]), { scenarios: [], currentPeriod: '2030-01' }, 2);
  assert.equal(over.fields.sales_forecast_scenario_name, 'rwlt_monthly_plan');
});

test('get_sales_forecast_details: a pinned draft shows all its months; calc_period selects by last change', async () => {
  const [draft] = details.buildItemCurrencyRows(autoItem, await rowsOf(['de-draft'], [1]), { scenarios: ['de-draft'], calcPeriod: '2025-01', currentPeriod: '2027-01' }, 3);
  assert.equal(draft.fields.forecast_status, 'draft');
  assert.deepEqual(units(details.toDetailRow(draft, seriesOptions)), [['2026-11', 0], ['2026-12', 0], ['2027-01', 999]]);
  const [other] = details.buildItemCurrencyRows(autoItem, await rowsOf([], [1]), { scenarios: [], calcPeriod: '2026-10', currentPeriod: '2027-01' }, 2);
  assert.equal(other.fields.sales_forecast_scenario_name, 'rwlt_monthly_plan');
});

test('get_sales_forecast_details: months without approved units use the automatic forecast of the marketplace', async () => {
  const rows = await rowsOf([], [1]); // DE has units in 2027-01 and 2027-02 (100, 200), FR too (10, 20); 0 from 2027-03 on
  const auto = (country: string, period: string, sold: number) => ({ currency: 'EUR', country_code: country, period, units_sold: sold, sales_amount: sold * 5 });
  const series = (planRows: typeof rows, automatic: unknown[], currentPeriod = '2027-01', scenarios: string[] = []) => {
    const [row] = details.buildItemCurrencyRows({ ...autoItem, auto_plan_json: JSON.stringify(automatic) }, planRows, { scenarios, currentPeriod }, 3);
    return JSON.parse(String(details.toDetailRow(row, { ...seriesOptions, horizonMonths: 3 }).forecast_series_json))
      .map((point: any) => [point.period, point.units_sold, point.source]);
  };
  const de = rows.filter((row) => row.country_code === 'DE');
  const months = ['2027-01', '2027-02', '2027-03'];

  // The EU pool forecast is replaced where any country has units, and used where none has.
  assert.deepEqual(series(rows, months.map((period) => auto('EU', period, 7))),
    [['2027-01', 110, 'forecast'], ['2027-02', 220, 'forecast'], ['2027-03', 7, 'automatic']]);
  // Approved units of a country outside the pool (many items are in both US and EU) leave it alone.
  const us = rows.filter((row) => row.country_code === 'DE').map((row) => ({ ...row, country_code: 'US' }));
  assert.deepEqual(series(us, [auto('EU', '2027-01', 7), auto('US', '2027-01', 5)])[0], ['2027-01', 107, 'mixed']);
  // Another country's automatic forecast stays next to the approved one.
  assert.deepEqual(series(de, months.flatMap((period) => [auto('DE', period, 7), auto('FR', period, 3)])),
    [['2027-01', 103, 'mixed'], ['2027-02', 203, 'mixed'], ['2027-03', 10, 'automatic']]);
  // No automatic value either: 0.
  assert.deepEqual(series(de, []), [['2027-01', 100, 'forecast'], ['2027-02', 200, 'forecast'], ['2027-03', 0, 'forecast']]);
  // Months before the forecast starts are automatic, past ones are left out.
  const fr = rows.filter((row) => row.country_code === 'FR');
  assert.deepEqual(series(fr, [auto('FR', '2026-11', 1), auto('FR', '2026-12', 2), auto('FR', '2027-01', 3)], '2026-12'),
    [['2026-12', 2, 'automatic'], ['2027-01', 10, 'forecast'], ['2027-02', 20, 'forecast']]);
  // Nothing planned from now on: the automatic run as a whole.
  assert.deepEqual(series(de, [auto('DE', '2027-03', 7)], '2027-03'), [['2027-03', 7, undefined]]);
  // A sales channel without units doesn't bring the automatic forecast back.
  const shopify = de.map((row) => ({ ...row, sales_channel: 'Shopify', units_sold: 0, sales_amount: 0 }));
  assert.deepEqual(series([...de, ...shopify], [auto('DE', '2027-01', 7)])[0], ['2027-01', 100, 'forecast']);
  // A pinned forecast is shown as stored.
  assert.deepEqual(series(await rowsOf(['de-draft'], [1]), [auto('DE', '2026-11', 7)], '2027-01', ['de-draft']),
    [['2026-11', 0, undefined], ['2026-12', 0, undefined], ['2027-01', 999, undefined]]);
});

test('units without a price: sales are unknown, not 0, and do not distort the unit price of a group', async () => {
  const rows = await rowsOf(['de-approved']);
  assert.match(read.missingPriceWarning(rows) ?? '', /^1 forecast item/);
  assert.equal(read.missingPriceWarning(rows.filter((row) => row.inventory_id === 1)), null);
  const selection = { scenarios: [], currentPeriod: '2027-01' };
  const itemRows = [1, 2].flatMap((id) =>
    details.buildItemCurrencyRows({ ...autoItem, inventory_id: id, actuals_json: null }, rows.filter((row) => row.inventory_id === id), selection, 1));
  assert.deepEqual(JSON.parse(String(details.toDetailRow(itemRows[1], seriesOptions).forecast_series_json))[0],
    { period: '2027-01', units_sold: 1, sales_amount: null, unit_price: null, seasonality_index: 1, source: 'forecast' });
  const [group] = details.buildGroupedRows(itemRows, ['company'], { limit: 10, horizonMonths: 1, includePlanSeries: true, includeActuals: false });
  assert.deepEqual([group.units_sold, group.sales_amount, group.unit_price], [101, 1000, 10]);
});

test('list_sales_forecasts: approved forecasts by default, other statuses on request', async () => {
  const { plans, headers } = await read.loadForecastPlans('t', 7, { selectors: [] });
  const filters = { selectors: [] as string[], statuses: [] as string[], countryCodes: [], salesChannels: [] };
  const runs = list.listForecastRuns(headers, plans, reference, 7, filters);
  assert.deepEqual(runs.map((run) => run.forecast_uuid), ['de-approved', 'fr-approved']);
  assert.deepEqual({ ...runs[0] }, {
    company_id: 7, calc_period: '2026-12', updated_at: '2026-12-15 09:30:00.000', dataset: 'manual', scenario_uuid: 'rwlt_monthly_plan',
    scenario_id: 42, scenario_name: 'Recency-Weighted Growth', item_count: 2, period_count: 24, period_start: '2026-11', period_end: '2028-10',
    total_rows: 48, total_units: 315, total_sales_amount: 3110, items_without_price: 1, marketplace_ids: ['A1PA6795UKMFR9'],
    currencies: ['EUR'], sales_channels: ['Amazon'], country_codes: ['DE'], sku_count: 2, forecast_uuid: 'de-approved',
    forecast_status: 'approved', forecast_source: 'manual', parent_forecast_uuid: undefined,
  });

  const drafts = list.listForecastRuns(headers, plans, reference, 7, { ...filters, statuses: ['draft'] });
  assert.deepEqual(drafts.map((run) => [run.forecast_uuid, run.item_count, run.total_units]), [['de-draft', 1, undefined], ['us-draft', 1, undefined]]);
  assert.deepEqual(list.listForecastRuns(headers, plans, reference, 7, { ...filters, selectors: ['rwlt_monthly_plan'] }), []);

  const autoRun = { calc_period: '2026-12', updated_at: '2026-12-05 08:11:16.294', dataset: 'rwlt_monthly_plan', marketplace_ids: [], currencies: [], sales_channels: [], country_codes: [] };
  assert.deepEqual(list.mergeForecastRuns([autoRun], runs, 2).map((run) => run.forecast_uuid), ['fr-approved', 'de-approved']);
});

test('compare_sales_forecast_scenarios: one series per forecast, merged with the automatic rows', async () => {
  const items = [{ company_id: 7, inventory_id: 1, sku: 'SKU-1', marketplace_key: 'EU', brand: 'FSE' }];
  const selection = {
    scenarioSelectors: ['manual', 'de-draft'], compareMode: 'scenarios', runSelectorType: 'latest_n', updatedAtFrom: null, updatedAtTo: null,
    periodStart: '2027-01', periodEnd: '2027-01',
  };
  const all = await rowsOf(selection.scenarioSelectors, [1]);
  const selected = compare.selectPlanCompareRows(all, selection);
  const planRows = compare.planCompareDetailRows(selected, items);
  assert.deepEqual(planRows.map((row) => [row.scenario_name, row.period, row.units_sold, row.sales_amount, row.run_updated_at]), [
    ['manual:de-approved', '2027-01', 100, 1000, '2026-12-15 09:30:00.000'],
    ['manual:fr-approved', '2027-01', 10, 200, '2026-12-16 08:00:00.000'],
    ['manual:de-draft', '2027-01', 999, 9990, '2026-12-15 09:30:00.000'],
  ]);
  const autoRow = { company_id: 7, inventory_id: 1, series_type: 'forecast', scenario_name: 'rwlt_monthly_plan', period: '2027-01', units_sold: 1 };
  assert.deepEqual(compare.mergeCompareRows([autoRow], planRows, 10).map((row) => row.scenario_name),
    ['manual:de-approved', 'manual:de-draft', 'manual:fr-approved', 'rwlt_monthly_plan']);

  const [grouped] = compare.groupPlanCompareRows(selected, items, ['company_id', 'brand']);
  assert.deepEqual({ ...grouped }, {
    company_id: 7, brand: 'FSE', series_type: 'forecast', scenario_name: 'manual:de-approved', run_updated_at: '2026-12-15 09:30:00.000',
    period: '2027-01', currency: 'EUR', units_sold: 100, sales_amount: 1000, unit_price: 10, inventory_count: 1, sku_count: 1,
  });

  const ranged = compare.selectPlanCompareRows(all, { ...selection, runSelectorType: 'date_range', updatedAtFrom: '2026-12-16 00:00:00.000' });
  assert.deepEqual(ranged.map((row) => row.forecast_uuid), ['fr-approved']);
  assert.deepEqual(compare.selectPlanCompareRows(all, { ...selection, scenarioSelectors: [], compareMode: 'runs' }), []);
});

test('the three tools apply approved forecasts end to end', async () => {
  const tools = new Map<string, any>();
  const registry = { register: (tool: any) => tools.set(tool.name, tool) } as any;
  list.registerForecastingListSalesForecastsTool(registry);
  details.registerForecastingGetSalesForecastDetailsTool(registry);
  compare.registerForecastingCompareSalesForecastScenariosTool(registry);
  const run = (name: string, args: unknown) => tools.get(name).execute(args, { userToken: 't' });
  const filters = { company_id: 7 };

  const listed = await run('forecasting_list_sales_forecasts', { query: { filters } });
  assert.deepEqual(listed.items.map((r: any) => r.forecast_uuid ?? r.dataset), ['fr-approved', 'de-approved', 'rwlt_monthly_plan']);
  assert.match(listed.meta.warnings.join(), /us-draft/);
  const drafts = await run('forecasting_list_sales_forecasts', { query: { filters: { ...filters, status: ['draft'] } } });
  assert.deepEqual(drafts.items.map((r: any) => r.forecast_uuid), ['de-draft', 'us-draft']);

  const detail = await run('forecasting_get_sales_forecast_details', { query: { filters } });
  assert.deepEqual(detail.items.map((r: any) => [r.inventory_id, r.sales_forecast_scenario_name, r.forecast_uuids]), [
    [1, 'manual', ['de-approved', 'fr-approved']],
    [3, 'rwlt_monthly_plan', null],
  ]);
  const pinned = await run('forecasting_get_sales_forecast_details', { query: { filters }, tool_specific: { scenario_uuid: 'us-draft', horizon_months: 1 } });
  assert.deepEqual(units(pinned.items[1]), [['2027-01', 7]]);

  const compared = await run('forecasting_compare_sales_forecast_scenarios', {
    query: { filters: { ...filters, inventory_ids: [1] } }, tool_specific: { compare: { period: { start: '2027-01', end: '2027-01' } } },
  });
  assert.deepEqual(compared.rows.map((r: any) => r.scenario_name), ['manual:de-approved', 'manual:fr-approved', 'rwlt_monthly_plan']);
  assert.deepEqual(compared.meta.forecasts.map((f: any) => [f.forecast_uuid, f.marketplace, f.status]), [['de-approved', 'DE', 'approved'], ['fr-approved', 'FR', 'approved']]);
});

test('the company UUID is found beyond the first page of /api/v1/companies', async () => {
  const { resolveCompanyUuid } = await import('../src/tools/athena_tools/tools/supply_chain/planning-rest');
  requests.length = 0;
  assert.equal(await resolveCompanyUuid({ company_id: 9 }, 't'), 'cu-9');
  assert.deepEqual(requests.filter((url) => url.pathname === '/api/v1/companies').map((url) => url.searchParams.get('page')), ['1', '2']);
  await assert.rejects(resolveCompanyUuid({ company_id: 999 }, 't'), /not found/);
});
