import type { z } from 'zod';
import { NeonPanelApiError, neonPanelRequest } from '../../clients/neonpanel-api';
import { resolveCompanyUuid } from '../neonpanel-common';
import type { ToolRegistry } from '../types';
import {
  INVOICE_HEADER_FIELDS,
  createInvoiceInputSchema,
  getInvoiceInputSchema,
  invoiceRowsModeSchema,
  listInvoicesInputSchema,
  passthroughOutputSchema,
  updateInvoiceInputSchema,
} from './schemas';

// NeonPanel API 1.3.0: /invoices* now serves Invoices V2 (period start_date..end_date,
// items[].rows[], rows changed through separate /rows requests).

export interface InvoiceRow {
  id: number;
  date?: string | null;
  inventory_id?: number | null;
  sku?: string | null;
  asin?: string | null;
  product_name?: string | null;
  quantity?: number | null;
  amount?: number | null;
  cogs?: number | null;
  [key: string]: unknown;
}

export interface InvoiceItem {
  id?: number;
  rows?: InvoiceRow[];
  [key: string]: unknown;
}

export interface InvoiceResource {
  id: number;
  services_closed_at?: string | null;
  info_closed_at?: string | null;
  items?: InvoiceItem[];
  [key: string]: unknown;
}

type InvoiceHeaderBody = Record<string, unknown>;
type RowsMode = z.infer<typeof invoiceRowsModeSchema>;

const AUTO_FULL_ROWS_LIMIT = 300;
const DEFAULT_MAX_ROWS = 1000;

function invoicesPath(companyUuid: string) {
  return `/api/v1/companies/${encodeURIComponent(companyUuid)}/invoices`;
}

function invoicePath(companyUuid: string, invoiceId: number) {
  return `${invoicesPath(companyUuid)}/${encodeURIComponent(String(invoiceId))}`;
}

function invoiceRowsPath(companyUuid: string, invoiceId: number) {
  return `${invoicePath(companyUuid, invoiceId)}/rows`;
}

function invoiceRowPath(companyUuid: string, invoiceId: number, rowId: number) {
  return `${invoiceRowsPath(companyUuid, invoiceId)}/${encodeURIComponent(String(rowId))}`;
}

/** Single-invoice endpoints may or may not wrap the resource in { data }. */
export function unwrapInvoice(response: unknown): InvoiceResource {
  if (response && typeof response === 'object') {
    const data = (response as { data?: unknown }).data;
    if (data && typeof data === 'object' && !Array.isArray(data) && 'id' in (data as object)) {
      return data as InvoiceResource;
    }
  }
  return response as InvoiceResource;
}

export function collectInvoiceRowIds(invoice: InvoiceResource | undefined): number[] {
  const ids: number[] = [];
  for (const item of invoice?.items ?? []) {
    for (const row of item.rows ?? []) {
      if (typeof row.id === 'number') ids.push(row.id);
    }
  }
  return ids;
}

function pickHeader(args: Record<string, unknown>): InvoiceHeaderBody {
  const body: InvoiceHeaderBody = {};
  for (const field of INVOICE_HEADER_FIELDS) {
    if (args[field] !== undefined) body[field] = args[field];
  }
  return body;
}

function partialFailure(error: unknown, invoiceId: number, steps: string[]): unknown {
  if (!(error instanceof NeonPanelApiError)) return error;
  const done = steps.length > 0 ? steps.join('; ') : 'none';
  return new NeonPanelApiError(
    `${error.message}\nInvoice ${invoiceId} was partially changed. Completed steps: ${done}. ` +
      'Check it with project_management_get_invoice and continue with project_management_update_invoice ' +
      '(a reopened services tab may still be open).',
    { status: error.status, code: error.code, details: error.details },
  );
}

export async function createInvoiceV2(args: z.infer<typeof createInvoiceInputSchema>, token: string) {
  const companyUuid = await resolveCompanyUuid(args, token);
  const header = pickHeader(args);
  const rows = args.rows ?? [];

  // Rows need an open services tab: close it only after the rows are in.
  const closeServicesAfterRows = rows.length > 0 && header.services_closed_at === true;
  if (closeServicesAfterRows) delete header.services_closed_at;

  let invoice = unwrapInvoice(
    await neonPanelRequest({ token, path: invoicesPath(companyUuid), method: 'POST', body: header }),
  );
  const steps = [`created invoice ${invoice.id}`];

  try {
    for (const [index, row] of rows.entries()) {
      invoice = unwrapInvoice(
        await neonPanelRequest({ token, path: invoiceRowsPath(companyUuid, invoice.id), method: 'POST', body: row }),
      );
      steps.push(`added row ${index + 1}/${rows.length}`);
    }
    if (closeServicesAfterRows) {
      invoice = unwrapInvoice(
        await neonPanelRequest({
          token,
          path: invoicePath(companyUuid, invoice.id),
          method: 'PUT',
          body: { services_closed_at: true },
        }),
      );
      steps.push('closed services tab');
    }
  } catch (error) {
    throw partialFailure(error, invoice.id, steps);
  }

  return { invoice, new_row_ids: collectInvoiceRowIds(invoice) };
}

