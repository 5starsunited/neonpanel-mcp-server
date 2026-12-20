import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { landedCostCategory, landedCostCategorySql } from '../src/lib/landed-cost-categories';
import {
  buildLandedCostComponentsSql,
  inputSchema,
} from '../src/tools/athena_tools/tools/cogs/analyze_landed_cost_components/register';
import { apiPageForDescending, summarizeLandedCost, toDescendingPage } from '../src/tools/landed-cost-rest';

const cogsRoot = path.join(process.cwd(), 'src/tools/athena_tools/tools/cogs');
const read = (rel: string) => fs.readFileSync(path.join(cogsRoot, rel), 'utf8');
const template = read('analyze_landed_cost_components/query.sql');

const build = (query: Record<string, unknown>) =>
  buildLandedCostComponentsSql(template, inputSchema.parse({ query }), [106], new Date('2026-12-19T12:00:00Z'));

test('cost types seen in NeonPanel map to the expected categories', () => {
  const cases: Array<[string, string]> = [
    ['Purchase Price', 'purchase_price'],
    ['Assembled Cost', 'assembled_cost'],
    ['Freight Cost by Volume (Landed Cost)', 'freight'],
    ['Freight Cost by Weight (Landed Cost)', 'freight'],
    ['V  Shipping Freight (Landed Cost)', 'freight'],
    ['Customs Duty', 'customs_duty'],
    ['Duties & Tariffs (Landed Cost)', 'customs_duty'],
    ['Inspections', 'inspection'],
    ['FBA Inbound and 3PL', 'fba_inbound_3pl'],
    ['Labels', 'packing_labeling'],
    ['Something New', 'other'],
    ['', 'other'],
  ];
  for (const [type, category] of cases) assert.equal(landedCostCategory(type), category, type);
});

test('SQL category CASE uses the same rules, normalized the same way', () => {
  const sql = landedCostCategorySql('cl.cost_type');
  assert.match(sql, /regexp_replace\(trim\(COALESCE\(cl\.cost_type, ''\)\), '\\s\+', ' '\)/);
  assert.match(sql, /THEN 'freight'/);
  assert.match(sql, /ELSE 'other'/);
});

