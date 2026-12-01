import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runClickHouseQuery } from '../../../../../clients/clickhouse';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { sqlStringLiteral } from '../../brand_analytics/_clickhouse';
import { getAllowedInventoryValuationCompanyIds } from '../../inventory_valuation/common';
import { FC_REGIONS } from '../_fc_region';

export const GROUP_BY_FIELDS = [
  'region',
  'fulfillment_center',
  'state',
  'country',
  'sku',
  'asin',
  'fnsku',
  'disposition',
  'date',
  'seller_id',
] as const;
type GroupByField = (typeof GROUP_BY_FIELDS)[number];

const SORT_FIELDS = [
  'ending_balance',
  'starting_balance',
  'in_transit_between_warehouses',
  'receipts',
  'customer_shipments',
  'customer_returns',
  'lost',
  'damaged',
  'disposed',
  'sku_count',
  'fulfillment_center_count',
  'first_date',
] as const;

const NUMERIC_FIELDS = [
  'starting_balance',
  'ending_balance',
  'in_transit_between_warehouses',
  'receipts',
  'customer_shipments',
  'customer_returns',
  'vendor_returns',
  'warehouse_transfer_in_out',
  'found',
  'lost',
  'damaged',
  'disposed',
  'other_events',
  'unknown_events',
  'sku_count',
  'fulfillment_center_count',
] as const;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
const stringList = z.array(z.string()).optional();

export const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    date_from: isoDate.optional(),
    date_to: isoDate.optional(),
    group_by: z.array(z.enum(GROUP_BY_FIELDS)).default(['region']).optional(),
    region: z.array(z.enum(FC_REGIONS)).optional(),
    fulfillment_center: stringList,
    country: stringList,
    sku: stringList,
    asin: stringList,
    fnsku: stringList,
    disposition: stringList,
    sort_field: z.enum(SORT_FIELDS).default('ending_balance').optional(),
    sort_direction: z.enum(['asc', 'desc']).default('desc').optional(),
    limit: z.coerce.number().int().min(1).max(5000).default(200).optional(),
  })
  .strict();

export type Input = z.infer<typeof inputSchema>;

const DIMENSIONS: Record<GroupByField, { expression: string; alias: string }> = {
  region: { expression: 'f.fc_region', alias: 'region' },
  fulfillment_center: { expression: 'f.fulfillment_center', alias: 'fulfillment_center' },
  state: { expression: 'f.fc_state', alias: 'state' },
  country: { expression: 'f.fc_country_code', alias: 'country' },
  sku: { expression: 'f.msku', alias: 'sku' },
  asin: { expression: 'f.asin', alias: 'asin' },
  fnsku: { expression: 'f.fnsku', alias: 'fnsku' },
  disposition: { expression: 'f.disposition', alias: 'disposition' },
  date: { expression: 'toString(f.business_date)', alias: 'date' },
  seller_id: { expression: 'f.seller_id', alias: 'seller_id' },
};

const DEFAULT_RANGE_DAYS = 7;
const MAX_RANGE_DAYS = 366;

