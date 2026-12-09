import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/tools/types';
import { registerProjectManagementTools } from '../src/tools/project_management';
import {
  createBillInputSchema,
  createInvoiceInputSchema,
  createShipmentInputSchema,
  listAssemblyOrdersInputSchema,
  listInventoryOrdersInputSchema,
  recordPaymentInputSchema,
  updateAdjustmentInputSchema,
  updateBillInputSchema,
  updatePaymentRequestInputSchema,
  updateShipmentInputSchema,
  updateInvoiceInputSchema,
  documentStagesInputSchema,
  createInventoryOrderInputSchema,
  createAssemblyOrderInputSchema,
} from '../src/tools/project_management/schemas';
import { shapeInvoiceRows } from '../src/tools/project_management/invoices';

test('project management registers separated project and payment write tools', () => {
  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);

  const tools = registry.list();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  assert.ok(byName.has('project_management_list_inventory_orders'));
  assert.ok(byName.has('project_management_create_inventory_order'));
  assert.ok(byName.has('project_management_create_bill'));
  assert.ok(byName.has('project_management_create_invoice'));
  assert.ok(byName.has('project_management_create_adjustment'));
  assert.ok(byName.has('project_management_create_shipment'));
  assert.ok(byName.has('project_management_update_bill'));
  assert.ok(byName.has('project_management_get_shipment'));
  assert.ok(byName.has('project_management_update_shipment'));
  assert.ok(byName.has('project_management_list_assembly_orders'));
  assert.equal(byName.has('project_management_create_project'), false);
  assert.equal(byName.has('project_management_list_projects'), false);
  assert.ok(byName.has('project_management_update_payment_request'));
  assert.ok(byName.has('project_management_record_payment'));
  assert.ok(byName.has('project_management_list_invoices'));
  assert.ok(byName.has('project_management_list_shipments'));
  assert.match(byName.get('project_management_list_assembly_orders')?.description ?? '', /List NeonPanel assembly orders/);
  assert.equal(byName.get('project_management_create_bill')?.isConsequential, true);
  assert.equal(byName.get('project_management_create_shipment')?.isConsequential, true);
  assert.equal(byName.get('project_management_update_shipment')?.isConsequential, true);
  assert.equal(byName.get('project_management_update_payment_request')?.isConsequential, true);
  assert.equal(byName.get('project_management_record_payment')?.isConsequential, true);
  assert.equal(byName.get('project_management_list_invoices')?.isConsequential, false);
  assert.equal(byName.get('project_management_list_shipments')?.isConsequential, false);
});

test('project management accepts shipment project payloads', () => {
  const created = createShipmentInputSchema.parse({
    company_id: 230,
    ref_number: 'REF-SHP-001',
    date_shipment_sent: '2026-05-03',
    date_shipment_arrived: '2026-05-10',
    origin_market: 'US',
    destination_market: 'CA',
    origin_warehouse_id: 2,
    destination_warehouse_id: 5,
    shipment_method: 'SPD',
    items: [{ origin_inventory_id: 101, quantity_shipped: 50, quantity_received: 48 }],
  });

  assert.equal(created.shipment_method, 'SPD');
  assert.equal(created.items?.[0]?.quantity_received, 48);

  const updated = updateShipmentInputSchema.parse({
    company_id: 230,
    shipment_id: 11,
    tracking_number: '1Z999AA10123456784',
  });

  assert.equal(updated.shipment_id, 11);
  assert.equal(updated.tracking_number, '1Z999AA10123456784');
});

test('project management exposes shipment item schema in tool spec', () => {
  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);

  const tool = registry.list().find((entry) => entry.name === 'project_management_create_shipment');
  assert.ok(tool);

  const itemsSchema = (tool.inputSchema.properties?.items as any);

  assert.deepEqual(itemsSchema.type, ['array', 'null']);
  assert.equal(itemsSchema.items.properties.origin_inventory_id.type, 'integer');
  assert.deepEqual(itemsSchema.items.required, ['origin_inventory_id', 'quantity_shipped', 'quantity_received']);
});

