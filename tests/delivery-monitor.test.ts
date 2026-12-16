import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ToolRegistry } from '../src/tools/types';
import { registerDeliveryMonitorTools } from '../src/tools/athena_tools/tools/delivery_monitor';
import { classify, DEFAULT_CUTOFFS, signalFor } from '../src/tools/athena_tools/tools/delivery_monitor/_parser';
import { effectiveRegions, nextCaptureDate, localParts } from '../src/tools/athena_tools/tools/delivery_monitor/_common';
import {
  buildListSignalsSql,
  inputSchema as listSignalsInput,
} from '../src/tools/athena_tools/tools/delivery_monitor/list_signals/register';
import { mergeRow, inputSchema as writeTrackedInput } from '../src/tools/athena_tools/tools/delivery_monitor/write_tracked_asins/register';
import { validateCutoffs } from '../src/tools/athena_tools/tools/delivery_monitor/write_ryg_thresholds/register';
import { shapeDigest } from '../src/tools/athena_tools/tools/delivery_monitor/get_daily_digest/register';
import { resolveWindow } from '../src/tools/athena_tools/tools/delivery_monitor/get_asin_history/register';

const golden = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/delivery_monitor_golden_messages.json'), 'utf8'),
).cases as Array<{ message: string; capture_date: string; tier: string; fastest?: number; standard?: number; cutoffs?: Record<string, number>; language?: string }>;

function resultWith(message: string, seller = 'Acme Store', language?: string) {
  return {
    ...(language ? { language_code: language } : {}),
    datetime: '2026-12-01 18:05:12 +00:00',
    check_url: 'https://www.amazon.com/dp/X',
    items: [
      {
        type: 'amazon_seller_main_item',
        seller_name: seller,
        condition: 'New',
        price: { current: 19.99, currency: 'USD' },
        delivery_info: { delivery_message: message },
      },
    ],
  };
}

test('registers the eleven delivery_monitor tools within the connector name limit', () => {
  const registry = new ToolRegistry();
  registerDeliveryMonitorTools(registry);
  const names = registry.list().map((t) => t.name);
  assert.equal(names.length, 11);
  for (const name of names) {
    assert.ok(name.startsWith('delivery_monitor_'), name);
    assert.ok(`mcp_neonpanel_${name}`.length <= 64, name);
  }
  const writes = registry.list().filter((t) => t.isConsequential).map((t) => t.name).sort();
  assert.deepEqual(writes, [
    'delivery_monitor_run_check',
    'delivery_monitor_write_regions',
    'delivery_monitor_write_ryg_thresholds',
    'delivery_monitor_write_tracked_asins',
  ]);
});

test('TypeScript parser matches the shared golden set (same file as the Python worker)', () => {
  for (const c of golden) {
    const r = classify(resultWith(c.message, 'Acme Store', c.language), c.capture_date, {
      cutoffs: { ...DEFAULT_CUTOFFS, ...(c.cutoffs ?? {}) },
    });
    assert.equal(r.tier, c.tier, c.message);
    if (c.fastest !== undefined) assert.equal(r.days_to_delivery_fastest, c.fastest, c.message);
    if (c.standard !== undefined) assert.equal(r.days_to_delivery_standard, c.standard, c.message);
  }
});

test('parser precedence: buy box loss, failed task, UNKNOWN never red', () => {
  const lost = classify(resultWith('FREE delivery Tomorrow', 'Reseller'), '2026-12-01', { expectedSeller: 'Acme Store' });
  assert.equal(lost.tier, 'NO_BUYBOX');
  assert.equal(lost.is_expected_seller, false);
  assert.equal(classify(null, '2026-12-01', { taskOk: false }).tier, 'UNKNOWN');
  assert.equal(signalFor('UNKNOWN', { UNKNOWN: 'red' }), 'grey');
  assert.equal(classify({ items: [] }, '2026-12-01').tier, 'OUT_OF_STOCK');
});

