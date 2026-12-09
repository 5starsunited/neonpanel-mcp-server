import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

// In-memory NeonPanel stand-in for /invoices (Invoices V2) so the multi-step
// create/update orchestration can be checked request by request.
type Row = { id: number; service_id: number; inventory_id?: number | null; quantity: number; amount: number };
type Invoice = { id: number; ref_number: string; stage: string; info_closed_at: string | null; services_closed_at: string | null; rows: Row[] };

const calls: Array<{ method: string; path: string; body: any }> = [];
const invoices = new Map<number, Invoice>();
let nextRowId = 100;
let failRowPostAfter = Infinity;
let server: http.Server;

function resource(invoice: Invoice) {
  return {
    id: invoice.id,
    ref_number: invoice.ref_number,
    stage: invoice.stage,
    info_closed_at: invoice.info_closed_at,
    services_closed_at: invoice.services_closed_at,
    items: invoice.rows.length ? [{ id: 1, service_id: 55, rows: invoice.rows }] : [],
  };
}

function send(res: http.ServerResponse, status: number, payload?: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(payload === undefined ? '' : JSON.stringify(payload));
}

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const path = (req.url ?? '').split('?')[0];
      calls.push({ method: req.method ?? '', path, body });
      const m = path.match(/^\/api\/v1\/companies\/c1\/invoices(?:\/(\d+))?(?:\/rows(?:\/(\d+))?)?$/);
      if (!m) return send(res, 404, { message: 'not found' });
      const invoiceId = m[1] ? Number(m[1]) : undefined;
      const isRows = path.includes('/rows');
      const rowId = m[2] ? Number(m[2]) : undefined;

      if (!invoiceId && req.method === 'POST') {
        const invoice: Invoice = {
          id: 9410,
          ref_number: body.ref_number,
          stage: body.stage ?? 'drafts',
          info_closed_at: body.info_closed_at ? 'now' : null,
          services_closed_at: body.services_closed_at ? 'now' : null,
          rows: [],
        };
        invoices.set(invoice.id, invoice);
        return send(res, 200, { data: resource(invoice) });
      }
      const invoice = invoices.get(invoiceId!);
      if (!invoice) return send(res, 404, { message: 'Invoice not found.', errors: [] });

      if (!isRows && req.method === 'GET') return send(res, 200, { data: resource(invoice) });
      if (!isRows && req.method === 'PUT') {
        if (body.services_closed_at === false || body.services_closed_at === null) invoice.services_closed_at = null;
        if (body.info_closed_at === false) invoice.info_closed_at = null;
        if (body.stage) invoice.stage = body.stage;
        if (body.info_closed_at === true) invoice.info_closed_at = 'now';
        if (body.services_closed_at === true) invoice.services_closed_at = 'now';
        return send(res, 200, { data: resource(invoice) });
      }
      if (isRows && invoice.services_closed_at) {
        return send(res, 422, { message: 'closed', errors: { services_closed_at: ['The tab is closed, reopen it to edit this field'] } });
      }
      if (isRows && req.method === 'POST') {
        if (failRowPostAfter <= 0) {
          return send(res, 422, { message: 'invalid', errors: { service_id: ['The selected service id is invalid.'] } });
        }
        failRowPostAfter -= 1;
        invoice.rows.push({ id: nextRowId++, ...body });
        return send(res, 200, { data: resource(invoice) });
      }
      if (isRows && req.method === 'PUT') {
        const row = invoice.rows.find((r) => r.id === rowId);
        Object.assign(row!, body);
        return send(res, 200, { data: resource(invoice) });
      }
      if (isRows && req.method === 'DELETE') {
        invoice.rows = invoice.rows.filter((r) => r.id !== rowId);
        return send(res, 204);
      }
      return send(res, 405, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.NEONPANEL_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

function reset() {
  calls.length = 0;
  invoices.clear();
  nextRowId = 100;
  failRowPostAfter = Infinity;
}

test('create_invoice posts header, adds rows, then closes the services tab', async () => {
  reset();
  const { createInvoiceV2 } = await import('../src/tools/project_management/invoices');
  const { createInvoiceInputSchema } = await import('../src/tools/project_management/schemas');

  const result = await createInvoiceV2(createInvoiceInputSchema.parse({
    companyUuid: 'c1',
    ref_number: 'INV-1',
    market: 'US',
    warehouse_id: 3,
    info_closed_at: true,
    services_closed_at: true,
    rows: [
      { service_id: 55, inventory_id: 101, quantity: 3, amount: 150.5 },
      { service_id: 56, quantity: 1, amount: 10 },
    ],
  }), 't');

  assert.deepEqual(calls.map((c) => `${c.method} ${c.path.replace('/api/v1/companies/c1', '')}`), [
    'POST /invoices',
    'POST /invoices/9410/rows',
    'POST /invoices/9410/rows',
    'PUT /invoices/9410',
  ]);
  // services tab must not be closed in the POST, or the row requests would be rejected
  assert.equal(calls[0].body.services_closed_at, undefined);
  assert.equal(calls[0].body.info_closed_at, true);
  assert.equal(calls[0].body.rows, undefined);
  assert.equal(calls[0].body.company_id, undefined);
  assert.deepEqual(calls[3].body, { services_closed_at: true });
  assert.deepEqual(result.new_row_ids, [100, 101]);
  assert.equal(result.invoice.services_closed_at, 'now');
});

test('create_invoice reports completed steps when a row fails', async () => {
  reset();
  failRowPostAfter = 1;
  const { createInvoiceV2 } = await import('../src/tools/project_management/invoices');
  const { createInvoiceInputSchema } = await import('../src/tools/project_management/schemas');

  await assert.rejects(
    createInvoiceV2(createInvoiceInputSchema.parse({
      companyUuid: 'c1',
      ref_number: 'INV-2',
      rows: [
        { service_id: 55, quantity: 1, amount: 1 },
        { service_id: 999, quantity: 1, amount: 1 },
      ],
    }), 't'),
    (err: Error) => {
      assert.match(err.message, /Invoice 9410 was partially changed/);
      assert.match(err.message, /created invoice 9410; added row 1\/2/);
      assert.match(err.message, /service_id: The selected service id is invalid/);
      return true;
    },
  );
});

test('update_invoice reopens a closed services tab for row changes and closes it again', async () => {
  reset();
  invoices.set(9410, {
    id: 9410,
    ref_number: 'INV-1',
    stage: 'drafts',
    info_closed_at: 'now',
    services_closed_at: 'now',
    rows: [
      { id: 50, service_id: 55, inventory_id: 101, quantity: 3, amount: 150 },
      { id: 51, service_id: 55, inventory_id: 102, quantity: 1, amount: 20 },
    ],
  });
  const { updateInvoiceV2 } = await import('../src/tools/project_management/invoices');
  const { updateInvoiceInputSchema } = await import('../src/tools/project_management/schemas');

  const result = await updateInvoiceV2(updateInvoiceInputSchema.parse({
    companyUuid: 'c1',
    invoice_id: 9410,
    stage: 'to_send',
    rows: {
      update: [{ row_id: 50, quantity: 4 }],
      delete: [51],
      add: [{ service_id: 55, inventory_id: 103, quantity: 2, amount: 40 }],
    },
  }), 't');

  assert.deepEqual(calls.map((c) => `${c.method} ${c.path.replace('/api/v1/companies/c1/invoices/9410', '')}`), [
    'GET ',
    'PUT ',
    'DELETE /rows/51',
    'PUT /rows/50',
    'POST /rows',
    'PUT ',
  ]);
  assert.deepEqual(calls[1].body, { services_closed_at: false });
  assert.deepEqual(calls[3].body, { quantity: 4 });
  assert.deepEqual(calls[5].body, { stage: 'to_send', services_closed_at: true });
  assert.deepEqual(result.new_row_ids, [100]);
  assert.equal(result.invoice.stage, 'to_send');
  assert.equal(result.invoice.services_closed_at, 'now');
});

test('update_invoice without rows is a single PUT', async () => {
  reset();
  invoices.set(9410, { id: 9410, ref_number: 'INV-1', stage: 'drafts', info_closed_at: null, services_closed_at: null, rows: [] });
  const { updateInvoiceV2 } = await import('../src/tools/project_management/invoices');
  const { updateInvoiceInputSchema } = await import('../src/tools/project_management/schemas');

  await updateInvoiceV2(updateInvoiceInputSchema.parse({ companyUuid: 'c1', invoice_id: 9410, stage: 'paid' }), 't');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PUT');
  assert.deepEqual(calls[0].body, { stage: 'paid' });
});