test('project management invoice list tool exposes V2 filters', () => {
  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);

  const tool = registry.list().find((entry) => entry.name === 'project_management_list_invoices');
  assert.ok(tool);

  assert.equal(tool.inputSchema.properties?.search?.type, 'string');
  assert.deepEqual((tool.inputSchema.properties?.source as any)?.enum, ['manual', 'amazon', 'shopify', 'tiktok']);
  assert.equal(tool.inputSchema.properties?.stage?.type, 'string');
  assert.equal(tool.inputSchema.properties?.active_only?.type, 'boolean');
  assert.equal((tool.inputSchema.properties?.per_page as any)?.maximum, 500);
  assert.match(tool.description, /WITHOUT rows/);
});

test('project management inventory order list exposes pagination controls', () => {
  const parsed = listInventoryOrdersInputSchema.parse({
    company_id: 230,
    page: '3',
    per_page: '50',
  });

  assert.equal(parsed.page, 3);
  assert.equal(parsed.per_page, 50);

  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);
  const tool = registry.list().find((entry) => entry.name === 'project_management_list_inventory_orders');
  assert.ok(tool);
  assert.equal(tool.inputSchema.properties?.page?.type, 'integer');
  assert.equal(tool.inputSchema.properties?.per_page?.type, 'integer');
  assert.match(tool.description, /current_page reaches last_page/);
});

test('project management accepts bill project payloads', () => {
  const parsed = createBillInputSchema.parse({
    company_id: 230,
    ref_number: 'REF-BILL-001',
    date: '2026-05-03',
    market: 'US',
    currency: 'USD',
    vendor_id: 7,
    payment_term_id: 2,
    documents: [{ type: 'InventoryOrder', id: 3690 }],
    details: [{ service_id: 55, quantity: 3, rate: 250 }],
  });

  assert.deepEqual(parsed.documents, [{ type: 'InventoryOrder', id: 3690 }]);
  assert.equal(parsed.details?.[0]?.service_id, 55);

  assert.throws(() => createBillInputSchema.parse({
    company_id: 230,
    ref_number: 'REF-BILL-002',
    documents: [{ type: 'Invoice', id: 1 }],
  }));
});

test('project management accepts invoice V2 and adjustment payloads', () => {
  const invoice = createInvoiceInputSchema.parse({
    company_id: 230,
    ref_number: 'REF-INV-001',
    market: 'US',
    start_date: '2026-05-01',
    end_date: '2026-05-03',
    warehouse_id: 3,
    customer_id: 7,
    fulfillment_id: 1,
    stage: 'drafts',
    info_closed_at: true,
    rows: [{ inventory_id: 101, service_id: 55, quantity: -1, amount: -25.125 }],
  });
  assert.equal(invoice.rows?.[0]?.quantity, -1);
  assert.equal(invoice.info_closed_at, true);

  // V1 fields are gone (the API answers 422 "This field cannot be edited")
  assert.equal((createInvoiceInputSchema.parse({ company_id: 230, ref_number: 'X', transaction_date: '2026-05-03' }) as any).transaction_date, undefined);
  assert.throws(() => createInvoiceInputSchema.parse({ company_id: 230, rows: [] }), /ref_number/);
  assert.throws(() => createInvoiceInputSchema.parse({ company_id: 230, ref_number: 'X', start_date: '2026-05-04', end_date: '2026-05-03' }));
  assert.throws(() => createInvoiceInputSchema.parse({
    company_id: 230,
    ref_number: 'X',
    rows: [{ service_id: 55, moves_goods: true, quantity: 1, amount: 1 }],
  }), /inventory_id/);

  const updatedInvoice = updateInvoiceInputSchema.parse({
    company_id: 230,
    invoice_id: 17,
    ref_number: 'REF-INV-001b',
    rows: { update: [{ row_id: 5, amount: 10 }], delete: [6] },
  });
  assert.equal(updatedInvoice.ref_number, 'REF-INV-001b');
  assert.deepEqual(updatedInvoice.rows?.delete, [6]);
  assert.throws(() => updateInvoiceInputSchema.parse({ company_id: 230, invoice_id: 17 }), /Nothing to update/);
  assert.throws(() => updateInvoiceInputSchema.parse({ company_id: 230, invoice_id: 17, rows: {} }));
  assert.throws(() => updateInvoiceInputSchema.parse({ company_id: 230, invoice_id: 17, rows: { update: [{ row_id: 5 }] } }));

  const adjustment = updateAdjustmentInputSchema.parse({
    company_id: 230,
    adjustment_id: 88,
    reason: 'Damaged',
    stage: 'done',
    items_closed_at: false,
    details: [{ inventory_id: 101, service_id: 55, quantity: -10, rate: 25 }],
  });

  assert.equal(adjustment.adjustment_id, 88);
  assert.equal(adjustment.items_closed_at, false);
  assert.equal(adjustment.details?.[0]?.rate, 25);
});

