import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';

// NeonPanel stand-in that records requests to /products and /inventory-items.
const calls: Array<{ method: string; path: string; query: string; body: any }> = [];
let server: http.Server;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const [path, query = ''] = (req.url ?? '').split('?');
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: req.method ?? '', path, query, body });
      res.writeHead(req.method === 'DELETE' ? 204 : 200, { 'content-type': 'application/json' });
      res.end(req.method === 'DELETE' ? '' : JSON.stringify({ data: { id: 7, ...(body ?? {}) } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.NEONPANEL_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());
beforeEach(() => { calls.length = 0; });

const company = { companyUuid: 'c1' };

test('catalog_products: create, update, list and delete hit the right endpoints', async () => {
  const { runCatalogProducts, catalogProductsInputSchema } = await import('../src/tools/catalog');
  const run = (args: Record<string, unknown>) => runCatalogProducts(catalogProductsInputSchema.parse({ ...company, ...args }), 't');

  await run({ action: 'create', sku: 'SKU-1', name: 'Blue', weight: '1.5' });
  await run({ action: 'update', product_id: 7, depth: 8 });
  await run({ action: 'list', sku: 'SKU-1', per_page: 20 });
  assert.deepEqual(await run({ action: 'delete', product_id: 7, confirm: true }), { deleted: true, product_id: 7 });

  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    'POST /api/v1/companies/c1/products',
    'PUT /api/v1/companies/c1/products/7',
    'GET /api/v1/companies/c1/products',
    'DELETE /api/v1/companies/c1/products/7',
  ]);
  assert.deepEqual(calls[0].body, { sku: 'SKU-1', name: 'Blue', weight: 1.5 });
  assert.deepEqual(calls[1].body, { depth: 8 });
  assert.match(calls[2].query, /sku=SKU-1/);
  assert.match(calls[2].query, /per_page=20/);
});

test('catalog_products: validation per action', async () => {
  const { catalogProductsInputSchema } = await import('../src/tools/catalog');
  const fails = (args: Record<string, unknown>, re: RegExp) => {
    const r = catalogProductsInputSchema.safeParse({ ...company, ...args });
    assert.equal(r.success, false);
    assert.match(JSON.stringify(r.error!.issues), re);
  };
  fails({ action: 'create', name: 'x' }, /sku is required/);
  fails({ action: 'update', product_id: 7 }, /needs at least one/);
  fails({ action: 'update', name: 'x' }, /product_id is required/);
  fails({ action: 'delete', product_id: 7 }, /confirm: true/);
  fails({ action: 'list', company_id: undefined, companyUuid: undefined }, /company_id or companyUuid/);
});

test('catalog_inventory_items: create, update, merge, get and delete', async () => {
  const { runCatalogInventoryItems, catalogInventoryItemsInputSchema } = await import('../src/tools/catalog');
  const run = (args: Record<string, unknown>) =>
    runCatalogInventoryItems(catalogInventoryItemsInputSchema.parse({ ...company, ...args }), 't');

  await run({ action: 'create', product_id: 4, country_code: 'us', fnsku: 'X00A', restock_data: { lead_time_days: 30 } });
  await run({ action: 'update', inventory_id: 9, variation: 'Red' });
  await run({ action: 'update', inventory_id: 9, parent_id: 5, confirm: true });
  await run({ action: 'get', inventory_id: 9 });
  await run({ action: 'delete', inventory_id: 9, confirm: true });

  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    'POST /api/v1/companies/c1/inventory-items',
    'PUT /api/v1/companies/c1/inventory-items/9',
    'PUT /api/v1/companies/c1/inventory-items/9',
    'GET /api/v1/companies/c1/inventory-items/9',
    'DELETE /api/v1/companies/c1/inventory-items/9',
  ]);
  assert.deepEqual(calls[0].body, { product_id: 4, country_code: 'US', fnsku: 'X00A', restock_data: { lead_time_days: 30 } });
  assert.deepEqual(calls[1].body, { variation: 'Red' });
  assert.deepEqual(calls[2].body, { parent_id: 5 });
});

test('catalog_inventory_items: merge and delete need confirm; create needs keys', async () => {
  const { catalogInventoryItemsInputSchema } = await import('../src/tools/catalog');
  const fails = (args: Record<string, unknown>, re: RegExp) => {
    const r = catalogInventoryItemsInputSchema.safeParse({ ...company, ...args });
    assert.equal(r.success, false);
    assert.match(JSON.stringify(r.error!.issues), re);
  };
  fails({ action: 'update', inventory_id: 9, parent_id: 5 }, /cannot be undone/);
  fails({ action: 'update', inventory_id: 9, parent_id: 9, confirm: true }, /own parent/);
  fails({ action: 'delete', inventory_id: 9 }, /confirm: true/);
  fails({ action: 'create', product_id: 4 }, /country_code is required/);
  fails({ action: 'create', product_id: 4, country_code: 'US', fnsku: 'X', parent_id: 5 }, /only accepted on update/);
  fails({ action: 'get' }, /inventory_id is required/);
  // clearing the link (null) needs no confirm
  assert.equal(catalogInventoryItemsInputSchema.safeParse({ ...company, action: 'update', inventory_id: 9, parent_id: null }).success, true);
});

test('catalog tools are registered as write tools with flat schemas', async () => {
  const { ToolRegistry } = await import('../src/tools/types');
  const { registerCatalogTools } = await import('../src/tools/catalog');
  const registry = new ToolRegistry();
  registerCatalogTools(registry);
  const list = registry.list();
  assert.deepEqual(list.map((t) => t.name), ['catalog_products', 'catalog_inventory_items']);
  for (const tool of list) {
    assert.equal(tool.isConsequential, true);
    assert.equal(tool.annotations?.readOnlyHint, false);
    assert.doesNotMatch(JSON.stringify(tool.inputSchema), /\$ref/);
    assert.ok((tool.inputSchema.properties as Record<string, unknown>).action);
  }
});
