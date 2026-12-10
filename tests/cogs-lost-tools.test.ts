import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const cogsRoot = path.join(process.cwd(), 'src/tools/athena_tools/tools/cogs');
const read = (rel: string) => fs.readFileSync(path.join(cogsRoot, rel), 'utf8');

const analyzeSql = read('analyze_fifo_cogs/query.sql');
const analyzeRegister = read('analyze_fifo_cogs/register.ts');
const lostSql = read('list_lost_batches/query.sql');
const lostRegister = read('list_lost_batches/register.ts');
const lostSpec = JSON.parse(read('list_lost_batches/tool.json'));

test('lost_cogs mode selects the same rows as units_missing_cost, whatever the batch linkage', () => {
  const lostCogsCase = analyzeRegister.match(/case 'lost_cogs':\s*return '([^']*(?:''[^']*)*)'/);
  assert.ok(lostCogsCase, 'lost_cogs case not found');
  assert.equal(lostCogsCase[1], 'COALESCE(ft.item_landed_cost, 0) = 0');
  assert.match(analyzeSql, /CASE WHEN COALESCE\(ft\.item_landed_cost, 0\) = 0 THEN -1 \* ft\.quantity ELSE 0 END AS units_missing_cost/);
});

test('lost_batches mode treats assembly-order stock as batched', () => {
  assert.match(analyzeRegister, /case 'lost_batches':\s*return 'ft\.io_batch_id IS NULL AND ft\.ao_batch_id IS NULL'/);
});

test('estimated_lost_cogs uses a company-wide reference cost, not only the group average', () => {
  assert.match(analyzeSql, /ref_cost_inventory AS \(/);
  assert.match(analyzeSql, /ref_cost_sku AS \(/);
  assert.match(analyzeSql, /base_with_estimate AS \(/);
  assert.match(analyzeSql, /AS units_missing_cost_unestimated/);
  // The reference CTEs must not be narrowed by date, marketplace or warehouse filters.
  const refCte = analyzeSql.slice(analyzeSql.indexOf('ref_cost_inventory AS ('), analyzeSql.indexOf('ref_cost_sku AS ('));
  assert.doesNotMatch(refCte, /start_date|marketplaces|warehouses/);
});

test('list_lost_batches values missing cost, not present cost', () => {
  assert.doesNotMatch(lostSql, /ft\.quantity \* ft\.item_landed_cost AS lost_amount_total/);
  assert.match(lostSql, /AS estimated_missing_cost/);
  assert.match(lostSql, /ROUND\(estimated_missing_cost, 2\) AS lost_amount_total/);
  assert.match(lostRegister, /ft\.io_batch_id IS NULL AND ft\.ao_batch_id IS NULL/);
});

test('list_lost_batches returns document info and totals over all matching rows', () => {
  for (const col of ['document_type', 'document_id', 'document_ref_number', 'io_batch_id', 'ao_batch_id']) {
    assert.match(lostSql, new RegExp(`^  ${col},$`, 'm'), `missing output column ${col}`);
  }
  assert.match(lostSql, /COUNT\(\*\) OVER \(\) AS total_rows/);
  assert.match(lostSql, /OFFSET \{\{offset\}\}/);
  assert.equal(lostSpec.inputSchema.properties.query.properties.limit.maximum, 10000);
  assert.ok(lostSpec.inputSchema.properties.query.properties.offset);
});

test('list_lost_batches queries only permitted companies and validates dates', () => {
  assert.match(lostRegister, /company_id_list: allowedCompanyIds\.join/);
  assert.doesNotMatch(lostRegister, /company_id_list: filters\.company_id/);
  assert.match(lostRegister, /regex\(\/\^\\d\{4\}-\\d\{2\}-\\d\{2\}\$\//);
});