test('project management create tools require ref_number', () => {
  assert.throws(() => createInventoryOrderInputSchema.parse({ company_id: 230, market: 'US' }), /ref_number/);
  assert.throws(() => createAssemblyOrderInputSchema.parse({ company_id: 230, ref_number: '  ' }));
  assert.equal(createAssemblyOrderInputSchema.parse({ company_id: 230, ref_number: ' AO-1 ' }).ref_number, 'AO-1');

  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);
  for (const name of ['project_management_create_inventory_order', 'project_management_create_bill', 'project_management_create_shipment', 'project_management_create_adjustment', 'project_management_create_invoice', 'project_management_create_assembly_order']) {
    const tool = registry.list().find((entry) => entry.name === name);
    assert.ok(tool?.inputSchema.required?.includes('ref_number'), name);
  }
});

test('project management exposes stage and tab fields on document write tools', () => {
  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);
  const byName = new Map(registry.list().map((tool) => [tool.name, tool]));

  const expected: Record<string, string[]> = {
    project_management_update_inventory_order: ['info_closed_at', 'items_closed_at', 'manufacturing_closed_at'],
    project_management_update_bill: ['info_closed_at', 'services_closed_at'],
    project_management_update_shipment: ['info_closed_at', 'items_closed_at', 'received_closed_at'],
    project_management_update_adjustment: ['info_closed_at', 'items_closed_at'],
    project_management_update_assembly_order: ['info_closed_at', 'items_closed_at'],
    project_management_update_invoice: ['info_closed_at', 'services_closed_at'],
  };
  for (const [name, tabs] of Object.entries(expected)) {
    const props = byName.get(name)?.inputSchema.properties ?? {};
    assert.ok(props.stage, `${name} stage`);
    for (const tab of tabs) assert.ok(props[tab], `${name} ${tab}`);
  }
  assert.doesNotMatch(byName.get('project_management_create_shipment')?.description ?? '', /A project task is created/);
});

test('project management document stages tool validates per action', () => {
  assert.equal(documentStagesInputSchema.parse({ company_id: 230, action: 'list' }).action, 'list');
  assert.throws(() => documentStagesInputSchema.parse({ company_id: 230, action: 'create', type: 'bill' }), /name is required/);
  assert.throws(() => documentStagesInputSchema.parse({ company_id: 230, action: 'create', type: 'amazonInvoice', name: 'X' }), /read-only/);
  assert.throws(() => documentStagesInputSchema.parse({ company_id: 230, action: 'delete', type: 'bill' }), /slug is required/);
  assert.throws(() => documentStagesInputSchema.parse({ company_id: 230, action: 'update', type: 'bill', slug: 'paid' }), /at least one/);
  assert.equal(documentStagesInputSchema.parse({ company_id: 230, action: 'update', type: 'bill', slug: 'paid', color: null }).color, null);

  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);
  const names = registry.list().map((tool) => tool.name);
  assert.ok(names.includes('project_management_document_stages'));
  assert.ok(names.includes('project_management_list_customers'));
  assert.equal(names.some((name) => /invoice_row/.test(name)), false);
});

