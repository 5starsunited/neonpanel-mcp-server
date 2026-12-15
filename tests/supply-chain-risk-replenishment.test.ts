import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildOrderByClause, projectRiskItems } from '../src/tools/athena_tools/tools/supply_chain/list_stock_replenishment_risk_items/register';

const root = path.join(process.cwd(), 'src/tools/athena_tools/tools/supply_chain');
const read = (tool: string, file: string) => fs.readFileSync(path.join(root, tool, file), 'utf8');

test('stock risk tool reads the lakehouse planning snapshot, not a stale copy', () => {
  const register = read('list_stock_replenishment_risk_items', 'register.ts');
  const sql = read('list_stock_replenishment_risk_items', 'query.sql');
  assert.match(register, /runLakehouseQuery/);
  assert.doesNotMatch(register, /runClickHouseQuery/);
  assert.match(sql, /FROM lh_marts\.inventory_planning_core AS pil/);
  assert.match(sql, /contains\(p\.company_ids, CAST\(pil\.company_id AS bigint\)\)/);
  assert.doesNotMatch(sql, /inventory_planning_snapshot_iceberg|\{\{catalog\}\}|\bmultiIf\b|\barrayMap\b|\bJSONExtract/);
  assert.match(sql, /ORDER BY \{\{order_by_clause\}\}/);
});

test('stock risk SQL placeholders are all supplied by register.ts', () => {
  const register = read('list_stock_replenishment_risk_items', 'register.ts');
  const sql = read('list_stock_replenishment_risk_items', 'query.sql');
  const placeholders = [...new Set([...sql.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))];
  const missing = placeholders.filter((name) => !new RegExp(`\\b${name}:`).test(register));
  assert.deepEqual(missing, []);
});

test('stock risk sort maps to ORDER BY and falls back with a warning', () => {
  assert.equal(
    buildOrderByClause(undefined).clause,
    'stockout_risk_rank ASC, supply_buffer_risk_rank ASC, stockout_gap_days_p80 DESC',
  );
  const byVelocity = buildOrderByClause({ field: 'sales_velocity_30d', direction: 'desc' });
  assert.match(byVelocity.clause, /^sales_velocity_30d DESC NULLS LAST, stockout_risk_rank ASC/);
  assert.deepEqual(byVelocity.applied, { field: 'sales_velocity_30d', direction: 'desc' });
  assert.match(buildOrderByClause({ field: 'stockout_risk_tier' }).clause, /^stockout_risk_rank ASC NULLS LAST/);

  const bad = buildOrderByClause({ field: 'sales_velocity_30d; DROP TABLE x' });
  assert.equal(bad.clause, 'stockout_risk_rank ASC, supply_buffer_risk_rank ASC, stockout_gap_days_p80 DESC');
  assert.match(bad.warning ?? '', /not sortable/);
});

test('FBA replenishment takes revenue class from the snapshot and reports in-transit units', () => {
  const sql = read('list_fba_replenishment_candidates', 'query.sql');
  // The tool used its own cumulative 80/95/99% rule over the filtered rows; the company rule
  // (own revenue share vs company thresholds) lives in the snapshot.
  assert.doesNotMatch(sql, /sum\(velocity\.revenue_30d\) OVER/);
  assert.doesNotMatch(sql, /cumulative\)'|no revenue/);
  assert.doesNotMatch(sql, /coalesce\(velocity\.snapshot_revenue_abcd_class, 'D'\)/);
  assert.match(sql, /pil\.revenue_abcd_class AS snapshot_revenue_abcd_class/);
  assert.match(sql, /pil\.pareto_abc_class AS snapshot_pareto_abc_class/);
  assert.doesNotMatch(sql, /CAST\(NULL, 'Nullable\(Int64\)'\) AS fba_inbound/);
  assert.match(sql, /pil\.fba_quantity_in_transit/);
  assert.match(sql, /t\.fba_inbound_units AS fba_inbound/);
});

test('FBA replenishment: on hand excludes Amazon inbound; priority follows recommended units', () => {
  const sql = read('list_fba_replenishment_candidates', 'query.sql');
  assert.match(sql, /CAST\(truncate\(t\.fba_on_hand_units\) AS bigint\) AS fba_on_hand/);
  assert.match(sql, /CAST\(truncate\(t\.total_fba_position_units\) AS bigint\) AS fba_inventory_position/);
  assert.match(sql, /\* t\.sales_velocity - t\.total_fba_position_units > 0 THEN 'critical'/);
  assert.match(sql, /ELSE 'low'\n\s+END AS priority/);
  const register = read('list_fba_replenishment_candidates', 'register.ts');
  assert.match(register, /if \(hasTargets\) \{[^}]*planning_base = 'all';/);
});

