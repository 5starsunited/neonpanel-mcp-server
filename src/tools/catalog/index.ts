import { z } from 'zod';
import { neonPanelRequest } from '../../clients/neonpanel-api';
import { companyIdentifierSchema, hasCompanyIdentifier, resolveCompanyUuid } from '../neonpanel-common';
import type { ToolRegistry } from '../types';

// Catalog write tools (NeonPanel API 1.3.0: products create/update work, inventory items
// accept parent_id merges). One tool per catalog with an `action` keeps the tool list short.

const passthroughOutputSchema = { type: 'object', additionalProperties: true };

function companyPath(companyUuid: string, suffix: string) {
  return `/api/v1/companies/${encodeURIComponent(companyUuid)}/${suffix}`;
}

function pickDefined(source: Record<string, unknown>, keys: readonly string[]) {
  const body: Record<string, unknown> = {};
  for (const key of keys) if (source[key] !== undefined) body[key] = source[key];
  return body;
}

function issue(ctx: z.RefinementCtx, path: string | undefined, message: string) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, message, ...(path ? { path: [path] } : {}) });
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

const dimension = (label: string) => z.coerce.number().min(0).optional().describe(label);

export const PRODUCT_FIELDS = ['sku', 'parent_sku', 'name', 'weight', 'length', 'height', 'depth'] as const;

export const catalogProductsInputSchema = z.object({
  ...companyIdentifierSchema,
  action: z.enum(['list', 'create', 'update', 'delete']).describe('list | create | update | delete'),
  product_id: z.coerce.number().int().min(1).optional().describe('Product ID. Required for update and delete; optional exact filter for list.'),
  search: z.string().optional().describe('list: free-text search (name, SKU).'),
  page: z.coerce.number().int().min(1).optional().describe('list: page number.'),
  per_page: z.coerce.number().int().min(1).max(60).optional().describe('list: page size 1-60 (default 20).'),
  sku: z.string().trim().min(1).max(255).optional().describe('create: required, unique in the company. update: new SKU (must not belong to another product, deleted ones included). list: exact filter.'),
  parent_sku: z.string().max(255).nullable().optional().describe('Parent SKU (variation family).'),
  name: z.string().max(255).optional().describe('Product name.'),
  weight: dimension('Weight in pounds (number >= 0).'),
  length: dimension('Length in inches (number >= 0).'),
  height: dimension('Height in inches (number >= 0).'),
  depth: dimension('Depth in inches (number >= 0).'),
  confirm: z.boolean().optional().describe('delete: must be true. Deleting a product used by an inventory item is refused (403).'),
}).superRefine((value, ctx) => {
  if (!hasCompanyIdentifier(value)) issue(ctx, undefined, 'Provide company_id or companyUuid');
  if (value.action === 'create' && !value.sku) issue(ctx, 'sku', 'sku is required for create');
  if ((value.action === 'update' || value.action === 'delete') && !value.product_id) {
    issue(ctx, 'product_id', `product_id is required for ${value.action}`);
  }
  if (value.action === 'update' && !PRODUCT_FIELDS.some((key) => value[key] !== undefined)) {
    issue(ctx, undefined, `update needs at least one of ${PRODUCT_FIELDS.join(', ')}`);
  }
  if (value.action === 'delete' && value.confirm !== true) {
    issue(ctx, 'confirm', 'delete requires confirm: true (ask the user first)');
  }
});

export async function runCatalogProducts(args: z.infer<typeof catalogProductsInputSchema>, token: string) {
  const companyUuid = await resolveCompanyUuid(args, token);
  switch (args.action) {
    case 'list':
      return neonPanelRequest({
        token,
        path: companyPath(companyUuid, 'products'),
        query: { id: args.product_id, sku: args.sku, search: args.search, page: args.page, per_page: args.per_page },
      });
    case 'create':
      return neonPanelRequest({
        token,
        path: companyPath(companyUuid, 'products'),
        method: 'POST',
        body: pickDefined(args, PRODUCT_FIELDS),
      });
    case 'update':
      return neonPanelRequest({
        token,
        path: companyPath(companyUuid, `products/${encodeURIComponent(String(args.product_id))}`),
        method: 'PUT',
        body: pickDefined(args, PRODUCT_FIELDS),
      });
    case 'delete':
      await neonPanelRequest({
        token,
        path: companyPath(companyUuid, `products/${encodeURIComponent(String(args.product_id))}`),
        method: 'DELETE',
      });
      return { deleted: true, product_id: args.product_id };
  }
}