function addDays(isoDay: string, days: number): string {
  const d = new Date(`${isoDay}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function resolveDateRange(
  input: Pick<Input, 'date_from' | 'date_to'>,
  today: string = new Date().toISOString().slice(0, 10),
): { dateFrom: string; dateTo: string } {
  const dateTo = input.date_to ?? today;
  const dateFrom = input.date_from ?? addDays(dateTo, -(DEFAULT_RANGE_DAYS - 1));
  if (dateFrom > dateTo) throw new Error(`date_from (${dateFrom}) must be on or before date_to (${dateTo}).`);
  if (addDays(dateFrom, MAX_RANGE_DAYS) < dateTo) {
    throw new Error(`Date range is limited to ${MAX_RANGE_DAYS} days.`);
  }
  return { dateFrom, dateTo };
}

function cleanList(values: string[] | undefined, upper = false): string[] {
  return (values ?? [])
    .map((v) => v.trim())
    .filter((v) => v.length > 0)
    .map((v) => (upper ? v.toUpperCase() : v));
}

function inFilter(expression: string, values: string[]): string {
  return values.length === 0 ? '1=1' : `${expression} IN (${values.map(sqlStringLiteral).join(', ')})`;
}

export function buildTemplateData(
  input: Input,
  range: { dateFrom: string; dateTo: string },
): Record<string, string | number> {
  const groupBy = [...new Set<GroupByField>(input.group_by ?? ['region'])];
  const dims = groupBy.map((g) => DIMENSIONS[g]);
  const withTitle = groupBy.some((g) => g === 'sku' || g === 'fnsku' || g === 'asin');

  const selectParts = dims.map((d) => `${d.expression} AS ${d.alias}`);
  if (withTitle) selectParts.push('any(f.title) AS title');

  const sortField = input.sort_field ?? 'ending_balance';
  const sortDirection = (input.sort_direction ?? 'desc').toUpperCase();
  const tieBreak = dims.map((d) => d.alias);

  return {
    company_id: Math.trunc(input.company_id),
    date_from: `toDate(${sqlStringLiteral(range.dateFrom)})`,
    date_to: `toDate(${sqlStringLiteral(range.dateTo)})`,
    sku_filter: inFilter('msku', cleanList(input.sku)),
    asin_filter: inFilter('upper(asin)', cleanList(input.asin, true)),
    fnsku_filter: inFilter('upper(fnsku)', cleanList(input.fnsku, true)),
    // disposition and fulfillment_center are stored upper-cased and trimmed.
    disposition_filter: inFilter('disposition', cleanList(input.disposition, true)),
    fc_filter: inFilter('fulfillment_center', cleanList(input.fulfillment_center, true)),
    region_filter: inFilter('fc_region', input.region ?? []),
    country_filter: inFilter('upper(ifNull(fc_country_code, \'\'))', cleanList(input.country, true)),
    per_day: groupBy.includes('date') ? '1' : '0',
    select_dimensions: selectParts.length > 0 ? `${selectParts.join(',\n  ')},` : '',
    group_by_clause: dims.length > 0 ? `GROUP BY ${dims.map((d) => d.expression).join(', ')}` : '',
    order_by: [`${sortField} ${sortDirection} NULLS LAST`, ...tieBreak].join(', '),
    limit: input.limit ?? 200,
  };
}

function normalizeRow(row: Record<string, string | null>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const field of NUMERIC_FIELDS) {
    if (field in out) out[field] = out[field] === null ? null : Number(out[field]);
  }
  if (typeof out.starting_balance === 'number' && typeof out.ending_balance === 'number') {
    out.net_change = out.ending_balance - out.starting_balance;
  }
  return out;
}

async function runLedgerQuery(sql: string) {
  const result = await runClickHouseQuery({ query: sql, timeoutMs: 60_000 });
  return (result.rows ?? []).map((row) => normalizeRow(row as Record<string, string | null>));
}

export function registerSupplyChainAnalyzeFbaInventoryLedgerTool(registry: ToolRegistry): void {
  const specPath = path.join(__dirname, 'tool.json');
  const specJson = JSON.parse(fs.readFileSync(specPath, 'utf-8')) as ToolSpecJson;

  registry.register({
    name: specJson.name,
    description: specJson.description,
    isConsequential: false,
    inputSchema,
    outputSchema: specJson.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args: unknown, context: ToolExecutionContext) => {
      const input = inputSchema.parse(args);
      const { allowedCompanyIds } = await getAllowedInventoryValuationCompanyIds([input.company_id], context);
      if (allowedCompanyIds.length === 0) {
        return {
          items: [],
          meta: {
            company_id: input.company_id,
            message: `Permission denied: no access to company_id=${input.company_id}. Requires view:quicksight_group.inventory_management_new OR view:quicksight_group.finance-new.`,
            row_count: 0,
          },
        };
      }

      const range = resolveDateRange(input);
      const groupBy = [...new Set<GroupByField>(input.group_by ?? ['region'])];
      const template = await loadTextFile(path.join(__dirname, 'query.sql'));
      const limit = input.limit ?? 200;

      const items = await runLedgerQuery(renderSqlTemplate(template, buildTemplateData(input, range)));

      // When stock lands in 'Unknown', name the FCs so the FC dictionary can be completed.
      let unmappedFulfillmentCenters: Array<Record<string, unknown>> | undefined;
      const hasUnknown = groupBy.includes('region') && items.some((r) => r.region === 'Unknown');
      if (hasUnknown && !groupBy.includes('fulfillment_center')) {
        const unknownInput: Input = {
          ...input,
          group_by: ['fulfillment_center'],
          region: ['Unknown'],
          sort_field: 'ending_balance',
          sort_direction: 'desc',
          limit: 20,
        };
        const unknownRows = await runLedgerQuery(renderSqlTemplate(template, buildTemplateData(unknownInput, range)));
        unmappedFulfillmentCenters = unknownRows.map((r) => ({
          fulfillment_center: r.fulfillment_center,
          ending_balance: r.ending_balance,
        }));
      }

      return {
        items,
        meta: {
          company_id: input.company_id,
          date_from: range.dateFrom,
          date_to: range.dateTo,
          group_by: groupBy,
          filters: {
            region: input.region,
            fulfillment_center: input.fulfillment_center,
            country: input.country,
            sku: input.sku,
            asin: input.asin,
            fnsku: input.fnsku,
            disposition: input.disposition,
          },
          balance_rule:
            groupBy.includes('date')
              ? 'Per-day rows: starting/ending balance are that day\'s values.'
              : 'starting_balance = first available day in range, ending_balance and in_transit_between_warehouses = last available day (per seller); event columns are summed over the range.',
          region_rule:
            'Region from the FC\'s US state in the NeonPanel Amazon FC dictionary. West: WA OR CA NV AZ UT ID MT WY CO NM AK HI; Central: ND SD NE KS OK TX MN IA MO AR LA WI IL; East: other US states; Non-US: FC in another marketplace; Unknown: FC not in the dictionary.',
          ...(unmappedFulfillmentCenters ? { unmapped_fulfillment_centers: unmappedFulfillmentCenters } : {}),
          row_count: items.length,
          limit,
        },
      };
    },
  });
}
