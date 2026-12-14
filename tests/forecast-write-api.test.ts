import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

type Call = { method: string; path: string; body: any };

/** Fake NeonPanel API: companies, scenarios and PUT /forecasts with a scripted response. */
const calls: Call[] = [];
let putResponse: { status: number; payload: unknown } = { status: 200, payload: {} };
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    const url = new URL(req.url ?? '', 'http://x');
    calls.push({ method: req.method ?? '', path: url.pathname, body: raw ? JSON.parse(raw) : undefined });
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === '/api/v1/companies') return send(200, { data: [{ id: 7, uuid: 'cu-7' }] });
    if (url.pathname === '/api/v1/companies/cu-7/scenarios') {
      return send(200, { data: [{ id: 1, name: 'Base' }, { id: 3, name: 'Promo Q1' }] });
    }
    if (url.pathname === '/api/v1/companies/cu-7/forecasts' && req.method === 'PUT') {
      return send(putResponse.status, putResponse.payload);
    }
    return send(404, {});
  });
});

let tool: { execute: (args: unknown, context: any) => Promise<any> };
const context = { userToken: 't', accessToken: 't', scopes: [], payload: {} };

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.NEONPANEL_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { registerForecastingWriteSalesForecastTool } = await import(
    '../src/tools/athena_tools/tools/forecasting/write_sales_forecast/register'
  );
  registerForecastingWriteSalesForecastTool({ register: (definition: any) => { tool = definition; } } as any);
});

after(() => server.close());

const row = {
  scenario: 'promo q1', marketplace: 'de', sku: ' NP-BLSC-1P ', forecast_period: '2027-03',
  units_sold: 120, sales_amount: 2400, currency: 'eur',
};

test('writes go to PUT /forecasts with origin mcp, the author and resolved scenario ids', async () => {
  calls.length = 0;
  putResponse = {
    status: 200,
    payload: { dry_run: false, items: [{ index: 0, status: 'created', uuid: 'u1' }, { index: 1, status: 'unchanged', uuid: 'u2' }] },
  };
  const result = await tool.execute({
    company_id: 7,
    author: { name: 'forecast-agent' },
    reason: 'Promo in March',
    dry_run: false,
    writes: [row, { scenario_id: 1, marketplace: 'US', inventory_id: 42, forecast_period: '2027-04', units_sold: 0, sales_amount: 0, sales_channel: 'Amazon' }],
  }, context);

  const put = calls.find((call) => call.method === 'PUT')!;
  assert.deepEqual(put.body, {
    reason: 'Promo in March',
    origin: 'mcp',
    author_type: 'ai',
    author_name: 'forecast-agent',
    dry_run: false,
    items: [
      { scenario_id: 3, marketplace: 'DE', period: '2027-03', units_sold: 120, sales_amount: 2400, sku: 'NP-BLSC-1P', currency: 'EUR' },
      { scenario_id: 1, marketplace: 'US', period: '2027-04', units_sold: 0, sales_amount: 0, inventory_id: 42, sales_channel: 'Amazon' },
    ],
  });
  assert.equal(result.written, 1);
  assert.equal(result.accepted, 2);
  assert.deepEqual(result.items.map((item: any) => [item.status, item.uuid, item.scenario_id]), [['created', 'u1', 3], ['unchanged', 'u2', 1]]);
});

test('a 422 rejects the batch and maps items.{index}.{field} errors to rows', async () => {
  putResponse = {
    status: 422,
    payload: { message: 'The given data was invalid.', errors: { 'items.1.sku': ['Item not found.'], 'items.1.currency': ['Must be EUR.'] } },
  };
  const result = await tool.execute({
    company_id: 7, author: { type: 'user' }, reason: 'Promo in March', dry_run: false,
    writes: [{ ...row, scenario_id: 3 }, { ...row, scenario_id: 3, sku: 'MISSING' }],
  }, context);

  assert.equal(result.written, 0);
  assert.equal(result.accepted, 0);
  assert.equal(result.items[0].message, undefined);
  assert.equal(result.items[1].message, 'sku: Item not found. currency: Must be EUR.');
  assert.ok(result.items.every((item: any) => item.status === 'error'));
  assert.equal(calls.at(-1)!.body.author_type, 'user');
  assert.equal('author_name' in calls.at(-1)!.body, false);
});

test('unknown scenario names and AI writes without author.name are rejected before writing', async () => {
  calls.length = 0;
  const unknown = await tool.execute({
    company_id: 7, author: { name: 'agent' }, reason: 'Promo in March', writes: [{ ...row, scenario: 'Nope' }],
  }, context);
  assert.equal(unknown.written, 0);
  assert.match(unknown.meta.warnings[0], /Unknown scenario name\(s\): Nope\. Available scenarios: 1: Base; 3: Promo Q1/);
  assert.equal(calls.some((call) => call.method === 'PUT'), false);

  await assert.rejects(tool.execute({ company_id: 7, reason: 'Promo in March', writes: [row] }, context), /author\.name is required/);
  await assert.rejects(
    tool.execute({ company_id: 7, author: { name: 'a' }, reason: 'Promo in March', writes: [{ ...row, marketplace: 'EU' }] }, context),
    /EU is not a marketplace/,
  );
});