test('get_invoice row shaping keeps large imported invoices bounded', () => {
  const rows = Array.from({ length: 450 }, (_, i) => ({
    id: i + 1,
    date: `2026-11-${String((i % 30) + 1).padStart(2, '0')}`,
    inventory_id: i % 2 ? 101 : 102,
    sku: i % 2 ? 'SKU-1' : 'SKU-2',
    quantity: 1,
    amount: 1.1,
  }));
  const invoice = { id: 1, items: [{ id: 10, rows }] };

  const auto = shapeInvoiceRows(invoice) as any;
  assert.equal(auto.rows_info.mode, 'summary');
  assert.equal(auto.items[0].rows, undefined);
  assert.equal(auto.items[0].rows_count, 450);
  assert.equal(auto.items[0].rows_by_sku.length, 2);
  assert.equal(auto.items[0].rows_by_sku[0].amount, 247.5);
  assert.equal(auto.items[0].rows_by_sku[0].first_date, '2026-11-01');

  const full = shapeInvoiceRows(invoice, 'full', 100) as any;
  assert.equal(full.items[0].rows.length, 100);
  assert.equal(full.rows_info.truncated, true);

  const small = shapeInvoiceRows({ id: 2, items: [{ id: 11, rows: rows.slice(0, 5) }] }) as any;
  assert.equal(small.rows_info.mode, 'full');
  assert.equal(small.items[0].rows.length, 5);

  const none = shapeInvoiceRows(invoice, 'none') as any;
  assert.equal(none.items[0].rows, undefined);
  assert.equal(none.items[0].rows_by_sku, undefined);
});

test('project management exposes assembly orders as full CRUD tools', () => {
  const parsed = listAssemblyOrdersInputSchema.parse({
    company_id: 230,
  });

  assert.equal(parsed.company_id, 230);

  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);
  const byName = new Map(registry.list().map((tool) => [tool.name, tool]));
  assert.ok(byName.has('project_management_list_assembly_orders'));
  assert.ok(byName.has('project_management_get_assembly_order'));
  assert.ok(byName.has('project_management_create_assembly_order'));
  assert.ok(byName.has('project_management_update_assembly_order'));
  assert.equal(byName.get('project_management_list_assembly_orders')?.isConsequential, false);
  assert.equal(byName.get('project_management_get_assembly_order')?.isConsequential, false);
  assert.equal(byName.get('project_management_create_assembly_order')?.isConsequential, true);
  assert.equal(byName.get('project_management_update_assembly_order')?.isConsequential, true);
});

test('project management advertises bill documents as an array of typed references', () => {
  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);

  const tool = registry.list().find((entry) => entry.name === 'project_management_update_bill');
  assert.ok(tool);

  const documentsSchema = (tool.inputSchema.properties?.documents as any);

  assert.deepEqual(documentsSchema.type, ['array', 'null']);
  assert.deepEqual(documentsSchema.items.properties.type.enum, ['InventoryOrder', 'AssemblyOrder', 'Shipment']);
  assert.match(documentsSchema.description, /not a JSON string/);
});

test('project management accepts mixed bill document types for update', () => {
  const parsed = updateBillInputSchema.parse({
    company_id: 230,
    bill_id: 8178,
    documents: [
      { type: 'InventoryOrder', id: 3690 },
      { type: 'Shipment', id: 812 },
    ],
  });

  assert.equal(parsed.bill_id, 8178);
  assert.deepEqual(parsed.documents, [
    { type: 'InventoryOrder', id: 3690 },
    { type: 'Shipment', id: 812 },
  ]);
});

test('project management validates direct payment update payloads', () => {
  const parsed = updatePaymentRequestInputSchema.parse({
    company_id: 230,
    payment_id: 9,
    payment: {
      paid_amount: 500,
      payment_date: '2026-05-03',
      transaction_number: 'TXN-9988776',
      memo: 'Wire transfer - first installment',
    },
  });

  assert.equal(parsed.payment_id, 9);
  assert.equal(parsed.payment.payment_date, '2026-05-03');
});

test('project management record payment requires paid amount and payment date', () => {
  assert.throws(() => {
    recordPaymentInputSchema.parse({
      company_id: 230,
      payment_id: 9,
      paid_amount: 500,
    });
  });

  const parsed = recordPaymentInputSchema.parse({
    company_id: 230,
    payment_id: 9,
    paid_amount: 500,
    payment_date: '2026-05-03',
  });

  assert.equal(parsed.paid_amount, 500);
  assert.equal(parsed.payment_date, '2026-05-03');
});