test('write_tracked_asins validates ASINs and keeps omitted fields on update', () => {
  assert.throws(() =>
    writeTrackedInput.parse({ company_id: 1, reason: 'seed list', writes: [{ marketplace: 'US', asin: 'X123' }] }),
  );
  const parsed = writeTrackedInput.parse({
    company_id: 1,
    reason: 'seed list',
    writes: [{ marketplace: 'US', asin: ' b0b61478t9 ', priority: 2 }],
  });
  assert.equal(parsed.writes![0].asin, 'B0B61478T9');
  const row = mergeRow(
    { asin: 'B0B61478T9', marketplace_id: 'ATVPDKIKX0DER', is_active: 1, brand: 'Acme', tags: ['hero'], created_at: '2026-11-01' },
    parsed.writes![0],
    { companyId: 1, marketplaceId: 'ATVPDKIKX0DER', version: '2026-12-01T00:00:00Z', userId: 'u', reason: 'seed list' },
  );
  assert.equal(row.brand, 'Acme');
  assert.deepEqual(row.tags, ['hero']);
  assert.equal(row.priority, 2);
  assert.equal(row.created_at, '2026-11-01');
  const cleared = mergeRow(
    { asin: 'B0B61478T9', marketplace_id: 'M', is_active: 1, brand: 'Acme' },
    { marketplace: 'US', asin: 'B0B61478T9', brand: null },
    { companyId: 1, marketplaceId: 'M', version: 'v', userId: 'u', reason: 'clear brand' },
  );
  assert.equal(cleared.brand, '');
});

test('threshold cut-offs must stay ordered', () => {
  assert.equal(validateCutoffs({ one_day_max_days: 1, two_day_max_days: 3, standard_max_days: 5 }), null);
  assert.match(String(validateCutoffs({ one_day_max_days: 2, two_day_max_days: 1, standard_max_days: 5 })), /must satisfy/);
});

test('regions: company rows override defaults; capture dates follow local time', () => {
  const rows = [
    { company_id: 0, region_code: 'EAST', zip: '10001', location_code: 0, timezone: 'America/New_York', capture_time: '10:00', is_active: 1 },
    { company_id: 0, region_code: 'WEST', zip: '90210', location_code: 9030997, timezone: 'America/Los_Angeles', capture_time: '10:00', is_active: 1 },
    { company_id: 7, region_code: 'WEST', zip: '90210', location_code: 9030997, timezone: 'America/Los_Angeles', capture_time: '10:00', is_active: 0 },
  ];
  const eff = effectiveRegions(rows, 7);
  assert.deepEqual(eff.map((r) => [r.region_code, r.is_active, r.source]), [['EAST', 1, 'default'], ['WEST', 0, 'company']]);
  // 2026-12-02 03:00 UTC is still Dec 1 in Los Angeles.
  assert.equal(localParts(new Date('2026-12-02T03:00:00Z'), 'America/Los_Angeles').date, '2026-12-01');
  // Before the 10:00 capture hour -> today; after it -> tomorrow.
  assert.equal(nextCaptureDate({ timezone: 'America/New_York', capture_time: '10:00' }, new Date('2026-12-01T14:00:00Z')), '2026-12-01');
  assert.equal(nextCaptureDate({ timezone: 'America/New_York', capture_time: '10:00' }, new Date('2026-12-01T17:00:00Z')), '2026-12-02');
});

