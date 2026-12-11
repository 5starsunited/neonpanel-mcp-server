import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

type Item = { uuid: string; sku: string; period: string; value: string };
type Forecast = { uuid: string; name: string; version: string; parameter: string; body: Record<string, unknown>; items: Item[] };

/** Minimal in-memory NeonPanel Forecast API with the real API's rules. */
function fakeApi() {
  const forecasts: Forecast[] = [];
  const calls: string[] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url ?? '', 'http://x');
      const body = raw ? JSON.parse(raw) : {};
      calls.push(`${req.method} ${url.pathname}`);
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const page = <T>(rows: T[]) => {
        const p = Number(url.searchParams.get('page') ?? 1);
        const per = Number(url.searchParams.get('per_page') ?? 30);
        send(200, { current_page: p, last_page: Math.max(1, Math.ceil(rows.length / per)), data: rows.slice((p - 1) * per, p * per) });
      };
      const m = url.pathname.match(/^\/api\/v1\/companies\/cu\/forecasts(?:\/([^/]+)(?:\/items(?:\/([^/]+))?)?)?$/);
      if (!m) return send(404, {});
      const [, fUuid, iUuid] = m;
      const isItems = url.pathname.includes('/items');
      if (!fUuid && req.method === 'GET') return page(forecasts.map(({ items, body: _b, ...f }) => f));
      if (!fUuid && req.method === 'POST') {
        if (forecasts.some((f) => f.name === body.name && f.version === body.version && f.parameter === body.parameter)) {
          return send(409, { message: 'exists' });
        }
        const f = { uuid: `f${++n}`, name: body.name, version: body.version, parameter: body.parameter, body, items: [] };
        forecasts.push(f);
        return send(200, { uuid: f.uuid });
      }
      const f = forecasts.find((x) => x.uuid === fUuid);
      if (!f || !isItems) return send(404, {});
      if (!iUuid && req.method === 'GET') return page(f.items.map((i) => ({ ...i, period: `${i.period}T00:00:00.000000Z` })));
      if (!iUuid && req.method === 'POST') {
        const items = body.items as Array<{ sku: string; period: string; value: string }>;
        if (items.length > 12) return send(422, { errors: { items: ['max 12'] } });
        if (items.some((i) => f.items.some((e) => e.sku === i.sku && e.period === i.period))) {
          return send(422, { errors: { items: ['Forecast items exists'] } });
        }
        for (const i of items) f.items.push({ uuid: `i${++n}`, ...i });
        return send(200, { success: true });
      }
      const item = f.items.find((i) => i.uuid === iUuid);
      if (item && req.method === 'PUT') { item.value = body.value; return send(200, { success: true }); }
      return send(404, {});
    });
  });
  return { server, forecasts, calls };
}

test('forecast rows upsert through the Forecast API: create once, then update, never duplicate', async () => {
  const api = fakeApi();
  await new Promise<void>((resolve) => api.server.listen(0, '127.0.0.1', resolve));
  process.env.NEONPANEL_API_BASE = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  try {
    const { upsertForecastRows, forecastVersion } = await import(
      '../src/tools/athena_tools/tools/forecasting/write_sales_forecast/forecast-api'
    );
    const rows = Array.from({ length: 14 }, (_, i) => ({
      scenario: 'q1-promo', marketplaceCode: 'us', salesChannel: 'Amazon', sku: `SKU-${i}`,
      period: '2027-01', units: 10, salesAmount: 250, currency: 'usd',
    }));

    const first = await upsertForecastRows('t', 'cu', rows);
    assert.deepEqual(first, { forecastsCreated: 2, itemsCreated: 28, itemsUpdated: 0, itemsUnchanged: 0 });
    assert.equal(forecastVersion('us', 'Amazon'), 'mcp-US');
    const units = api.forecasts.find((f) => f.parameter === 'units_sold')!;
    const price = api.forecasts.find((f) => f.parameter === 'sales_price')!;
    assert.deepEqual(
      { name: units.name, version: units.version, periodicity: units.body.periodicity, type: units.body.type, marketplace: units.body.marketplace },
      { name: 'q1-promo', version: 'mcp-US', periodicity: 'month', type: 'target', marketplace: 'US' },
    );
    assert.equal(price.body.unit, 'USD');
    assert.equal(units.items[0].period, '2027-01-01');
    assert.equal(price.items[0].value, '25');

    // Same call again: nothing new; one changed value: one PUT per parameter.
    const again = await upsertForecastRows('t', 'cu', rows);
    assert.deepEqual(again, { forecastsCreated: 0, itemsCreated: 0, itemsUpdated: 0, itemsUnchanged: 28 });
    const changed = await upsertForecastRows('t', 'cu', [{ ...rows[3], units: 20 }]);
    assert.deepEqual(changed, { forecastsCreated: 0, itemsCreated: 0, itemsUpdated: 2, itemsUnchanged: 0 });
    assert.equal(units.items.find((i) => i.sku === 'SKU-3')!.value, '20');
    assert.equal(price.items.find((i) => i.sku === 'SKU-3')!.value, '12.5');
    assert.equal(units.items.length, 14);
  } finally {
    api.server.close();
  }
});

test('forecast versions keep marketplaces and non-Amazon channels apart', async () => {
  const { forecastVersion, itemValues } = await import(
    '../src/tools/athena_tools/tools/forecasting/write_sales_forecast/forecast-api'
  );
  assert.equal(forecastVersion('uk', ''), 'mcp-UK');
  assert.equal(forecastVersion('DE', 'Non-Amazon EU'), 'mcp-DE-non_amazon_eu');
  assert.deepEqual(
    itemValues({ scenario: 's', marketplaceCode: 'US', salesChannel: 'Amazon', sku: 'a', period: '2027-01', units: 0, salesAmount: 0, currency: 'USD' }),
    { units_sold: '0', sales_price: '0' },
  );
});