// ---------------------------------------------------------------------------
// Inventory items
// ---------------------------------------------------------------------------

const restockDataSchema = z.object({
  daily_sales_target: z.coerce.number().optional(),
  daily_unit_sales_target: z.coerce.number().optional(),
  unit_vendor_price: z.coerce.number().optional(),
  unit_landed_cost: z.coerce.number().optional(),
  estimated_daily_sales: z.coerce.number().optional(),
  estimated_price: z.coerce.number().optional(),
  lead_time_days: z.coerce.number().optional(),
  safety_stock_days: z.coerce.number().optional(),
  fba_lead_time_days: z.coerce.number().optional(),
  fba_safety_stock_days: z.coerce.number().optional(),
  target_fba_fee: z.coerce.number().optional(),
  target_price: z.coerce.number().optional(),
  target_referral_percentage: z.coerce.number().optional(),
}).strict();

export const INVENTORY_FIELDS = [
  'product_id', 'country_code', 'fnsku', 'source', 'variation', 'manager_id', 'listing_id', 'restock_data', 'parent_id',
] as const;

export const catalogInventoryItemsInputSchema = z.object({
  ...companyIdentifierSchema,
  action: z.enum(['get', 'create', 'update', 'delete']).describe('get | create | update | delete (to list or search use inventory_list_items)'),
  inventory_id: z.coerce.number().int().min(1).optional().describe('Inventory item ID. Required for get, update and delete.'),
  product_id: z.coerce.number().int().min(1).optional().describe('Product of this company (catalog_products). Required for create.'),
  country_code: z.string().length(2).optional().describe('Marketplace country code, e.g. US. Required for create.'),
  fnsku: z.string().trim().min(1).optional().describe('FNSKU. Required for create; marketplace + fnsku + product must be unique.'),
  source: z.string().optional().describe('Source, e.g. amazon.'),
  variation: z.string().optional().describe('Variation label.'),
  manager_id: z.coerce.number().int().min(1).optional().describe('Responsible user (a member of the company).'),
  listing_id: z.coerce.number().int().min(1).optional().describe('Listing of one of the company sellers.'),
  restock_data: restockDataSchema.optional().describe('Planning numbers (lead times, safety stock, prices). For planning-only changes supply_chain_write_inventory_planning_parameters also works.'),
  parent_id: z.coerce.number().int().min(1).nullable().optional().describe(
    'update only. MERGES this item into the parent: inventory orders, shipments, balances, forecasts and V1 invoice rows move to the parent and this item is deactivated. Cannot be undone via the API; requires confirm: true. The parent must be an unmerged item of the same company and marketplace. null only clears the link (the item stays inactive).',
  ),
  confirm: z.boolean().optional().describe('Must be true for delete and for a merge (parent_id set). Ask the user first.'),
}).superRefine((value, ctx) => {
  if (!hasCompanyIdentifier(value)) issue(ctx, undefined, 'Provide company_id or companyUuid');
  if (value.action !== 'create' && !value.inventory_id) issue(ctx, 'inventory_id', `inventory_id is required for ${value.action}`);
  if (value.action === 'create') {
    for (const key of ['product_id', 'country_code', 'fnsku'] as const) {
      if (value[key] === undefined) issue(ctx, key, `${key} is required for create`);
    }
    if (value.parent_id !== undefined) issue(ctx, 'parent_id', 'parent_id (merge) is only accepted on update');
  }
  if (value.action === 'update' && !INVENTORY_FIELDS.some((key) => value[key] !== undefined)) {
    issue(ctx, undefined, `update needs at least one of ${INVENTORY_FIELDS.join(', ')}`);
  }
  if (value.action === 'update' && typeof value.parent_id === 'number') {
    if (value.parent_id === value.inventory_id) issue(ctx, 'parent_id', 'an inventory item cannot be its own parent');
    if (value.confirm !== true) issue(ctx, 'confirm', 'merging (parent_id) cannot be undone: confirm with the user and pass confirm: true');
  }
  if (value.action === 'delete' && value.confirm !== true) {
    issue(ctx, 'confirm', 'delete requires confirm: true (ask the user first)');
  }
});