export async function updateInvoiceV2(args: z.infer<typeof updateInvoiceInputSchema>, token: string) {
  const companyUuid = await resolveCompanyUuid(args, token);
  const header = pickHeader(args);
  const path = invoicePath(companyUuid, args.invoice_id);

  if (!args.rows) {
    const invoice = unwrapInvoice(await neonPanelRequest({ token, path, method: 'PUT', body: header }));
    return { invoice, new_row_ids: [] as number[] };
  }

  const before = unwrapInvoice(await neonPanelRequest({ token, path }));
  const beforeIds = new Set(collectInvoiceRowIds(before));

  // Before rows: reopen tabs and write header fields. After rows: set stage and close tabs.
  const pre: InvoiceHeaderBody = { ...header };
  const post: InvoiceHeaderBody = {};
  for (const key of ['info_closed_at', 'services_closed_at', 'stage'] as const) {
    if (key === 'stage' ? pre.stage !== undefined : pre[key] === true) {
      post[key] = pre[key];
      delete pre[key];
    }
  }
  // Rows need an open services tab. Unless the caller explicitly reopens it (false), a tab
  // that was closed is closed again after the row changes.
  if (before.services_closed_at && header.services_closed_at !== false && header.services_closed_at !== null) {
    pre.services_closed_at = false;
    post.services_closed_at = true;
  }

  const steps: string[] = [];
  let latest: InvoiceResource = before;
  const { add = [], update = [], delete: remove = [] } = args.rows;

  try {
    if (Object.keys(pre).length > 0) {
      latest = unwrapInvoice(await neonPanelRequest({ token, path, method: 'PUT', body: pre }));
      steps.push(pre.services_closed_at === false ? 'updated header / reopened services tab' : 'updated header');
    }
    for (const rowId of remove) {
      latest = unwrapInvoice(
        await neonPanelRequest({ token, path: invoiceRowPath(companyUuid, args.invoice_id, rowId), method: 'DELETE' }),
      );
      steps.push(`deleted row ${rowId}`);
    }
    for (const { row_id: rowId, ...changes } of update) {
      latest = unwrapInvoice(
        await neonPanelRequest({ token, path: invoiceRowPath(companyUuid, args.invoice_id, rowId), method: 'PUT', body: changes }),
      );
      steps.push(`updated row ${rowId}`);
    }
    for (const [index, row] of add.entries()) {
      latest = unwrapInvoice(
        await neonPanelRequest({ token, path: invoiceRowsPath(companyUuid, args.invoice_id), method: 'POST', body: row }),
      );
      steps.push(`added row ${index + 1}/${add.length}`);
    }
    if (Object.keys(post).length > 0) {
      latest = unwrapInvoice(await neonPanelRequest({ token, path, method: 'PUT', body: post }));
      steps.push('set stage / closed tabs');
    }
  } catch (error) {
    throw partialFailure(error, args.invoice_id, steps);
  }

  // A DELETE may answer 204 without a body: re-read so the result is always the current invoice.
  if (!latest || typeof latest !== 'object' || latest === before) {
    latest = unwrapInvoice(await neonPanelRequest({ token, path }));
  }

  return {
    invoice: latest,
    new_row_ids: collectInvoiceRowIds(latest).filter((id) => !beforeIds.has(id)),
  };
}

function round3(value: number) {
  return Math.round(value * 1000) / 1000;
}