test('default call: FBA warehouse x SKU, 12-month window, all orders, latest columns', () => {
  const built = build({ filters: { company_id: [106], destination_warehouse: ['Amazon FBA US'] } });
  assert.doesNotMatch(built.sql, /\{\{/);
  assert.equal(built.startDate, '2025-12-19');
  assert.equal(built.endDate, '2026-12-19');
  assert.deepEqual(built.groupCols, ['destination_warehouse', 'sku']);
  assert.match(built.sql, /PARTITION BY b\.destination_warehouse, b\.sku ORDER BY b\.batch_date DESC/);
  assert.match(built.sql, /batch_rank <= 1000000/);
  assert.match(built.sql, /AS latest_total_landed_per_unit/);
  assert.match(built.sql, /AS freight_per_unit/);
  assert.match(built.sql, /ROUND\(\(a\.purchase_price_amt \+ a\.assembled_cost_amt\) \/ NULLIF\(a\.units_received, 0\), 4\) AS product_cost_per_unit/);
  assert.match(built.sql, /a\.destination_warehouse IS NOT DISTINCT FROM l\.destination_warehouse AND a\.sku IS NOT DISTINCT FROM l\.sku/);
  assert.match(built.sql, /CAST\(ARRAY\['Amazon FBA US'\] AS ARRAY\(VARCHAR\)\) AS destination_warehouses/);
  // receipts only, never sales
  assert.match(built.sql, /ft\.quantity > 0\s+AND ft\.document_type <> 'Invoice'/);
});

test('batch_mode latest / latest_n limit orders per group', () => {
  assert.match(build({ filters: { company_id: [106] }, batch_mode: 'latest' }).sql, /batch_rank <= 1\n/);
  assert.match(build({ filters: { company_id: [106] }, batch_mode: 'latest_n', latest_n: 4 }).sql, /batch_rank <= 4\n/);
});

test('revenue ABCD and Pareto filters are applied', () => {
  const { sql } = build({ filters: { company_id: [106], revenue_abcd_class: ['A', 'B'], pareto_abc_class: ['A'] } });
  assert.match(sql, /CAST\(ARRAY\['A','B'\] AS ARRAY\(VARCHAR\)\) AS revenue_abcd_classes/);
  assert.match(sql, /contains\(p\.revenue_abcd_classes, upper\(ft\.revenue_abcd_class\)\)/);
  assert.match(sql, /contains\(p\.pareto_abc_classes, upper\(ft\.pareto_abc_class\)\)/);
});

test('empty group_by gives one total row', () => {
  const { sql } = build({ filters: { company_id: [106] }, aggregation: { group_by: [] } });
  assert.match(sql, /GROUP BY \(\)/);
  assert.match(sql, /LEFT JOIN latest l ON TRUE/);
  assert.match(sql, /OVER \( ORDER BY b\.batch_date DESC/);
});

test('grouping by batch does not select batch_key twice', () => {
  const { sql } = build({ filters: { company_id: [106] }, aggregation: { group_by: ['sku', 'batch'] } });
  const batchLevel = sql.slice(sql.indexOf('batch_level AS ('), sql.indexOf('ranked AS ('));
  assert.equal(batchLevel.match(/^\s+batch_key,$/gm)?.length, 1);
  assert.match(batchLevel, /GROUP BY sku, batch_key/);
  const agg = sql.slice(sql.indexOf('agg AS ('), sql.indexOf('latest AS ('));
  assert.match(agg, /sku, batch_key,\n\s+COUNT\(\*\) AS batches_count/);
});

test('warehouse alias and month map to real columns', () => {
  const built = build({ filters: { company_id: [106], warehouse: ['Amazon FBA CA'] }, aggregation: { group_by: ['warehouse', 'month'] } });
  assert.deepEqual(built.groupCols, ['destination_warehouse', 'receipt_month']);
  assert.match(built.sql, /ARRAY\['Amazon FBA CA'\] AS ARRAY\(VARCHAR\)\) AS destination_warehouses/);
});

test('cost_type detail level lists raw types per group', () => {
  const { sql } = build({ filters: { company_id: [106] }, detail_level: 'cost_type' });
  assert.match(sql, /, ct AS \(/);
  assert.match(sql, /JOIN selected s ON s\.batch_key = rc\.batch_key AND s\.destination_warehouse IS NOT DISTINCT FROM rc\.destination_warehouse/);
  assert.match(sql, /GROUP BY rc\.destination_warehouse, rc\.sku, c\.cost_category, c\.cost_type/);
  assert.doesNotMatch(sql, /\{\{/);
});

test('tool.json filters match the Zod schema', () => {
  const spec = JSON.parse(read('analyze_landed_cost_components/tool.json'));
  const jsonKeys = Object.keys(spec.inputSchema.properties.query.properties.filters.properties).sort();
  const zodKeys = Object.keys(inputSchema.shape.query.shape.filters.shape).sort();
  assert.deepEqual(jsonKeys, zodKeys);
});

test('ABCD filter is exposed on the FIFO-based COGS tools', () => {
  for (const tool of ['list_fifo_transactions', 'export_unit_costs', 'list_lost_batches']) {
    const spec = JSON.parse(read(`${tool}/tool.json`));
    const filters = spec.inputSchema.properties.query.properties.filters.properties;
    assert.deepEqual(filters.revenue_abcd_class.items.enum, ['A', 'B', 'C', 'D'], tool);
    assert.deepEqual(filters.pareto_abc_class.items.enum, ['A', 'B', 'C'], tool);
    assert.match(read(`${tool}/register.ts`), /revenue_abcd_class: z\.array\(z\.enum\(\['A', 'B', 'C', 'D'\]\)\)/, tool);
    assert.match(read(`${tool}/query.sql`), /revenue_abcd_class/, tool);
  }
});

test('export_unit_costs queries only permitted companies', () => {
  const reg = read('export_unit_costs/register.ts');
  assert.match(reg, /company_id_list: allowedCompanyIds\.join/);
  assert.doesNotMatch(reg, /company_id_list: filters\.company_id/);
});

const batch = (id: number, units: number, lines: Array<[string, number, string?]>) => ({
  batch: { id, type: 'FbaInboundShipment' },
  quantity: units,
  amount: lines.reduce((s, l) => s + l[1], 0),
  details: lines.map(([type, amount, date]) => ({ type, amount, quantity: units, document: { date: date ?? null } })),
});

test('REST: descending pages read from the end and reverse', () => {
  assert.equal(apiPageForDescending(1, 7), 7);
  assert.equal(apiPageForDescending(7, 7), 1);
  assert.equal(apiPageForDescending(9, 7), 1);
  const page = toDescendingPage({ last_page: 7, data: [batch(1, 10, []), batch(2, 10, [])] }, 1);
  assert.deepEqual(page.data?.map((b) => b.batch?.id), [2, 1]);
});

test('REST: summary totals per category, latest batch, po_date for null batch.date', () => {
  const summary = summarizeLandedCost([
    batch(1, 100, [['Purchase Price', 400, '2025-09-07'], ['Freight Cost by Volume (Landed Cost)', 100], ['FBA Inbound and 3PL', 5]]),
    batch(2, 100, [['Purchase Price', 440, '2025-10-07'], ['V  Shipping Freight (Landed Cost)', 120]]),
  ]);
  assert.equal(summary.units, 200);
  assert.equal(summary.total_amount, 1065);
  assert.equal(summary.total_per_unit, 5.325);
  const freight = summary.by_category.find((r) => r.cost_category === 'freight');
  assert.equal(freight?.amount, 220);
  assert.equal(freight?.per_unit, 1.1);
  assert.equal(summary.latest_batch?.batch?.id, 2);
  assert.equal(summary.latest_batch?.batch?.po_date, '2025-10-07');
  assert.equal(summary.latest_batch?.total_per_unit, 5.6);
});
