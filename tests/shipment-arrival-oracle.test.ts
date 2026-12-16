import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fcRegionCteSql } from '../src/tools/athena_tools/tools/supply_chain/_fc_region';
import {
  buildSkuInventoryIdsSql,
  buildTemplateData,
  inputSchema,
} from '../src/tools/athena_tools/tools/supply_chain/shipment_arrival_oracle/register';
import { renderSqlTemplate } from '../src/tools/athena_tools/runtime/render-sql';

const toolDir = path.join(process.cwd(), 'src/tools/athena_tools/tools/supply_chain/shipment_arrival_oracle');
const render = (file: string, args: Record<string, unknown>) => {
  const input = inputSchema.parse(args);
  return renderSqlTemplate(
    fs.readFileSync(path.join(toolDir, file), 'utf8'),
    buildTemplateData(input, fcRegionCteSql(new Map())),
  );
};

test('shipment SQL stops days_in_transit at arrival and falls back to lane-history ETAs', () => {
  const sql = render('query.sql', { company_id: 106 });
  assert.doesNotMatch(sql, /\{\{/);
  assert.match(sql, /COALESCE\(CAST\(s\.arrived_at AS DATE\), CURRENT_DATE\)\) AS days_in_transit/);
  assert.match(sql, /DATE_ADD\('day', -365, CURRENT_DATE\)/);
  assert.match(sql, /HAVING COUNT\(\*\) >= 5/);
  assert.match(sql, /COALESCE\(e\.p80_eta, DATE_ADD\('day', e\.lane_p80_days, e\.shipped_date\)\) AS p80_eta/);
  assert.match(sql, /AND s\.arrived_at IS NULL\n/);
});

test('delay, overdue and transit filters use the computed columns', () => {
  const sql = render('query.sql', {
    company_id: 106,
    delay_threshold_days: 3,
    min_days_in_transit: 30,
    signal: ['Delayed', 'Overdue'],
    eta_before: '2026-12-31',
    sort_field: 'days_in_transit',
  });
  assert.match(sql, /s\.delay_days >= 3/);
  assert.match(sql, /s\.days_in_transit >= 30/);
  assert.match(sql, /\(\(s\.delay_days > 0\) OR \(s\.is_overdue = TRUE\)\)/);
  assert.match(sql, /COALESCE\(s\.tracked_eta, s\.p80_eta\) <= DATE '2026-12-31'/);
  assert.match(sql, /ORDER BY s\.days_in_transit DESC NULLS LAST/);
});

test('route SQL measures transit on received shipments only', () => {
  const sql = render('query-routes.sql', { company_id: 106, aggregate_by_route: true });
  assert.doesNotMatch(sql, /\{\{/);
  assert.doesNotMatch(sql, /COALESCE\(CAST\(s\.arrived_at AS DATE\), CURRENT_DATE\)/);
  assert.match(sql, /CASE WHEN s\.arrived_at IS NOT NULL AND s\.total_items_received > 0 THEN DATE_DIFF/);
  assert.match(sql, /AS p95_days_in_transit/);
  assert.match(sql, /AS oldest_in_transit_days/);
});

test('cancelled shipments are excluded; route mode keeps closed ones for lane stats', () => {
  const shipments = render('query.sql', { company_id: 106 });
  assert.match(shipments, /COALESCE\(s\.document_status_code, -1\) NOT IN \(8, 9, 10, 11\)/);
  assert.match(shipments, /UPPER\(COALESCE\(amazon_status, ''\)\) NOT IN \('CANCELLED', 'DELETED', 'ERROR', 'ABANDONED'\)/);
  assert.match(shipments, /UPPER\(COALESCE\(s\.amazon_status, ''\)\) NOT IN \('CLOSED', 'CANCELLED', 'DELETED', 'ERROR', 'ABANDONED'\)/);
  const routes = render('query-routes.sql', { company_id: 106, aggregate_by_route: true });
  assert.match(routes, /NOT IN \(9, 10, 11\)/);
  assert.doesNotMatch(routes, /NOT IN \(8, 9, 10, 11\)/);
});

test('terminal shipments found through search are never delayed, overdue or urgent', () => {
  const sql = render('query.sql', { company_id: 106, search: 'FBA18BD74ZMN' });
  assert.match(sql, /AS is_terminal/);
  assert.match(sql, /WHEN s\.is_terminal THEN NULL\n\s+WHEN s\.tracked_eta/);
  assert.match(sql, /WHEN s\.is_terminal THEN FALSE/);
  // terminal check comes before the ghost-shipment rule
  assert.ok(sql.indexOf('WHEN s.is_terminal THEN 0') < sql.indexOf('THEN 100'));
});

test('sku filter matches shipment lines by the inventory ids resolved from the lakehouse', () => {
  const input = inputSchema.parse({ company_id: 106, sku: ['SIV-5SU-MFHMP-001-ISDWM', " O'Brien "] });
  const lookup = buildSkuInventoryIdsSql(106, ['SIV-5SU-MFHMP-001-ISDWM', "O'Brien"]);
  assert.match(lookup, /FROM lh_marts\.sku_dimensions/);
  assert.doesNotMatch(lookup, /etl\.|toInt64/);
  assert.match(lookup, /company_id = 106 AND sku IN \('SIV-5SU-MFHMP-001-ISDWM', 'O''Brien'\)/);

  const resolved = String(buildTemplateData(input, '', [8912, 9124]).sku_filter);
  assert.match(resolved, /isi\.original_inventory_id IN \(8912, 9124\) OR isi\.destination_inventory_id IN \(8912, 9124\)/);
  assert.doesNotMatch(resolved, /app_products/);
  // No inventory item for the SKUs: match nothing rather than everything.
  assert.match(String(buildTemplateData(input, '', []).sku_filter), /IN \(NULL\)/);
  // Lookup unavailable: the Iceberg product join is the fallback.
  assert.match(String(buildTemplateData(input, '', undefined).sku_filter), /app_products/);
});

test('ETAs fall back to destination-warehouse history when the lane has none', () => {
  const sql = render('query.sql', { company_id: 106 });
  assert.match(sql, /dest_by_region AS \(/);
  assert.match(sql, /WHEN dr\.p80_days IS NOT NULL THEN 'destination_history_region'/);
  assert.match(sql, /COALESCE\(lr\.p80_days, lp\.p80_days, dr\.p80_days, da\.p80_days\) AS lane_p80_days/);
});