function summarizeRows(rows: InvoiceRow[]) {
  const groups = new Map<string, {
    inventory_id: number | null;
    sku: string | null;
    asin: string | null;
    product_name: string | null;
    rows: number;
    quantity: number;
    amount: number;
    cogs: number;
    first_date: string | null;
    last_date: string | null;
  }>();

  for (const row of rows) {
    const key = String(row.inventory_id ?? row.sku ?? 'no-inventory');
    const group = groups.get(key) ?? {
      inventory_id: row.inventory_id ?? null,
      sku: row.sku ?? null,
      asin: row.asin ?? null,
      product_name: row.product_name ?? null,
      rows: 0,
      quantity: 0,
      amount: 0,
      cogs: 0,
      first_date: null,
      last_date: null,
    };
    group.rows += 1;
    group.quantity += Number(row.quantity ?? 0);
    group.amount += Number(row.amount ?? 0);
    group.cogs += Number(row.cogs ?? 0);
    if (row.date) {
      if (!group.first_date || row.date < group.first_date) group.first_date = row.date;
      if (!group.last_date || row.date > group.last_date) group.last_date = row.date;
    }
    groups.set(key, group);
  }

  return Array.from(groups.values())
    .map((group) => ({ ...group, amount: round3(group.amount), cogs: round3(group.cogs) }))
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
}

/** Imported invoices can carry thousands of daily rows; keep the tool result bounded. */
export function shapeInvoiceRows(invoice: InvoiceResource, mode: RowsMode = 'auto', maxRows = DEFAULT_MAX_ROWS) {
  const items = invoice.items ?? [];
  const totalRows = items.reduce((sum, item) => sum + (item.rows?.length ?? 0), 0);
  const effective: Exclude<RowsMode, 'auto'> = mode === 'auto' ? (totalRows <= AUTO_FULL_ROWS_LIMIT ? 'full' : 'summary') : mode;

  let returned = 0;
  const shapedItems = items.map((item) => {
    const { rows = [], ...rest } = item;
    if (effective === 'full') {
      const kept = rows.slice(0, Math.max(0, maxRows - returned));
      returned += kept.length;
      return { ...rest, rows_count: rows.length, rows: kept };
    }
    if (effective === 'summary') {
      return { ...rest, rows_count: rows.length, rows_by_sku: summarizeRows(rows) };
    }
    return { ...rest, rows_count: rows.length };
  });

  const truncated = effective === 'full' && returned < totalRows;
  return {
    ...invoice,
    items: shapedItems,
    rows_info: {
      mode: effective,
      total_rows: totalRows,
      returned_rows: effective === 'full' ? returned : 0,
      truncated,
      ...(effective !== 'full' || truncated
        ? { note: 'Row IDs are only returned with rows_mode=full; raise max_rows if truncated.' }
        : {}),
    },
  };
}

const LINK_NOTE =
  'link opens the document in the NeonPanel web app only when this company is the user\'s active company there; mention this when sharing it.';

const INVOICE_TABS_NOTE =
  'Tabs: info_closed_at (header fields, needs warehouse_id and market to close) and services_closed_at (rows): true closes, false reopens, omit to leave unchanged. ' +
  'A manual invoice writes off stock (FIFO) only once BOTH tabs are closed. Fields of a closed tab return 422 until it is reopened.';