test('FBA replenishment: items without FBA lead time keep the values ClickHouse gave them', () => {
  // ClickHouse greatest/least skipped NULL arguments; Trino returns NULL. Most items have no
  // FBA lead time / safety stock, so the coalesce keeps them at 0 days overdue, due today.
  const sql = read('list_fba_replenishment_candidates', 'query.sql');
  assert.match(sql, /coalesce\(greatest\(CAST\(0 AS bigint\), -\(t\.fba_days_of_supply - t\.target_coverage_days_int\)\), 0\)\)\s+AS shipment_overdue_days/);
  assert.match(sql, /coalesce\(greatest\(CAST\(0 AS bigint\), t\.fba_days_of_supply - t\.target_coverage_days_int\), 0\), current_date\)\)\s+AS shipment_due_date/);
});

test('stock risk simulates shipment arrivals individually and reports stockout gaps', () => {
  const sql = read('list_stock_replenishment_risk_items', 'query.sql');
  // p50_days in fba_shipments_json is the lane lead time from the ship date, not days left.
  assert.match(sql, /date_diff\('day', try_cast\(substr\(json_extract_scalar\(e\.x, '\$\.shipped'\), 1, 10\) AS date\), current_date\)/);
  // Keep the unit-weighted median for descriptive timing, but simulate every shipment separately.
  assert.match(sql, /t\.days_since_shipped <= greatest\(t\.p80, t\.p95\) AS is_fresh/);
  assert.match(sql, /running_units \* 2 >= fresh_units/);
  assert.match(sql, /AS inbound_overdue_units/);
  assert.match(sql, /array_agg\([\s\S]*?ORDER BY wait_days, ref/);
  assert.match(sql, /reduce\([\s\S]*?state\.stock - v\.weighted_velocity[\s\S]*?event\.qty/);
  assert.match(sql, /AS stockout_gap_days_p80/);
  assert.match(sql, /CAST\(NULL AS double\) AS days_of_supply_p80/);
  assert.doesNotMatch(sql, /ELSE \(v\.current_fba_stock \+ v\.inbound_units\) \/ v\.weighted_velocity END AS days_of_supply_p80/);
  assert.match(sql, /END - t\.days_since_shipped\) \+ p\.p80_arrival_buffer_days AS wait_days/);
  assert.match(sql, /warehouse_name IN \('transfer', 'transfer warehouse'\)/);
  assert.match(sql, /AS warehouse_transfer_stock/);
  // Critical velocity counts only units arriving strictly before each arrival day, so it agrees with the gap.
  assert.match(sql, /GROUP BY inventory_id, scenario, wait_days/);
  assert.match(sql, /ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING/);
  assert.doesNotMatch(sql, /ORDER BY w\.wait_days, w\.ref\s+ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW/);
});

test('arrival oracle: sku filter and prefix-only ref search', async () => {
  const { buildTemplateData, inputSchema } = await import(
    '../src/tools/athena_tools/tools/supply_chain/shipment_arrival_oracle/register'
  );
  const data = buildTemplateData(inputSchema.parse({ company_id: 106, search: 'SC', sku: ["5SU-MFC-SEAT'X"] }), '');
  assert.match(String(data.search_filter), /LOWER\(s\.ref_number\) LIKE LOWER\('SC%'\)/);
  assert.match(String(data.sku_filter), /ap\.sku IN \('5SU-MFC-SEAT''X'\)/);
  assert.equal(buildTemplateData(inputSchema.parse({ company_id: 106 }), '').sku_filter, '1=1');
});

test('stock risk select_fields returns only the requested columns and flags unknown ones', () => {
  const rows = [{ sku: 'A', stockout_gap_days_p80: 5.06, product_name: 'x', inbound_shipments_json: '[]' }];
  assert.deepEqual(projectRiskItems(rows, ['sku', 'stockout_gap_days_p80']).items, [{ sku: 'A', stockout_gap_days_p80: 5.06 }]);
  assert.deepEqual(projectRiskItems(rows, undefined).items, rows);
  const unknown = projectRiskItems(rows, ['sku', 'days_of_supply']);
  assert.deepEqual(unknown.items, [{ sku: 'A' }]);
  assert.match(unknown.warning ?? '', /not recognized: days_of_supply/);
});

test('stock risk tier filters apply on their own (one empty filter no longer passes every row)', () => {
  const sql = read('list_stock_replenishment_risk_items', 'query.sql');
  assert.match(sql, /WHERE \(cardinality\(p\.stockout_risk_filter\) = 0 AND cardinality\(p\.supply_buffer_risk_filter\) = 0\)/);
});
