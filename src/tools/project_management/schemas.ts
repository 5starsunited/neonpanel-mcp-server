import { z } from 'zod';
import { companyIdentifierSchema, hasCompanyIdentifier } from '../neonpanel-common';

const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');

const pageSchema = z.coerce.number().int().min(1).optional();
const perPageSchema = z.coerce.number().int().min(1).max(500).optional();

/** Document stage slug (company-specific; read slugs from project_management_document_stages). */
const stageSchema = z.string().trim().min(1).optional();

/** Tab close flag: true closes the tab, false or null reopens it, omitted leaves it unchanged. */
const tabFlagSchema = z.boolean().nullable().optional();

const requiredRefNumberSchema = z.string().trim().min(1, 'ref_number is required and must be unique per document type');
const optionalRefNumberSchema = z.string().trim().min(1).optional();

export const projectTypeSchema = z.enum(['inventory_order', 'bill', 'invoice', 'adjustment', 'shipment', 'assembly_order']);

const companyScopedBaseSchema = z.object({
  ...companyIdentifierSchema,
});

export const listInventoryOrdersInputSchema = companyScopedBaseSchema.extend({
  page: z.coerce.number().int().min(1).optional(),
  per_page: z.coerce.number().int().min(1).max(500).optional(),
  search: z.string().optional(),
  warehouses: z.array(z.coerce.number().int().min(1)).optional(),
  vendors: z.array(z.coerce.number().int().min(1)).optional(),
  start_date: isoDateSchema.optional(),
  end_date: isoDateSchema.optional(),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listBillsInputSchema = companyScopedBaseSchema.extend({
  page: pageSchema,
  per_page: perPageSchema,
  search: z.string().optional(),
  vendors: z.array(z.coerce.number().int().min(1)).optional(),
  start_date: isoDateSchema.optional(),
  end_date: isoDateSchema.optional(),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listAdjustmentsInputSchema = companyScopedBaseSchema.extend({
  page: pageSchema,
  per_page: perPageSchema,
  search: z.string().optional(),
  warehouses: z.array(z.coerce.number().int().min(1)).optional(),
  start_date: isoDateSchema.optional(),
  end_date: isoDateSchema.optional(),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listAssemblyOrdersInputSchema = companyScopedBaseSchema.extend({
  page: pageSchema,
  per_page: perPageSchema,
  search: z.string().optional(),
  warehouses: z.array(z.coerce.number().int().min(1)).optional(),
  start_date: isoDateSchema.optional(),
  end_date: isoDateSchema.optional(),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const getInventoryOrderInputSchema = companyScopedBaseSchema.extend({
  inventory_order_id: z.coerce.number().int().min(1),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const getBillInputSchema = companyScopedBaseSchema.extend({
  bill_id: z.coerce.number().int().min(1),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const getAdjustmentInputSchema = companyScopedBaseSchema.extend({
  adjustment_id: z.coerce.number().int().min(1),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const getShipmentInputSchema = companyScopedBaseSchema.extend({
  shipment_id: z.coerce.number().int().min(1),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const inventoryOrderDetailInputSchema = z.object({
  inventory_id: z.coerce.number().int().min(1),
  quantity: z.coerce.number().int().min(1),
  price: z.coerce.number().min(0),
});

export const inventoryOrderPayloadSchema = z.object({
  name: z.string().nullable().optional(),
  ref_number: optionalRefNumberSchema,
  stage: stageSchema,
  info_closed_at: tabFlagSchema,
  items_closed_at: tabFlagSchema,
  manufacturing_closed_at: tabFlagSchema,
  date_order_placed: isoDateSchema.nullable().optional(),
  date_manufacturing_completed: isoDateSchema.nullable().optional(),
  market: z.string().length(2).nullable().optional(),
  currency: z.string().length(3).nullable().optional(),
  vendor_id: z.coerce.number().int().min(1).nullable().optional(),
  warehouse_id: z.coerce.number().int().min(1).nullable().optional(),
  payment_term_id: z.coerce.number().int().min(1).nullable().optional(),
  details: z.array(inventoryOrderDetailInputSchema).optional(),
});

export const billDetailInputSchema = z.object({
  service_id: z.coerce.number().int().min(1),
  quantity: z.coerce.number().int().min(1),
  rate: z.coerce.number().min(0),
});

export const billDocumentInputSchema = z.object({
  type: z.enum(['InventoryOrder', 'AssemblyOrder', 'Shipment']),
  id: z.coerce.number().int().min(1),
});

export const billPayloadSchema = z.object({
  name: z.string().nullable().optional(),
  ref_number: optionalRefNumberSchema,
  stage: stageSchema,
  info_closed_at: tabFlagSchema,
  services_closed_at: tabFlagSchema,
  date: isoDateSchema.nullable().optional(),
  market: z.string().length(2).nullable().optional(),
  currency: z.string().length(3).nullable().optional(),
  vendor_id: z.coerce.number().int().min(1).nullable().optional(),
  payment_term_id: z.coerce.number().int().min(1).nullable().optional(),
  documents: z.array(billDocumentInputSchema).nullable().optional(),
  details: z.array(billDetailInputSchema).optional(),
});

export const adjustmentDetailInputSchema = z.object({
  inventory_id: z.coerce.number().int().min(1),
  service_id: z.coerce.number().int().min(1),
  quantity: z.coerce.number().int(),
  rate: z.coerce.number(),
});

export const adjustmentPayloadSchema = z.object({
  name: z.string().nullable().optional(),
  ref_number: optionalRefNumberSchema,
  stage: stageSchema,
  info_closed_at: tabFlagSchema,
  items_closed_at: tabFlagSchema,
  date: isoDateSchema.nullable().optional(),
  market: z.string().length(2).nullable().optional(),
  currency: z.string().length(3).nullable().optional(),
  reason: z.string().nullable().optional(),
  warehouse_id: z.coerce.number().int().min(1).nullable().optional(),
  details: z.array(adjustmentDetailInputSchema).nullable().optional(),
});

export const shipmentItemInputSchema = z.object({
  origin_inventory_id: z.coerce.number().int().min(1),
  quantity_shipped: z.coerce.number().int().min(1),
  quantity_received: z.coerce.number().int().min(1),
});

export const shipmentPayloadSchema = z.object({
  name: z.string().nullable().optional(),
  ref_number: optionalRefNumberSchema,
  stage: stageSchema,
  info_closed_at: tabFlagSchema,
  items_closed_at: tabFlagSchema,
  received_closed_at: tabFlagSchema,
  date_shipment_sent: isoDateSchema.nullable().optional(),
  date_shipment_arrived: isoDateSchema.nullable().optional(),
  origin_market: z.string().length(2).nullable().optional(),
  destination_market: z.string().length(2).nullable().optional(),
  origin_warehouse_id: z.coerce.number().int().min(1).nullable().optional(),
  destination_warehouse_id: z.coerce.number().int().min(1).nullable().optional(),
  tracking_number: z.string().nullable().optional(),
  shipment_method: z.enum(['LTL', 'FTL', 'SPD']).nullable().optional(),
  items: z.array(shipmentItemInputSchema).nullable().optional(),
});

export const createInventoryOrderInputSchema = companyScopedBaseSchema.merge(inventoryOrderPayloadSchema.extend({ ref_number: requiredRefNumberSchema }))
  .refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const createBillInputSchema = companyScopedBaseSchema.merge(billPayloadSchema.extend({ ref_number: requiredRefNumberSchema }))
  .refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const createAdjustmentInputSchema = companyScopedBaseSchema.merge(adjustmentPayloadSchema.extend({ ref_number: requiredRefNumberSchema }))
  .refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const createShipmentInputSchema = companyScopedBaseSchema.merge(shipmentPayloadSchema.extend({ ref_number: requiredRefNumberSchema }))
  .refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const updateInventoryOrderInputSchema = companyScopedBaseSchema.extend({
  inventory_order_id: z.coerce.number().int().min(1),
}).merge(inventoryOrderPayloadSchema).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const updateBillInputSchema = companyScopedBaseSchema.extend({
  bill_id: z.coerce.number().int().min(1),
}).merge(billPayloadSchema).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const updateAdjustmentInputSchema = companyScopedBaseSchema.extend({
  adjustment_id: z.coerce.number().int().min(1),
}).merge(adjustmentPayloadSchema).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const updateShipmentInputSchema = companyScopedBaseSchema.extend({
  shipment_id: z.coerce.number().int().min(1),
}).merge(shipmentPayloadSchema).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const assemblyOrderItemInputSchema = z.object({
  assembly_id: z.coerce.number().int().min(1),
  quantity: z.coerce.number().int().min(1),
});

export const assemblyOrderPayloadSchema = z.object({
  name: z.string().nullable().optional(),
  ref_number: optionalRefNumberSchema,
  stage: stageSchema,
  info_closed_at: tabFlagSchema,
  items_closed_at: tabFlagSchema,
  date_order_assembled: isoDateSchema.nullable().optional(),
  market: z.string().length(2).nullable().optional(),
  warehouse_id: z.coerce.number().int().min(1).nullable().optional(),
  items: z.array(assemblyOrderItemInputSchema).nullable().optional(),
});

export const getAssemblyOrderInputSchema = companyScopedBaseSchema.extend({
  assembly_order_id: z.coerce.number().int().min(1),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const createAssemblyOrderInputSchema = companyScopedBaseSchema.merge(assemblyOrderPayloadSchema.extend({ ref_number: requiredRefNumberSchema }))
  .refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const updateAssemblyOrderInputSchema = companyScopedBaseSchema.extend({
  assembly_order_id: z.coerce.number().int().min(1),
}).merge(assemblyOrderPayloadSchema).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listPaymentRequestsInputSchema = companyScopedBaseSchema.extend({
  page: pageSchema,
  per_page: perPageSchema,
  start_date: isoDateSchema.optional(),
  end_date: isoDateSchema.optional(),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const paymentRequestUpdatePayloadSchema = z.object({
  paid_amount: z.coerce.number().min(0).nullable().optional(),
  payment_date: isoDateSchema.nullable().optional(),
  transaction_number: z.string().max(255).nullable().optional(),
  memo: z.string().max(255).nullable().optional(),
}).refine((payload) => Object.keys(payload).length > 0, {
  message: 'Provide at least one payment request field to update',
});

export const updatePaymentRequestInputSchema = companyScopedBaseSchema.extend({
  payment_id: z.coerce.number().int().min(1),
  payment: paymentRequestUpdatePayloadSchema,
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const recordPaymentInputSchema = companyScopedBaseSchema.extend({
  payment_id: z.coerce.number().int().min(1),
  paid_amount: z.coerce.number().min(0),
  payment_date: isoDateSchema,
  transaction_number: z.string().max(255).nullable().optional(),
  memo: z.string().max(255).nullable().optional(),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listVendorsInputSchema = companyScopedBaseSchema.extend({
  search: z.string().optional(),
  per_page: z.coerce.number().int().min(1).max(500).optional(),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listServicesInputSchema = companyScopedBaseSchema.extend({
  search: z.string().optional(),
  per_page: z.coerce.number().int().min(1).max(500).optional(),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listShipmentsInputSchema = companyScopedBaseSchema.extend({
  page: pageSchema,
  per_page: perPageSchema,
  search: z.string().optional(),
  warehouses: z.array(z.coerce.number().int().min(1)).optional(),
  start_date: isoDateSchema.optional(),
  end_date: isoDateSchema.optional(),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listPaymentTermsInputSchema = companyScopedBaseSchema.refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listSalesChannelsInputSchema = z.object({});

export const passthroughOutputSchema = {
  type: 'object',
  additionalProperties: true,
};
// ---------------------------------------------------------------------------
// Invoices V2 (NeonPanel API 1.3.0)
// ---------------------------------------------------------------------------

export const invoiceSourceSchema = z.enum(['manual', 'amazon', 'shopify', 'tiktok']);

const invoiceRowAmountSchema = z.coerce.number().min(-1e9).max(1e9)
  .describe('Row total amount (not a unit price), up to 3 decimals. Positive sells, negative returns.');

const invoiceRowBaseSchema = z.object({
  service_id: z.coerce.number().int().min(1)
    .describe('Active company service ID (project_management_list_services).'),
  inventory_id: z.coerce.number().int().min(1).nullable().optional()
    .describe('Inventory item ID. Required when moves_goods is true.'),
  moves_goods: z.boolean().optional()
    .describe('Whether the row moves stock. Defaults to true when inventory_id is set.'),
  quantity: z.coerce.number().int().describe('Quantity. Positive sells, negative returns.'),
  amount: invoiceRowAmountSchema,
});

export const invoiceRowAddSchema = invoiceRowBaseSchema.refine(
  (row) => !(row.moves_goods === true && (row.inventory_id === undefined || row.inventory_id === null)),
  { message: 'moves_goods: true requires inventory_id', path: ['inventory_id'] },
);

export const invoiceRowUpdateSchema = invoiceRowBaseSchema.partial().extend({
  row_id: z.coerce.number().int().min(1).describe('Row ID (items[].rows[].id from project_management_get_invoice).'),
}).refine((row) => Object.keys(row).some((key) => key !== 'row_id'), {
  message: 'Provide at least one row field to change besides row_id',
});

export const invoiceRowChangesSchema = z.object({
  add: z.array(invoiceRowAddSchema).optional().describe('Rows to add.'),
  update: z.array(invoiceRowUpdateSchema).optional().describe('Partial row updates; only provided fields change.'),
  delete: z.array(z.coerce.number().int().min(1)).optional().describe('Row IDs to delete. An item without rows disappears.'),
}).refine((changes) => (changes.add?.length ?? 0) + (changes.update?.length ?? 0) + (changes.delete?.length ?? 0) > 0, {
  message: 'rows must contain at least one add, update or delete entry',
});

const invoiceHeaderSchema = z.object({
  ref_number: z.string().trim().min(1).optional().describe('Invoice reference, unique among company invoices. Belongs to the info tab.'),
  name: z.string().nullable().optional().describe('Display name. Defaults to ref_number. Can be changed even on imported invoices.'),
  stage: stageSchema.describe('Stage slug of type manualInvoice (project_management_document_stages).'),
  market: z.string().length(2).nullable().optional().describe('ISO 3166-1 alpha-2 marketplace code.'),
  start_date: isoDateSchema.optional().describe('Period start (YYYY-MM-DD). Defaults to today on create.'),
  end_date: isoDateSchema.optional().describe('Period end (YYYY-MM-DD) = sale date and FX date. Defaults to today on create.'),
  warehouse_id: z.coerce.number().int().min(1).nullable().optional().describe('Warehouse ID (inventory_list_warehouses).'),
  customer_id: z.coerce.number().int().min(1).nullable().optional().describe('Customer ID (project_management_list_customers).'),
  sales_channel_id: z.coerce.number().int().min(1).nullable().optional().describe('Sales channel ID (project_management_list_sales_channels).'),
  fulfillment_id: z.coerce.number().int().min(1).nullable().optional().describe('Fulfillment ID. No catalog endpoint: take it from an existing invoice.'),
  info_closed_at: tabFlagSchema.describe('Info (header) tab: true closes (needs warehouse_id and market), false reopens, omit to leave as is.'),
  services_closed_at: tabFlagSchema.describe('Services (rows) tab: true closes, false reopens, omit to leave as is. Stock is written off (FIFO) only when both tabs are closed.'),
});

export const INVOICE_HEADER_FIELDS = Object.keys(invoiceHeaderSchema.shape) as Array<keyof z.infer<typeof invoiceHeaderSchema>>;

const invoiceDateOrderRefinement = (value: { start_date?: string; end_date?: string }) =>
  !(value.start_date && value.end_date && value.start_date > value.end_date);

export const createInvoiceInputSchema = companyScopedBaseSchema
  .merge(invoiceHeaderSchema)
  .extend({
    ref_number: z.string().trim().min(1).describe('Invoice reference. Required and unique among company invoices.'),
    rows: z.array(invoiceRowAddSchema).optional().describe('Rows to add after the invoice header is created.'),
  })
  .refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' })
  .refine(invoiceDateOrderRefinement, { message: 'start_date cannot be later than end_date', path: ['start_date'] });

export const updateInvoiceInputSchema = companyScopedBaseSchema
  .merge(invoiceHeaderSchema)
  .extend({
    invoice_id: z.coerce.number().int().min(1).describe('Invoice ID.'),
    rows: invoiceRowChangesSchema.optional().describe('Row changes for a manual invoice: add, update and delete. A closed services tab is reopened and re-closed automatically.'),
  })
  .refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' })
  .refine(invoiceDateOrderRefinement, { message: 'start_date cannot be later than end_date', path: ['start_date'] })
  .refine((value) => INVOICE_HEADER_FIELDS.some((field) => value[field] !== undefined) || value.rows !== undefined, {
    message: 'Nothing to update: provide header fields, tab flags, stage or rows',
  });

export const invoiceRowsModeSchema = z.enum(['auto', 'full', 'summary', 'none']);

export const getInvoiceInputSchema = companyScopedBaseSchema.extend({
  invoice_id: z.coerce.number().int().min(1),
  rows_mode: invoiceRowsModeSchema.optional().describe(
    'auto (default): all rows when the invoice has at most 300 rows, otherwise summary. full: rows up to max_rows. summary: per-item rows grouped by SKU, no row IDs. none: header and item totals only.',
  ),
  max_rows: z.coerce.number().int().min(1).max(5000).optional().describe('Row cap for rows_mode=full (default 1000).'),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

export const listInvoicesInputSchema = companyScopedBaseSchema.extend({
  page: pageSchema,
  per_page: perPageSchema.describe('Page size, 1-500 (default 20).'),
  search: z.string().optional().describe('Substring of ref_number.'),
  source: invoiceSourceSchema.optional(),
  stage: z.string().optional().describe('Stage slug.'),
  start_date: isoDateSchema.optional().describe('Period overlap: invoices with end_date >= start_date.'),
  end_date: isoDateSchema.optional().describe('Period overlap: invoices with start_date <= end_date.'),
  active_only: z.boolean().optional().describe('Drop inactive (superseded imported) invoices from this page. Pagination counts still include them.'),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });

// ---------------------------------------------------------------------------
// Document stages
// ---------------------------------------------------------------------------

export const DOCUMENT_STAGE_TYPES = [
  'inventoryOrder', 'assemblyOrder', 'bill', 'adjustment', 'shipment', 'amazonShipment',
  'manualInvoice', 'amazonInvoice', 'shopifyInvoice', 'contract', 'payment',
] as const;

export const WRITABLE_DOCUMENT_STAGE_TYPES = ['inventoryOrder', 'assemblyOrder', 'bill', 'shipment', 'manualInvoice', 'adjustment'] as const;

export const documentStagesInputSchema = companyScopedBaseSchema.extend({
  action: z.enum(['list', 'create', 'update', 'delete']).describe('list | create | update | delete'),
  type: z.enum(DOCUMENT_STAGE_TYPES).optional().describe(
    'Stage type. Optional filter for list; required otherwise. Writable: inventoryOrder, assemblyOrder, bill, shipment, manualInvoice, adjustment.',
  ),
  slug: z.string().trim().min(1).optional().describe('Stage slug. Required for update and delete.'),
  name: z.string().trim().min(1).optional().describe('Stage name, unique per type (case-insensitive). Required for create.'),
  color: z.enum(['gray', 'primary', 'orange', 'green', 'red']).nullable().optional().describe('Stage color. Default gray; null resets to gray.'),
  position: z.coerce.number().int().min(1).optional().describe('update only: 1-based board position; larger than the count puts it last.'),
}).superRefine((value, ctx) => {
  if (!hasCompanyIdentifier(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide company_id or companyUuid' });
  }
  if (value.action === 'list') return;
  if (!value.type) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['type'], message: `type is required for ${value.action}` });
  } else if (!(WRITABLE_DOCUMENT_STAGE_TYPES as readonly string[]).includes(value.type)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['type'], message: `Stages of type ${value.type} are read-only via the API` });
  }
  if (value.action === 'create' && !value.name) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['name'], message: 'name is required for create' });
  }
  if ((value.action === 'update' || value.action === 'delete') && !value.slug) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['slug'], message: `slug is required for ${value.action}` });
  }
  if (value.action === 'update' && value.name === undefined && value.color === undefined && value.position === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'update needs at least one of name, color, position' });
  }
});

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

export const listCustomersInputSchema = companyScopedBaseSchema.extend({
  search: z.string().optional().describe('Matches customer name or code.'),
  page: pageSchema,
  per_page: perPageSchema.describe('Page size, 1-500 (default 100).'),
}).refine(hasCompanyIdentifier, { message: 'Provide company_id or companyUuid' });
