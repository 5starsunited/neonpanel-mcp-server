import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runAthenaQuery } from '../../../../../clients/athena';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import { config } from '../../../../../config';
import { LANDED_COST_CATEGORY_RULES, landedCostCategorySql } from '../../../../../lib/landed-cost-categories';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

export const GROUP_BY_DIMENSIONS = [
  'sku',
  'inventory_id',
  'fnsku',
  'brand',
  'product_family',
  'child_asin',
  'parent_asin',
  'vendor',
  'marketplace',
  'country',
  'marketplace_currency',
  'revenue_abcd_class',
  'pareto_abc_class',
  'destination_warehouse',
  'warehouse',
  'origin_warehouse',
  'batch',
  'month',
] as const;

type GroupByDimension = (typeof GROUP_BY_DIMENSIONS)[number];

/** Output column name for each group_by dimension (aliases share a column). */
const DIMENSION_COLUMN: Record<GroupByDimension, string> = {
  sku: 'sku',
  inventory_id: 'inventory_id',
  fnsku: 'fnsku',
  brand: 'brand',
  product_family: 'product_family',
  child_asin: 'child_asin',
  parent_asin: 'parent_asin',
  vendor: 'vendor',
  marketplace: 'marketplace',
  country: 'country',
  marketplace_currency: 'marketplace_currency',
  revenue_abcd_class: 'revenue_abcd_class',
  pareto_abc_class: 'pareto_abc_class',
  destination_warehouse: 'destination_warehouse',
  warehouse: 'destination_warehouse',
  origin_warehouse: 'origin_warehouse',
  batch: 'batch_key',
  month: 'receipt_month',
};

const COMPONENTS = [
  'purchase_price',
  'assembled_cost',
  'freight',
  'customs_duty',
  'inspection',
  'fba_inbound_3pl',
  'packing_labeling',
  'other',
] as const;

const SORT_FIELDS = [
  'total_landed_amount',
  'total_landed_per_unit',
  'units_received',
  'last_receipt_date',
  'latest_batch_date',
  'freight_per_unit',
  'customs_duty_per_unit',
  'group',
] as const;

export const inputSchema = z.object({
  query: z.object({
    filters: z.object({
      company_id: z.array(z.number().int().positive()).min(1),
      start_date: isoDate.optional(),
      end_date: isoDate.optional(),
      date_basis: z.enum(['transaction_date', 'received_date']).optional().default('transaction_date'),
      sku: z.array(z.string()).optional(),
      inventory_id: z.array(z.number().int().positive()).optional(),
      brand: z.array(z.string()).optional(),
      product_family: z.array(z.string()).optional(),
      child_asin: z.array(z.string()).optional(),
      parent_asin: z.array(z.string()).optional(),
      vendor: z.array(z.string()).optional(),
      marketplace: z.array(z.string()).optional(),
      country: z.array(z.string()).optional(),
      revenue_abcd_class: z.array(z.enum(['A', 'B', 'C', 'D'])).optional(),
      pareto_abc_class: z.array(z.enum(['A', 'B', 'C'])).optional(),
      destination_warehouse: z.array(z.string()).optional(),
      warehouse: z.array(z.string()).optional(),
      origin_warehouse: z.array(z.string()).optional(),
      io_batch_id: z.array(z.number().int().positive()).optional(),
      exclude_adjustments: z.boolean().optional().default(true),
      exclude_zero_cost: z.boolean().optional().default(true),
    }).required({ company_id: true }),
    aggregation: z.object({
      group_by: z.array(z.enum(GROUP_BY_DIMENSIONS)).optional().default(['destination_warehouse', 'sku']),
    }).optional().default({ group_by: ['destination_warehouse', 'sku'] }),
    batch_mode: z.enum(['all', 'latest', 'latest_n']).optional().default('all'),
    latest_n: z.number().int().min(1).max(100).optional().default(3),
    detail_level: z.enum(['summary', 'cost_type']).optional().default('summary'),
    sort: z.object({
      field: z.enum(SORT_FIELDS).optional().default('total_landed_amount'),
      direction: z.enum(['asc', 'desc']).optional().default('desc'),
    }).optional().default({ field: 'total_landed_amount', direction: 'desc' }),
    limit: z.number().int().min(1).max(10000).optional().default(1000),
  }).required({ filters: true }),
}).required({ query: true });

