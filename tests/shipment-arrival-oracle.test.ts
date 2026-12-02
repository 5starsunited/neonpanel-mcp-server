import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fcRegionCteSql } from '../src/tools/athena_tools/tools/supply_chain/_fc_region';
import {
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
  assert.match(shipments, /UPPER\(COALESCE\(amazon_status, ''\)\) NOT IN \('CANCELLED', 'DELETED', 'ERROR'\)/);
  const routes = render('query-routes.sql', { company_id: 106, aggregate_by_route: true });
  assert.match(routes, /NOT IN \(9, 10, 11\)/);
  assert.doesNotMatch(routes, /NOT IN \(8, 9, 10, 11\)/);
});