test('list_signals answers the four spec questions with the right filters', () => {
  const sql = (args: Record<string, unknown>) =>
    buildListSignalsSql(listSignalsInput.parse({ company_ids: [5], ...args }), [5]).filtered;

  const q1 = sql({ view: 'region', region_code: ['WEST'], signal: ['red'], signal_changed: true });
  assert.match(q1, /s\.signal IN \('red'\)/);
  assert.match(q1, /s\.region_code IN \('WEST'\)/);
  assert.match(q1, /s\.signal_changed = 1/);
  assert.match(q1, /latest_date AS/);

  const q3 = sql({ pattern: ['REGIONAL_GAP'], min_days_in_signal: 3 });
  assert.match(q3, /r\.pattern IN \('REGIONAL_GAP'\)/);
  assert.match(q3, /x\.days_in_current_signal >= 3/);

  const q4 = sql({ view: 'region', tier: ['NO_BUYBOX'], date_from: '2026-11-25', date_to: '2026-12-01' });
  assert.match(q4, /sig_src\.capture_date >= DATE '2026-11-25'/);
  assert.doesNotMatch(q4, /latest_date AS/);

  // Tenant scope is applied to every source.
  for (const q of [q1, q3, q4]) {
    assert.match(q, /company_id IN \(5\)/);
    assert.doesNotMatch(q, /company_id IN \(5, /);
  }
  assert.throws(() => listSignalsInput.parse({ company_ids: [5], date: '2026-12-01', date_from: '2026-11-01' }));
  // String filters are escaped (Trino: quotes doubled).
  assert.match(sql({ brand: ["O'Brien"] }), /'O''Brien'/);
});

test('digest buckets, caps and data-completeness', () => {
  const base = { company_id: 1, as_of_date: '2026-12-01', captured_now: 1, brand: 'B', priority: 1, check_url: '' };
  const rows = [
    { ...base, asin: 'A1', region_code: 'WEST', signal_now: 'red', tier_now: 'SLOW', signal_then: 'green', days_in_signal: 1, severity_score: 55, digest_bucket: 'new_red' },
    { ...base, asin: 'A2', region_code: 'EAST', signal_now: 'green', tier_now: 'ONE_DAY', signal_then: 'red', days_in_signal: 1, severity_score: 5, digest_bucket: 'recovered' },
    { ...base, asin: 'A3', region_code: 'EAST', signal_now: 'red', tier_now: 'OUT_OF_STOCK', signal_then: 'red', days_in_signal: 5, severity_score: 88, digest_bucket: 'persistent_red' },
    { ...base, asin: 'A4', region_code: 'EAST', signal_now: 'grey', tier_now: 'UNKNOWN', signal_then: 'green', days_in_signal: 1, severity_score: 0, digest_bucket: 'other' },
  ];
  const [d] = shapeDigest(rows, { minSeverity: 10, onlyChanges: true, expectedRegions: new Map([[1, ['EAST', 'WEST', 'CENTRAL']]]) });
  assert.equal(d.new_red.total, 1);
  assert.equal(d.persistent_red.items[0].days_in_red, 5);
  assert.equal(d.recovered.total, 0); // below min_severity
  assert.equal(d.data_complete, false);
  assert.deepEqual(d.data_quality.regions_not_captured, ['CENTRAL']);
  assert.equal(d.data_quality.unknown_captures, 1);
  assert.equal(d.headline.counts_by_signal.red, 2);
  assert.ok(JSON.stringify(d).length < 20_000);
});

test('history window defaults to 30 days and reports its length', () => {
  assert.deepEqual(resolveWindow(undefined, '2026-12-01'), { from: '2026-11-01', to: '2026-12-01', days: 30 });
  assert.equal(resolveWindow('2026-08-01', '2026-12-01').days, 122);
});

test('projected monthly cost follows each region speed', async () => {
  const { projectedMonthlyCost } = await import('../src/tools/athena_tools/tools/delivery_monitor/_common');
  // 100 ASINs x 30.4 days: standard $0.0015, priority $0.003 per ASIN per region.
  assert.equal(projectedMonthlyCost(100, [{ speed: 'standard' }, { speed: 'standard' }, { speed: 'standard' }]), 13.68);
  assert.equal(projectedMonthlyCost(100, [{ speed: 'priority' }, { speed: 'standard' }, { speed: 'standard' }]), 18.24);
  assert.equal(projectedMonthlyCost(0, [{ speed: 'priority' }]), 0);
});

test('run_check speed option: defaults to standard, live capped per call', async () => {
  const { inputSchema, MAX_LIVE_TASKS } = await import('../src/tools/athena_tools/tools/delivery_monitor/run_check/register');
  // Omitted speed is allowed; the tool treats it as standard (same .default().optional() pattern as dry_run).
  assert.ok(['standard', undefined].includes(inputSchema.parse({ company_id: 1, asin: ['B0B61478T9'] }).speed));
  assert.equal(inputSchema.parse({ company_id: 1, asin: ['B0B61478T9'], speed: 'live' }).speed, 'live');
  assert.throws(() => inputSchema.parse({ company_id: 1, asin: ['B0B61478T9'], speed: 'turbo' }));
  assert.equal(MAX_LIVE_TASKS, 10);
});

test('write_regions accepts a speed and rejects unknown ones', async () => {
  const { inputSchema } = await import('../src/tools/athena_tools/tools/delivery_monitor/write_regions/register');
  const ok = inputSchema.parse({ company_id: 1, reason: 'faster east', writes: [{ region_code: 'east', speed: 'priority' }] });
  assert.equal(ok.writes![0].speed, 'priority');
  assert.throws(() => inputSchema.parse({ company_id: 1, reason: 'faster east', writes: [{ region_code: 'EAST', speed: 'live' }] }));
});

test('raw delivery messages are kept verbatim next to the parsed one', async () => {
  const { extractOffers } = await import('../src/tools/athena_tools/tools/delivery_monitor/_parser');
  const { offerRowsFor } = await import('../src/tools/athena_tools/tools/delivery_monitor/run_check/register');
  const result = {
    items: [
      {
        type: 'amazon_seller_main_item',
        seller_name: 'Acme Store',
        price: { current: 19.99, currency: 'USD' },
        delivery_info: { delivery_message: '  FREE delivery Wednesday, December 9 ', fastest_delivery_message: 'Or fastest delivery Tomorrow' },
      },
      { type: 'amazon_seller_item', seller_name: 'Other', delivery_info: { delivery_message: null } },
    ],
  };
  const [main, other] = extractOffers(result);
  assert.equal(main.delivery_message, 'FREE delivery Wednesday, December 9 Or fastest delivery Tomorrow');
  assert.equal(main.delivery_message_raw, '  FREE delivery Wednesday, December 9 ');
  assert.equal(main.fastest_delivery_message_raw, 'Or fastest delivery Tomorrow');
  assert.equal(main.currency, 'USD');
  assert.deepEqual([other.delivery_message_raw, other.fastest_delivery_message_raw], ['', '']);
  const c = classify(result, '2026-12-01');
  assert.equal(c.delivery_message_raw, '  FREE delivery Wednesday, December 9 ');
  const rows = offerRowsFor({ task_id: 't1', asin: 'B0B61478T9', location_code: 1001, capture_date: '2026-12-01' }, result, 'v');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].task_id, 't1');
  assert.equal(rows[0].is_main_offer, 1);
  assert.equal(rows[0].inserted_at, 'v');
});

