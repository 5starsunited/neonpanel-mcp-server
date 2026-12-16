import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildFcRegionMap, fcRegionCteSql, FC_REGIONS_SQL } from '../src/tools/athena_tools/tools/supply_chain/_fc_region';
import {
  buildTemplateData,
  inputSchema,
  resolveDateRange,
} from '../src/tools/athena_tools/tools/supply_chain/analyze_fba_inventory_ledger/register';
import { renderSqlTemplate } from '../src/tools/athena_tools/runtime/render-sql';

const supplyChainRoot = path.join(process.cwd(), 'src/tools/athena_tools/tools/supply_chain');
const ledgerTemplate = () =>
  fs.readFileSync(path.join(supplyChainRoot, 'analyze_fba_inventory_ledger/query.sql'), 'utf8');

test('buildFcRegionMap takes regions from the FC region query rows', () => {
  const map = buildFcRegionMap([
    { fc_name: ' sucd ', fc_state: 'NJ', fc_country_code: 'US', fc_region: 'East' },
    { fc_name: 'YYZ4', fc_state: null, fc_country_code: 'CA', fc_region: 'Non-US' },
    { fc_name: 'X9', fc_state: '', fc_country_code: null, fc_region: 'Mars' },
    { fc_name: '', fc_region: 'West' },
  ]);
  assert.equal(map.size, 3);
  assert.deepEqual(map.get('SUCD'), { name: 'SUCD', state: 'NJ', country: 'US', region: 'East' });
  assert.equal(map.get('YYZ4')?.region, 'Non-US');
  assert.equal(map.get('X9')?.region, 'Unknown');
  assert.equal(map.get('X9')?.state, null);
});