type Input = z.infer<typeof inputSchema>;

type CompaniesWithPermissionResponse = {
  companies?: Array<{ company_id?: number; companyId?: number; id?: number } | null>;
};

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlVarcharArrayExpr(values: string[] | undefined): string {
  if (!values || values.length === 0) return 'CAST(ARRAY[] AS ARRAY(VARCHAR))';
  return `CAST(ARRAY[${values.map(sqlStringLiteral).join(',')}] AS ARRAY(VARCHAR))`;
}

function sqlBigintArrayExpr(values: number[] | undefined): string {
  if (!values || values.length === 0) return 'CAST(ARRAY[] AS ARRAY(BIGINT))';
  return `CAST(ARRAY[${values.map((n) => String(Math.trunc(n))).join(',')}] AS ARRAY(BIGINT))`;
}

function isoDaysAgo(days: number, from: Date = new Date()): string {
  const d = new Date(from.getTime());
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

async function getAllowedCompanyIds(inputCompanyIds: number[], context: ToolExecutionContext): Promise<number[]> {
  const permissions = ['view:quicksight_group.finance-new', 'view:quicksight_group.inventory_management_new'];
  const permitted = new Set<number>();
  for (const permission of permissions) {
    try {
      const response = await neonPanelRequest<CompaniesWithPermissionResponse>({
        token: context.userToken,
        path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
      });
      for (const company of response.companies ?? []) {
        if (!company || typeof company !== 'object') continue;
        const id = company.company_id ?? company.companyId ?? company.id;
        if (typeof id === 'number' && Number.isFinite(id) && id > 0) permitted.add(id);
      }
    } catch {
      // One working permission is enough.
    }
  }
  return inputCompanyIds.filter((id) => permitted.has(id));
}

/** Null-safe equality on every group column, e.g. "a.sku IS NOT DISTINCT FROM l.sku AND ...". */
function nullSafeJoin(cols: string[], left: string, right: string): string {
  if (cols.length === 0) return 'TRUE';
  return cols.map((c) => `${left}.${c} IS NOT DISTINCT FROM ${right}.${c}`).join(' AND ');
}

function perUnit(amountExpr: string, unitsExpr: string): string {
  return `ROUND((${amountExpr}) / NULLIF(${unitsExpr}, 0), 4)`;
}

export function buildLandedCostComponentsSql(template: string, input: Input, companyIds: number[], today = new Date()) {
  const { filters } = input.query;
  const endDate = filters.end_date ?? today.toISOString().slice(0, 10);
  const startDate = filters.start_date ?? isoDaysAgo(365, new Date(`${endDate}T00:00:00Z`));
  const batchMode = input.query.batch_mode ?? 'all';
  const batchLimit = batchMode === 'latest' ? 1 : batchMode === 'latest_n' ? (input.query.latest_n ?? 3) : 1000000;
  const detailLevel = input.query.detail_level ?? 'summary';
  const sort = input.query.sort ?? { field: 'total_landed_amount' as const, direction: 'desc' as const };
  const limit = input.query.limit ?? 1000;

  const groupBy = input.query.aggregation?.group_by ?? ['destination_warehouse', 'sku'];
  const groupCols = Array.from(new Set(groupBy.map((d) => DIMENSION_COLUMN[d])));
  // batch_level always groups by batch_key; do not select it twice.
  const nonBatchCols = groupCols.filter((c) => c !== 'batch_key');
  const groupColsSelect = (cols: string[]) => (cols.length ? `${cols.join(', ')},` : '');

  const destinationWarehouses = [...(filters.destination_warehouse ?? []), ...(filters.warehouse ?? [])];

  let finalQuery: string;
  const direction = (sort.direction ?? 'desc').toUpperCase();

  if (detailLevel === 'cost_type') {
    const ctSelect = groupCols.map((c) => `rc.${c}`);
    const ctOrder = [...groupCols.map((c) => `ct.${c}`), 'ct.amount DESC'].join(', ');
    finalQuery = `, ct AS (
  SELECT
    ${groupColsSelect(ctSelect)}
    c.cost_category,
    c.cost_type,
    SUM(rc.units * c.per_unit) AS amount,
    SUM(rc.units) AS units_with_cost_type
  FROM receipt_costs rc
  JOIN selected s ON s.batch_key = rc.batch_key AND ${nullSafeJoin(nonBatchCols, 's', 'rc')}
  JOIN cost_lines_categorized c ON c.transaction_id = rc.transaction_id
  GROUP BY ${[...ctSelect, 'c.cost_category', 'c.cost_type'].join(', ')}
)
SELECT
  ${groupColsSelect(groupCols.map((c) => `ct.${c}`))}
  ct.cost_category,
  ct.cost_type,
  ROUND(ct.amount, 2) AS amount,
  a.units_received,
  ct.units_with_cost_type,
  ${perUnit('ct.amount', 'a.units_received')} AS per_unit
FROM ct
JOIN agg a ON ${nullSafeJoin(groupCols, 'a', 'ct')}
ORDER BY ${ctOrder}
LIMIT ${limit}`;
  } else {
    const componentCols = COMPONENTS.map((c) => `  ${perUnit(`a.${c}_amt`, 'a.units_received')} AS ${c}_per_unit,`).join('\n');
    const latestComponentCols = COMPONENTS.map((c) => `  ${perUnit(`l.${c}_amt`, 'l.units')} AS latest_${c}_per_unit,`).join('\n');
    const sortExpr: Record<(typeof SORT_FIELDS)[number], string> = {
      total_landed_amount: 'total_landed_amount',
      total_landed_per_unit: 'total_landed_per_unit',
      units_received: 'units_received',
      last_receipt_date: 'last_receipt_date',
      latest_batch_date: 'latest_batch_date',
      freight_per_unit: 'freight_per_unit',
      customs_duty_per_unit: 'customs_duty_per_unit',
      group: groupCols.length ? groupCols.join(', ') : 'total_landed_amount',
    };
    const orderBy = sort.field === 'group'
      ? `${groupCols.map((c) => `${c} ${direction}`).join(', ') || 'total_landed_amount DESC'}`
      : `${sortExpr[sort.field ?? 'total_landed_amount']} ${direction} NULLS LAST`;

    finalQuery = `SELECT
  ${groupColsSelect(groupCols.map((c) => `a.${c}`))}
  a.batches_count,
  a.receipts_count,
  a.units_received,
  a.units_missing_cost,
${componentCols}
  ${perUnit('a.purchase_price_amt + a.assembled_cost_amt', 'a.units_received')} AS product_cost_per_unit,
  ${perUnit('a.total_amt', 'a.units_received')} AS total_landed_per_unit,
  ROUND(a.total_amt, 2) AS total_landed_amount,
  CAST(a.first_receipt_date AS VARCHAR) AS first_receipt_date,
  CAST(a.last_receipt_date AS VARCHAR) AS last_receipt_date,
  l.batch_key AS latest_batch_key,
  l.batch_name AS latest_batch_name,
  l.batch_ref_number AS latest_batch_ref,
  CAST(l.batch_date AS VARCHAR) AS latest_batch_date,
  l.units AS latest_batch_units,
${latestComponentCols}
  ${perUnit('l.total_amt', 'l.units')} AS latest_total_landed_per_unit,
  a.other_cost_types
FROM agg a
LEFT JOIN latest l ON ${nullSafeJoin(groupCols, 'a', 'l')}
ORDER BY ${orderBy}
LIMIT ${limit}`;
  }

  const sql = renderSqlTemplate(template, {
    company_ids_array: sqlBigintArrayExpr(companyIds),
    start_date: sqlStringLiteral(startDate),
    end_date: sqlStringLiteral(endDate),
    date_basis: sqlStringLiteral(filters.date_basis ?? 'transaction_date'),
    exclude_adjustments: filters.exclude_adjustments === false ? 'FALSE' : 'TRUE',
    exclude_zero_cost: filters.exclude_zero_cost === false ? 'FALSE' : 'TRUE',
    skus_array: sqlVarcharArrayExpr(filters.sku),
    inventory_ids_array: sqlBigintArrayExpr(filters.inventory_id),
    brands_array: sqlVarcharArrayExpr(filters.brand),
    product_families_array: sqlVarcharArrayExpr(filters.product_family),
    child_asins_array: sqlVarcharArrayExpr(filters.child_asin),
    parent_asins_array: sqlVarcharArrayExpr(filters.parent_asin),
    vendors_array: sqlVarcharArrayExpr(filters.vendor),
    marketplaces_array: sqlVarcharArrayExpr(filters.marketplace),
    countries_array: sqlVarcharArrayExpr(filters.country),
    revenue_abcd_classes_array: sqlVarcharArrayExpr(filters.revenue_abcd_class),
    pareto_abc_classes_array: sqlVarcharArrayExpr(filters.pareto_abc_class),
    destination_warehouses_array: sqlVarcharArrayExpr(destinationWarehouses),
    origin_warehouses_array: sqlVarcharArrayExpr(filters.origin_warehouse),
    io_batch_ids_array: sqlBigintArrayExpr(filters.io_batch_id),
    category_case: landedCostCategorySql('cl.cost_type'),
    group_cols_select: groupColsSelect(nonBatchCols),
    agg_cols_select: groupColsSelect(groupCols),
    batch_group_by: [...nonBatchCols, 'batch_key'].join(', '),
    partition_clause: groupCols.length ? `PARTITION BY ${groupCols.map((c) => `b.${c}`).join(', ')}` : '',
    agg_group_by: groupCols.length ? groupCols.join(', ') : '()',
    batch_limit: String(batchLimit),
    final_query: finalQuery,
  });

  return { sql, startDate, endDate, batchMode, batchLimit, groupCols, detailLevel, limit };
}

export function registerCogsAnalyzeLandedCostComponentsTool(registry: ToolRegistry): void {
  const toolJsonPath = path.join(__dirname, 'tool.json');
  let specJson: ToolSpecJson | undefined;
  try {
    if (fs.existsSync(toolJsonPath)) {
      specJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf-8')) as ToolSpecJson;
    }
  } catch {
    specJson = undefined;
  }

  registry.register({
    name: specJson?.name ?? 'cogs_analyze_landed_cost_components',
    description: specJson?.description ?? 'Landed cost per unit split by cost category for stock received into warehouses.',
    inputSchema,
    outputSchema: specJson?.outputSchema ?? {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'object', additionalProperties: true } },
        meta: { type: 'object', additionalProperties: true },
      },
      required: ['items'],
    },
    isConsequential: specJson?.isConsequential ?? false,
    specJson,
    execute: async (rawInput: unknown, context: ToolExecutionContext) => {
      const input = inputSchema.parse(rawInput);
      const limit = input.query.limit ?? 1000;
      const allowedCompanyIds = await getAllowedCompanyIds(input.query.filters.company_id, context);
      if (allowedCompanyIds.length === 0) {
        return {
          items: [],
          meta: {
            error: 'No permitted companies. Requires finance or inventory management permission.',
            row_count: 0,
            limit,
          },
        };
      }

      const template = await loadTextFile(path.join(__dirname, 'query.sql'));
      const built = buildLandedCostComponentsSql(template, input, allowedCompanyIds);

      const result = await runAthenaQuery({
        query: built.sql,
        database: config.athena.database,
        workGroup: config.athena.workgroup,
        outputLocation: config.athena.outputLocation,
        maxRows: limit,
      });
      const rows = result.rows ?? [];

      return {
        items: rows,
        meta: {
          query: {
            filters: { ...input.query.filters, company_id: allowedCompanyIds },
            window: { start_date: built.startDate, end_date: built.endDate, date_basis: input.query.filters.date_basis },
            group_by: built.groupCols,
            batch_mode: built.batchMode,
            batches_per_group: built.batchMode === 'all' ? 'all' : built.batchLimit,
            detail_level: built.detailLevel,
          },
          currency_note: "Amounts are in each company's main (base) currency.",
          cost_category_rules: LANDED_COST_CATEGORY_RULES.map((r) => ({ category: r.category, matches: r.pattern })),
          row_count: rows.length,
          limit,
          truncated: rows.length >= limit,
        },
      };
    },
  });
}