test('ad-hoc history query is scoped to the company, ASINs, window and region ZIPs', async () => {
  const { buildAdhocSql, inputSchema } = await import('../src/tools/athena_tools/tools/delivery_monitor/get_asin_history/register');
  const sql = buildAdhocSql([106], ['B0B61478T9'], '2026-11-01', '2026-12-02', ['10001']);
  assert.match(sql, /is_adhoc = 1/);
  assert.match(sql, /requested_by_company_id IN \(106\)/);
  assert.match(sql, /asin IN \('B0B61478T9'\)/);
  assert.match(sql, /zip IN \('10001'\)/);
  assert.doesNotMatch(buildAdhocSql([106], ['B0B61478T9'], '2026-11-01', '2026-12-02'), /zip IN/);
  assert.ok(inputSchema.parse({ company_ids: [106], asin: ['B0B61478T9'], include_adhoc: true }).include_adhoc);
});

test('marketplace catalog and word lists match the Python worker copy', async () => {
  const { DELIVERY_MARKETS } = await import('../src/tools/athena_tools/tools/delivery_monitor/_markets');
  const shared = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/delivery_monitor_markets.json'), 'utf8'));
  delete shared._note;
  assert.deepEqual(DELIVERY_MARKETS, shared);
});

test('language comes from the result, then the posted language, then English', () => {
  const msg = 'GRATIS Lieferung Donnerstag, 3. Dezember';
  assert.equal(classify(resultWith(msg, 'Acme Store', 'de_DE'), '2026-12-01').days_to_delivery_fastest, 2);
  assert.equal(classify(resultWith(msg), '2026-12-01', { language: 'de_DE' }).days_to_delivery_fastest, 2);
  // English text on a German task still parses (English is always tried second).
  assert.equal(classify(resultWith('FREE delivery Tomorrow'), '2026-12-01', { language: 'de_DE' }).tier, 'ONE_DAY');
  assert.equal(classify(resultWith('現在在庫切れです。', 'Acme Store', 'ja_JP'), '2026-12-01').tier, 'OUT_OF_STOCK');
});