test('fcRegionCteSql escapes values and handles an empty map', () => {
  const sql = fcRegionCteSql(buildFcRegionMap([{ fc_name: "O'X1", fc_state: 'NY', fc_country_code: 'US', fc_region: 'East' }]));
  assert.match(sql, /^fc_region_map AS \(/);
  assert.match(sql, /\('O''X1', 'NY', 'US', 'East'\)/);
  assert.match(fcRegionCteSql(new Map()), /WHERE FALSE/);
});

test('ledger date range defaults and validation', () => {
  assert.deepEqual(resolveDateRange({}, '2026-12-01'), { dateFrom: '2026-11-25', dateTo: '2026-12-01' });
  assert.deepEqual(resolveDateRange({ date_to: '2026-11-30' }, '2026-12-01'), {
    dateFrom: '2026-11-24',
    dateTo: '2026-11-30',
  });
  assert.throws(() => resolveDateRange({ date_from: '2026-12-02', date_to: '2026-12-01' }));
  assert.throws(() => resolveDateRange({ date_from: '2025-01-01', date_to: '2026-12-01' }));
});

test('FC region SQL ports etl.amazon_fulfillment_center_regions to the lakehouse', () => {
  assert.match(FC_REGIONS_SQL, /FROM lh_aurora\.amazon_fulfillment_centers AS fc/);
  assert.match(FC_REGIONS_SQL, /LEFT JOIN lh_aurora\.amazon_marketplaces AS m ON m\.id = fc\.marketplace_id/);
  // A name repeating across marketplaces: the US row, then the newest.
  assert.match(FC_REGIONS_SQL, /ORDER BY CASE WHEN coalesce\(m\.code, ''\) = 'US' THEN 1 ELSE 0 END DESC, fc\.id DESC/);
  assert.match(FC_REGIONS_SQL, /WHEN marketplace_code IS NOT NULL AND marketplace_code <> 'US' THEN 'Non-US'/);
  assert.match(FC_REGIONS_SQL, /WHEN NOT regexp_like\(postal_code, '\^\[0-9\]\{5\}'\) THEN 'Unknown'/);
  assert.match(FC_REGIONS_SQL, /WHEN postal_code LIKE '885%' THEN 'Central'/);
  for (const state of ['WA', 'TX', 'NJ', 'PR']) assert.ok(FC_REGIONS_SQL.includes(`'${state}'`));
});

test('ledger SQL reads the SP-API FC-daily report in Athena with filters and region grouping', () => {
  const input = inputSchema.parse({
    company_id: 211,
    date_from: '2026-11-01',
    date_to: '2026-11-30',
    group_by: ['region', 'sku'],
    region: ['West'],
    disposition: ['sellable'],
    fulfillment_center: ['phx7'],
    country: ['us'],
  });
  const sql = renderSqlTemplate(ledgerTemplate(), buildTemplateData(input, resolveDateRange(input)));

  assert.match(sql, /FROM sp_api\.neon_prt_report_type_get_ledger_summary_view_data_fc_daily AS r/);
  assert.doesNotMatch(sql.replace(/--.*$/gm, ''), /etl\.|sumIf|uniqExact|toDate|toString|ifNull|any\(/);
  // Company scope on the partition column, plus non-deleted company.
  assert.match(sql, /r\.neon_prt_company_id = '211'/);
  assert.match(sql, /WHERE c\.id = 211 AND c\.deleted_at IS NULL/);
  // Objects are written in or after the month of their business dates.
  assert.match(sql, /r\.neon_prt_date_month >= '2026-11'/);
  assert.match(sql, /BETWEEN DATE '2026-11-01' AND DATE '2026-11-30'/);
  assert.match(sql, /length\(trim\(coalesce\(r\.location, ''\)\)\) > 2/);
  // Newest object per company, seller and business date.
  assert.match(sql, /ORDER BY source_generation DESC, source_object DESC/);
  assert.match(sql, /FROM lh_aurora\.amazon_fulfillment_centers AS fc/);
  assert.match(sql, /disposition IN \('SELLABLE'\)/);
  assert.match(sql, /fulfillment_center IN \('PHX7'\)/);
  assert.match(sql, /fc_region IN \('West'\)/);
  assert.match(sql, /upper\(coalesce\(fc_country_code, ''\)\) IN \('US'\)/);
  assert.match(sql, /GROUP BY f\.fc_region, f\.msku/);
  assert.match(sql, /arbitrary\(f\.title\) AS title/);
  assert.match(sql, /sum\(CASE WHEN FALSE OR f\.business_date = b\.first_d THEN f\.starting_warehouse_balance ELSE 0 END\)/);
  assert.match(sql, /ORDER BY ending_balance DESC NULLS LAST, region, sku/);
  assert.doesNotMatch(sql, /\{\{/);
});

test('ledger SQL escapes string filters for Athena', () => {
  const input = inputSchema.parse({ company_id: 1, sku: ["A'B\\C"] });
  const sql = renderSqlTemplate(ledgerTemplate(), buildTemplateData(input, resolveDateRange(input)));
  assert.match(sql, /msku IN \('A''B\\C'\)/);
});

test('ledger SQL: per-day balances when grouped by date, single row with empty group_by', () => {
  const daily = inputSchema.parse({ company_id: 5, group_by: ['date', 'region'] });
  const dailySql = renderSqlTemplate(ledgerTemplate(), buildTemplateData(daily, resolveDateRange(daily)));
  assert.match(dailySql, /sum\(CASE WHEN TRUE OR f\.business_date = b\.last_d THEN f\.ending_warehouse_balance ELSE 0 END\)/);
  assert.match(dailySql, /CAST\(f\.business_date AS varchar\) AS "date"/);
  assert.match(dailySql, /ORDER BY ending_balance DESC NULLS LAST, "date", region/);

  const total = inputSchema.parse({ company_id: 5, group_by: [] });
  const totalSql = renderSqlTemplate(ledgerTemplate(), buildTemplateData(total, resolveDateRange(total)));
  assert.doesNotMatch(totalSql, /\nGROUP BY f\./);
});

test('ledger input rejects unknown fields and regions', () => {
  assert.throws(() => inputSchema.parse({ company_id: 1, region: ['North'] }));
  assert.throws(() => inputSchema.parse({ company_id: 1, query: {} }));
});

test('arrival oracle: every SQL placeholder is provided by register.ts', () => {
  const dir = path.join(supplyChainRoot, 'shipment_arrival_oracle');
  const register = fs.readFileSync(path.join(dir, 'register.ts'), 'utf8');
  for (const file of ['query.sql', 'query-routes.sql']) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const keys = new Set([...sql.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map((m) => m[1]));
    assert.ok(keys.has('fc_region_cte'), `${file} uses the FC region CTE`);
    for (const key of keys) {
      assert.match(register, new RegExp(`\\b${key}\\b\\s*[:=]|templateData\\.${key}\\s*=`), `${file}: ${key} is set`);
    }
  }
});

test('arrival oracle resolves shipment_type and FC from the shipment document', () => {
  const sql = fs.readFileSync(path.join(supplyChainRoot, 'shipment_arrival_oracle/query.sql'), 'utf8');
  assert.match(sql, /AS shipment_type/);
  assert.match(sql, /afis\.destination_fulfillment_center_id AS destination_fulfillment_center/);
  assert.match(sql, /ishp\.document_type = 'App\\Models\\Amazon\\FbaInboundShipment'/);
  const tool = JSON.parse(fs.readFileSync(path.join(supplyChainRoot, 'shipment_arrival_oracle/tool.json'), 'utf8'));
  for (const key of ['destination_region', 'destination_fulfillment_center', 'split_routes_by_destination_region']) {
    assert.ok(tool.inputSchema.properties[key], `tool.json documents ${key}`);
  }
});