export function registerInvoiceTools(registry: ToolRegistry) {
  registry
    .register({
      name: 'project_management_list_invoices',
      description:
        'List invoices (Invoices V2) for a company (NeonPanel: GET /api/v1/companies/{uuid}/invoices). ' +
        'Filters: search (ref_number substring), source (manual|amazon|shopify|tiktok), stage (slug), and a period-overlap range start_date/end_date. ' +
        'Paginate with page and per_page (1-500, default 20) until current_page reaches last_page. Sorted by end_date DESC. ' +
        'Items come WITHOUT rows; use project_management_get_invoice for rows. Inactive imported invoices (active: false, superseded) are included unless active_only is true.',
      isConsequential: false,
      inputSchema: listInvoicesInputSchema,
      outputSchema: passthroughOutputSchema,
      examples: [
        {
          name: 'List manual invoices in May',
          arguments: { company_id: 230, source: 'manual', start_date: '2026-05-01', end_date: '2026-05-31' },
        },
      ],
      execute: async (args, context) => {
        const parsed = listInvoicesInputSchema.parse(args);
        const companyUuid = await resolveCompanyUuid(parsed, context.userToken);
        const response = await neonPanelRequest<Record<string, unknown>>({
          token: context.userToken,
          path: invoicesPath(companyUuid),
          query: {
            page: parsed.page,
            per_page: parsed.per_page,
            search: parsed.search,
            source: parsed.source,
            stage: parsed.stage,
            start_date: parsed.start_date,
            end_date: parsed.end_date,
          },
        });
        if (parsed.active_only && response && Array.isArray(response.data)) {
          const data = (response.data as Array<{ active?: boolean }>).filter((invoice) => invoice.active !== false);
          return { ...response, data, filtered_inactive: response.data.length - data.length };
        }
        return response;
      },
    })
    .register({
      name: 'project_management_get_invoice',
      description:
        'Get one invoice (Invoices V2) by ID with items and rows (NeonPanel: GET /api/v1/companies/{uuid}/invoices/{id}). ' +
        'Imported Amazon invoices can have thousands of daily rows, so rows_mode controls the size: auto (default) returns all rows up to 300, otherwise a per-SKU summary; ' +
        'full returns rows (with row IDs needed for row updates) up to max_rows; summary groups rows by SKU; none returns header and item totals only. ' +
        'Fields: period start_date/end_date, stage, source, active, totals (total/sales/cogs plus main_* in company currency), customer, sales_channel, fulfillment, warehouse, info_closed_at, services_closed_at. ' +
        LINK_NOTE,
      isConsequential: false,
      inputSchema: getInvoiceInputSchema,
      outputSchema: passthroughOutputSchema,
      examples: [{ name: 'Get Invoice', arguments: { company_id: 230, invoice_id: 9410 } }],
      execute: async (args, context) => {
        const parsed = getInvoiceInputSchema.parse(args);
        const companyUuid = await resolveCompanyUuid(parsed, context.userToken);
        const invoice = unwrapInvoice(
          await neonPanelRequest({ token: context.userToken, path: invoicePath(companyUuid, parsed.invoice_id) }),
        );
        return shapeInvoiceRows(invoice, parsed.rows_mode, parsed.max_rows);
      },
    })
    .register({
      name: 'project_management_create_invoice',
      description:
        'Create a manual invoice (Invoices V2) in one call: POST the header, then add each entry of rows, then close the services tab if requested. ' +
        'ref_number is required and unique among company invoices. Header: name, stage (manualInvoice slug), market, start_date/end_date (period; end_date is the sale and FX date), warehouse_id, customer_id, sales_channel_id, fulfillment_id. ' +
        'Currency is the company currency (read-only). Each row: service_id, quantity, amount (row total, not unit price), optional inventory_id and moves_goods; negative quantity/amount is a return. ' +
        INVOICE_TABS_NOTE +
        ' To post the invoice right away pass info_closed_at: true and services_closed_at: true. Not atomic: if a row fails, the invoice exists and the error lists the completed steps. ' +
        'Returns { invoice, new_row_ids }.',
      isConsequential: true,
      inputSchema: createInvoiceInputSchema,
      outputSchema: passthroughOutputSchema,
      examples: [
        {
          name: 'Create and post a wholesale invoice',
          arguments: {
            company_id: 230,
            ref_number: 'INV-2026-001',
            name: 'December wholesale',
            market: 'US',
            start_date: '2026-12-01',
            end_date: '2026-12-05',
            warehouse_id: 3,
            customer_id: 7,
            sales_channel_id: 2,
            rows: [{ service_id: 55, inventory_id: 101, quantity: 3, amount: 150.5 }],
            info_closed_at: true,
            services_closed_at: true,
          },
        },
      ],
      execute: async (args, context) => {
        const parsed = createInvoiceInputSchema.parse(args);
        return createInvoiceV2(parsed, context.userToken);
      },
    })
    .register({
      name: 'project_management_update_invoice',
      description:
        'Update an invoice (Invoices V2): header fields, stage, tabs and rows in one call. Only provided fields change. ' +
        'Only manual invoices can be changed, except name (editable on any invoice). ref_number can be changed (unique per company). ' +
        'rows: { add: [...], update: [{ row_id, ...fields }], delete: [row_id] } (row IDs from project_management_get_invoice with rows_mode=full). ' +
        'When rows are changed on an invoice whose services tab is closed, the tool reopens the tab, applies the changes and closes it again (re-running FIFO). ' +
        INVOICE_TABS_NOTE +
        ' To edit header fields of a closed info tab send info_closed_at: false with the fields, then call again with info_closed_at: true. ' +
        'Stage only: { stage: "<slug>" }. Unknown stage returns 422. Not atomic when rows are given; errors list the completed steps. Returns { invoice, new_row_ids }.',
      isConsequential: true,
      inputSchema: updateInvoiceInputSchema,
      outputSchema: passthroughOutputSchema,
      examples: [
        { name: 'Move invoice to a stage', arguments: { company_id: 230, invoice_id: 9410, stage: 'to_send' } },
        {
          name: 'Fix rows on a posted invoice',
          arguments: {
            company_id: 230,
            invoice_id: 9410,
            rows: { update: [{ row_id: 660846, quantity: 4, amount: 200 }], delete: [660847] },
          },
        },
      ],
      execute: async (args, context) => {
        const parsed = updateInvoiceInputSchema.parse(args);
        return updateInvoiceV2(parsed, context.userToken);
      },
    });
}