test('marketplace input accepts country codes, UK, ids and domains; rejects unsupported', async () => {
  const { resolveMarket } = await import('../src/tools/athena_tools/tools/delivery_monitor/_markets');
  const { marketplaceSchema } = await import('../src/tools/athena_tools/tools/delivery_monitor/_common');
  assert.equal(resolveMarket('US')?.marketplace_id, 'ATVPDKIKX0DER');
  assert.equal(resolveMarket('uk')?.marketplace_id, 'A1F83G8C2ARO7P');
  assert.equal(resolveMarket('GB')?.se_domain, 'amazon.co.uk');
  assert.equal(resolveMarket('a1pa6795ukmfr9')?.country, 'DE');
  assert.equal(resolveMarket('https://www.amazon.co.jp/dp/X')?.country, 'JP');
  assert.equal(resolveMarket('ZZ'), null);
  assert.equal(marketplaceSchema.parse('de'), 'A1PA6795UKMFR9');
  assert.throws(() => marketplaceSchema.parse('Narnia'), /Unsupported marketplace/);
  // write_tracked_asins resolves the marketplace in the schema.
  const parsed = writeTrackedInput.parse({ company_id: 1, reason: 'uk launch', writes: [{ marketplace: 'UK', asin: 'B0B61478T9' }] });
  assert.equal(parsed.writes![0].marketplace, 'A1F83G8C2ARO7P');
  assert.throws(() => writeTrackedInput.parse({ company_id: 1, reason: 'mars', writes: [{ marketplace: 'MARS', asin: 'B0B61478T9' }] }));
});

test('regions: marketplace target, per-marketplace cost and regions in use', async () => {
  const c = await import('../src/tools/athena_tools/tools/delivery_monitor/_common');
  const base = { company_id: 0, location_code: 0, location_coordinate: '', language_code: '', capture_time: '10:00', is_active: 1, speed: 'standard' as const };
  const rows = [
    { ...base, region_code: 'EAST', marketplace_id: 'ATVPDKIKX0DER', zip: '10001', timezone: 'America/New_York', location_code: 1001 },
    { ...base, region_code: 'UK_LONDON', marketplace_id: 'A1F83G8C2ARO7P', zip: 'SW1A', timezone: 'Europe/London', location_coordinate: '51.5,-0.14,200' },
    { ...base, region_code: 'DE_BERLIN', marketplace_id: 'A1PA6795UKMFR9', zip: '10115', timezone: 'Europe/Berlin', language_code: 'en_GB' },
  ];
  assert.deepEqual(c.regionTarget(rows[0]), { marketplace: 'US', se_domain: 'amazon.com', language_code: 'en_US', location: { location_code: 1001 } });
  assert.deepEqual(c.regionTarget(rows[1]).location, { location_coordinate: '51.5,-0.14,200' });
  assert.equal(c.regionTarget(rows[1]).language_code, 'en_GB');
  assert.equal(c.regionTarget(rows[2]).language_code, 'en_GB'); // region override
  assert.equal(c.regionTarget(rows[2]).location, null); // not resolved yet
  assert.deepEqual(c.regionsInUse(rows, 5, new Set(['A1F83G8C2ARO7P'])).map((r) => r.region_code), ['UK_LONDON']);
  // 100 US ASINs x 1 US region + 10 UK ASINs x 1 UK region; DE has no ASINs and costs nothing.
  const counts = new Map([['ATVPDKIKX0DER', 100], ['A1F83G8C2ARO7P', 10]]);
  assert.equal(c.projectedMonthlyCostByMarket(counts, rows), Math.round(110 * 0.0015 * 30.4 * 100) / 100);
});

test('write_regions builds non-US regions and keeps US ZIPs strict', async () => {
  const { buildRegionRow, inputSchema } = await import('../src/tools/athena_tools/tools/delivery_monitor/write_regions/register');
  const parsed = inputSchema.parse({
    company_id: 1,
    reason: 'add berlin',
    writes: [{ region_code: 'de_berlin2', marketplace: 'DE', zip: '10117', timezone: 'Europe/Berlin', capture_time: '09:00' }],
  });
  const built = buildRegionRow(parsed.writes![0], undefined, 1);
  assert.ok('row' in built);
  assert.equal(built.row.marketplace_id, 'A1PA6795UKMFR9');
  assert.equal(built.row.location_code, 0);
  const uk = inputSchema.parse({
    company_id: 1,
    reason: 'dubai by coordinate',
    writes: [{ region_code: 'AE_DXB', marketplace: 'AE', zip: 'DUBAI', location_coordinate: '25.2048,55.2708,200', timezone: 'Asia/Dubai', capture_time: '10:00' }],
  });
  const ae = buildRegionRow(uk.writes![0], undefined, 1);
  assert.ok('row' in ae && ae.row.location_coordinate === '25.2048,55.2708,200');
  // US keeps the 5-digit rule; a new region without marketplace is US.
  const usBad = inputSchema.parse({ company_id: 1, reason: 'bad zip', writes: [{ region_code: 'X1', zip: 'SW1A', timezone: 'America/New_York', capture_time: '10:00' }] });
  assert.match(String((buildRegionRow(usBad.writes![0], undefined, 1) as { error: string }).error), /5-digit ZIP/);
  // Moving an existing region to another marketplace resets its location_code.
  const existing = { company_id: 0, region_code: 'EAST', marketplace_id: 'ATVPDKIKX0DER', zip: '10001', location_code: 1001, location_coordinate: '', language_code: '', timezone: 'America/New_York', capture_time: '10:00', is_active: 1, speed: 'standard' as const };
  const same = buildRegionRow({ region_code: 'EAST', speed: 'priority' }, existing, 1);
  assert.ok('row' in same && same.row.location_code === 1001 && same.row.speed === 'priority');
  assert.throws(() => inputSchema.parse({ company_id: 1, reason: 'bad coord', writes: [{ region_code: 'X2', location_coordinate: 'london' }] }));
});

