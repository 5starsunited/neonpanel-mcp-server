import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildOrderByClause } from '../src/tools/athena_tools/tools/supply_chain/list_stock_replenishment_risk_items/register';

const root = path.join(process.cwd(), 'src/tools/athena_tools/tools/supply_chain');
const read = (tool: string, file: string) => fs.readFileSync(path.join(root, tool, file), 'utf8');

test('stock risk tool reads the ClickHouse snapshot, not the stale Athena copy', () => {
  const register = read('list_stock_replenishment_risk_items', 'register.ts');
  const sql = read('list_stock_replenishment_risk_items', 'query.sql');
  assert.match(register, /runClickHouseQuery/);
  assert.doesNotMatch(register, /runAthenaQuery|config\.athena/);
  assert.match(sql, /FROM etl\.inventory_planning_snapshot AS pil/);
  assert.doesNotMatch(sql, /inventory_planning_snapshot_iceberg|\{\{catalog\}\}|\bUNNEST\b|\bcontains\s*\(|\bCARDINALITY\b/i);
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
    'stockout_risk_rank ASC, supply_buffer_risk_rank ASC, days_of_supply_p80 ASC',
  );
  const byVelocity = buildOrderByClause({ field: 'sales_velocity_30d', direction: 'desc' });
  assert.match(byVelocity.clause, /^sales_velocity_30d DESC NULLS LAST, stockout_risk_rank ASC/);
  assert.deepEqual(byVelocity.applied, { field: 'sales_velocity_30d', direction: 'desc' });
  assert.match(buildOrderByClause({ field: 'stockout_risk_tier' }).clause, /^stockout_risk_rank ASC NULLS LAST/);

  const bad = buildOrderByClause({ field: 'sales_velocity_30d; DROP TABLE x' });
  assert.equal(bad.clause, 'stockout_risk_rank ASC, supply_buffer_risk_rank ASC, days_of_supply_p80 ASC');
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
  assert.match(sql, /toInt64\(t\.fba_on_hand_units\) AS fba_on_hand/);
  assert.match(sql, /toInt64\(t\.total_fba_available_units\) AS fba_inventory_position/);
  assert.match(sql, /\* t\.sales_velocity - t\.total_fba_available_units > 0 THEN 'critical'/);
  assert.match(sql, /ELSE 'low'\n\s+END AS priority/);
  const register = read('list_fba_replenishment_candidates', 'register.ts');
  assert.match(register, /if \(hasTargets\) \{[^}]*planning_base = 'all';/);
});

test('stock risk days of supply count inbound arriving after days already in transit', () => {
  const sql = read('list_stock_replenishment_risk_items', 'query.sql');
  // p50_days in fba_shipments_json is the lane lead time from the ship date, not days left.
  assert.match(sql, /dateDiff\('day', toDateOrNull\(JSONExtractString\(x, 'shipped'\)\), today\(\)\)/);
  // units-weighted median wait over entries not yet past their p95 lead time
  assert.doesNotMatch(sql, /arrayMin\(/);
  assert.match(sql, /arrayFilter\(t -> t\.1 <= greatest\(t\.3, t\.4\), timed_entries\) AS fresh_entries/);
  assert.match(sql, /arrayCumSum\(arrayMap\(t -> t\.2, ia\.waits_p80\)\)/);
  assert.match(sql, /AS inbound_overdue_units/);
  assert.match(sql, /\(v\.current_fba_stock \+ v\.inbound_units\) \/ v\.weighted_velocity\) AS days_of_supply_p80/);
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

test('stock risk tier filters apply on their own (one empty filter no longer passes every row)', () => {
  const sql = read('list_stock_replenishment_risk_items', 'query.sql');
  assert.match(sql, /WHERE \(empty\(p\.stockout_risk_filter\) AND empty\(p\.supply_buffer_risk_filter\)\)/);
});