export async function runCatalogInventoryItems(args: z.infer<typeof catalogInventoryItemsInputSchema>, token: string) {
  const companyUuid = await resolveCompanyUuid(args, token);
  const itemPath = () => companyPath(companyUuid, `inventory-items/${encodeURIComponent(String(args.inventory_id))}`);
  switch (args.action) {
    case 'get':
      return neonPanelRequest({ token, path: itemPath() });
    case 'create':
      return neonPanelRequest({
        token,
        path: companyPath(companyUuid, 'inventory-items'),
        method: 'POST',
        body: pickDefined({ ...args, country_code: args.country_code?.toUpperCase() }, INVENTORY_FIELDS),
      });
    case 'update':
      return neonPanelRequest({
        token,
        path: itemPath(),
        method: 'PUT',
        body: pickDefined({ ...args, country_code: args.country_code?.toUpperCase() }, INVENTORY_FIELDS),
      });
    case 'delete':
      await neonPanelRequest({ token, path: itemPath(), method: 'DELETE' });
      return { deleted: true, inventory_id: args.inventory_id };
  }
}

export function registerCatalogTools(registry: ToolRegistry) {
  registry
    .register({
      name: 'catalog_products',
      description:
        'List, create, update and delete catalog products (NeonPanel: /api/v1/companies/{uuid}/products). A product groups one or more inventory items. ' +
        'action=list: filters product_id, sku, search; page/per_page (1-60). ' +
        'action=create: sku required and unique in the company (a deleted product with that SKU is restored), plus name, parent_sku and dimensions (weight lb; length/height/depth in). ' +
        'action=update: product_id plus only the fields to change. ' +
        'action=delete: product_id and confirm: true; refused (403) while an inventory item uses the product. ' +
        'Needs the catalogs products permissions (view/create/edit/delete).',
      isConsequential: true,
      inputSchema: catalogProductsInputSchema,
      outputSchema: passthroughOutputSchema,
      examples: [
        { name: 'Find a product by SKU', arguments: { company_id: 82, action: 'list', sku: 'NP-BLSC-1P' } },
        { name: 'Create a product', arguments: { company_id: 82, action: 'create', sku: 'NP-RDSC-1P', name: 'Red Socks', weight: 0.4 } },
        { name: 'Fix dimensions', arguments: { company_id: 82, action: 'update', product_id: 4534, length: 8, height: 3.4, depth: 2.3 } },
      ],
      execute: async (args, context) => runCatalogProducts(catalogProductsInputSchema.parse(args), context.userToken),
    })
    .register({
      name: 'catalog_inventory_items',
      description:
        'Read, create, update, merge and delete catalog inventory items (NeonPanel: /api/v1/companies/{uuid}/inventory-items). To list or search items use inventory_list_items. ' +
        'action=get: full item with product, listing, manager and restock_data. ' +
        'action=create: product_id, country_code and fnsku required (marketplace + fnsku + product must be unique), optional source, variation, manager_id, listing_id, restock_data. ' +
        'action=update: inventory_id plus only the fields to change. ' +
        'Setting parent_id MERGES the item into the parent (orders, shipments, balances and forecasts move; this item is deactivated). The merge cannot be undone through the API, so confirm with the user and pass confirm: true. ' +
        'action=delete: inventory_id and confirm: true. Needs the catalogs inventory permissions.',
      isConsequential: true,
      inputSchema: catalogInventoryItemsInputSchema,
      outputSchema: passthroughOutputSchema,
      examples: [
        { name: 'Read an item', arguments: { company_id: 82, action: 'get', inventory_id: 2107 } },
        { name: 'Create a US item', arguments: { company_id: 82, action: 'create', product_id: 4534, country_code: 'US', fnsku: 'X00ABC1234' } },
        { name: 'Merge a duplicate (after user confirmation)', arguments: { company_id: 82, action: 'update', inventory_id: 48482, parent_id: 2107, confirm: true } },
      ],
      execute: async (args, context) => runCatalogInventoryItems(catalogInventoryItemsInputSchema.parse(args), context.userToken),
    });
}