test('list_signals and digest work per marketplace', async () => {
  const sql = buildListSignalsSql(listSignalsInput.parse({ company_ids: [5], marketplace: ['UK', 'de'] }), [5]).filtered;
  assert.match(sql, /marketplace_id IN \('A1F83G8C2ARO7P', 'A1PA6795UKMFR9'\)/);
  assert.match(
    sql,
    /EXISTS \(SELECT 1 FROM latest_date AS ld WHERE ld\.company_id = roll_src\.company_id AND ld\.marketplace_id = roll_src\.marketplace_id AND ld\.d = roll_src\.capture_date\)/,
  );
  assert.match(sql, /PARTITION BY company_id, marketplace_id/);
  // Regression (2026-12-02, Code 207 "JOIN ... ambiguous identifier 'asin'"): the joined
  // sides of both views expose prefixed key columns, never a second bare `asin`.
  for (const view of ['asin', 'region'] as const) {
    const q = buildListSignalsSql(listSignalsInput.parse({ company_ids: [5], view }), [5]).filtered;
    for (const side of ['t', 'ti', view === 'asin' ? 'd' : 'r']) {
      assert.match(q, new RegExp(`\\) AS ${side} ON ${side}\\.${side}_company_id = `), `${view} view: ${side} join`);
      assert.match(q, new RegExp(`${side}\\.${side}_asin = `), `${view} view: ${side} asin key`);
    }
  }
  const { buildDigestSql } = await import('../src/tools/athena_tools/tools/delivery_monitor/get_daily_digest/register');
  const digest = buildDigestSql([5], undefined, undefined, ['A1VC38T7YXB528']);
  assert.match(digest, /GROUP BY company_id, marketplace_id/);
  assert.match(digest, /a\.marketplace_id = s\.marketplace_id/);
  assert.match(digest, /marketplace_id IN \('A1VC38T7YXB528'\)/);
  const rows = [
    { company_id: 1, marketplace_id: 'ATVPDKIKX0DER', as_of_date: '2026-12-01', captured_now: 1, asin: 'A1', region_code: 'EAST', signal_now: 'green', tier_now: 'ONE_DAY', digest_bucket: 'other' },
    { company_id: 1, marketplace_id: 'A1VC38T7YXB528', as_of_date: '2026-12-02', captured_now: 1, asin: 'A1', region_code: 'JP_TOKYO', signal_now: 'red', tier_now: 'SLOW', signal_then: 'green', days_in_signal: 1, severity_score: 55, digest_bucket: 'new_red' },
  ];
  const [d] = shapeDigest(rows, { minSeverity: 0, onlyChanges: true, expectedRegions: new Map([[1, ['EAST', 'JP_TOKYO']]]) });
  assert.deepEqual(d.as_of_by_marketplace, { US: '2026-12-01', JP: '2026-12-02' });
  assert.equal(d.data_complete, true);
  assert.equal(d.new_red.items[0].marketplace, 'JP');
});

test('run_check accepts a marketplace for untracked ASINs', async () => {
  const { inputSchema } = await import('../src/tools/athena_tools/tools/delivery_monitor/run_check/register');
  assert.equal(inputSchema.parse({ company_id: 1, asin: ['B0B61478T9'], marketplace: 'FR' }).marketplace, 'A13V1IB3VIYZZH');
});
