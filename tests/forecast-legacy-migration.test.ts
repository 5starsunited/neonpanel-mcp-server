import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildMigrationPlan,
  type LegacyRow,
} from '../src/tools/athena_tools/tools/forecasting/migrate_legacy_manual_forecasts/plan';

const base: LegacyRow = {
  inventory_id: 5, sku: 'A-1', country_code: 'US', sales_channel: 'Amazon', scenario_uuid: 'plan_actual',
  forecast_period: '2027-01', units_sold: 10, sales_amount: null, currency: 'USD', origin: 'ui_import',
  author_name: 'ui_uploaded', updated_at: '2026-10-01 00:00:00',
};

test('legacy rows map scenarios, skip tests, keep the newest duplicate and estimate sales_amount', () => {
  const plan = buildMigrationPlan(
    [
      base,
      // same forecasts_v2 key through another old scenario mapped to Flat Scenario: the newer one wins
      { ...base, scenario_uuid: 'sales-plan-08-07-2026', origin: 'mcp', author_name: 'agent', units_sold: 7, sales_amount: 70, updated_at: '2026-11-01 00:00:00' },
      { ...base, forecast_period: '2027-02', sku: 'B-2', inventory_id: 6 },
      { ...base, forecast_period: '2027-03', sku: 'C-3', inventory_id: 7 },
      { ...base, country_code: 'EU', currency: 'EUR', units_sold: 3 },
      { ...base, scenario_uuid: 'e2e-test-forecast' },
    ],
    [
      { sku: 'A-1', marketplace: 'EU', price_365d: 2.5, price_all: 9 },
      { sku: 'B-2', marketplace: 'US', price_365d: null, price_all: 1.234 },
    ],
  );

  assert.deepEqual(plan.stats.skipped_by_scenario, { 'e2e-test-forecast': 1 });
  assert.equal(plan.stats.duplicates_dropped, 1);
  assert.equal(plan.stats.migrated_rows, 4);
  assert.deepEqual(plan.stats.sales_amount, { from_source: 1, estimated_365d: 1, estimated_all_time: 1, zero_no_price: 1 });

  const items = plan.batches.flatMap((batch) => batch.items.map((item) => ({ ...item, marketplace: batch.marketplace, origin: batch.origin })));
  const find = (marketplace: string, period: string) => items.find((item) => item.marketplace === marketplace && item.period === period)!;
  assert.deepEqual(
    { scenario: find('US', '2027-01').scenario_id, units: find('US', '2027-01').units_sold, amount: find('US', '2027-01').sales_amount, origin: find('US', '2027-01').origin },
    { scenario: 10, units: 7, amount: 70, origin: 'mcp' },
  );
  assert.equal(find('US', '2027-02').sales_amount, 12.34);
  assert.equal(find('US', '2027-03').sales_amount, 0);
  assert.equal(find('EU', '2027-01').sales_amount, 7.5);
  assert.ok(plan.batches.every((batch) => new Set(batch.items.map((item) => item.marketplace)).size === 1));
  assert.match(plan.batches.find((batch) => batch.origin === 'mcp')!.reason, /origin mcp, scenario sales-plan-08-07-2026, author agent/);
});

test('large groups are split into batches of 500', () => {
  const rows = Array.from({ length: 1201 }, (_, i) => ({ ...base, inventory_id: i + 1, sku: `S${i}`, sales_amount: 1 }));
  const plan = buildMigrationPlan(rows, []);
  assert.deepEqual(plan.batches.map((batch) => batch.items.length), [500, 500, 201]);
});
