import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildMonthToDateSpendSql } from '../src/tools/athena_tools/tools/delivery_monitor/_common';
import {
  DM_TABLES,
  MAX_STATEMENT_BYTES,
  dmColumns,
  dmLiteral,
  executeWithRetry,
  isCommitConflict,
  latestSql,
  renderInsertSql,
  utcTimestamp,
  type DmTable,
} from '../src/tools/athena_tools/tools/delivery_monitor/_state';
import { shapeDigest, buildDigestSql } from '../src/tools/athena_tools/tools/delivery_monitor/get_daily_digest/register';
import {
  buildAdhocSql,
  buildHistorySql,
  buildOffersSql,
} from '../src/tools/athena_tools/tools/delivery_monitor/get_asin_history/register';
import { buildRunsSql } from '../src/tools/athena_tools/tools/delivery_monitor/get_run_status/register';
import {
  buildListTrackedAsinsSql,
  inputSchema as listTrackedInput,
} from '../src/tools/athena_tools/tools/delivery_monitor/list_tracked_asins/register';
import {
  buildListSignalsSql,
  inputSchema as listSignalsInput,
} from '../src/tools/athena_tools/tools/delivery_monitor/list_signals/register';
import { buildCheckSnapshotsSql, offerRowsFor } from '../src/tools/athena_tools/tools/delivery_monitor/run_check/register';
import { buildCurrentTrackedSql, mergeRow } from '../src/tools/athena_tools/tools/delivery_monitor/write_tracked_asins/register';

const dmRoot = path.join(process.cwd(), 'src/tools/athena_tools/tools/delivery_monitor');
const schema = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'athena_ddl/delivery_monitor_state/schema.json'), 'utf8'),
) as Record<string, { key: string[]; version: string; current_filter: string | null; columns: Array<[string, string, string]> }>;

/** ClickHouse-only SQL that Athena would reject (or silently misread). */
const CLICKHOUSE_SQL =
  /\bFINAL\b|\b(?:analytics|etl|staging)\.\w+|argMax|maxIf|countIf|uniqExact|groupArray|hasAny|\bhas\(|multiIf|ifNull|nullIf|toDate\(|today\(\)|toStartOf|count\(\)|arrayJoin|LowCardinality|Nullable\(|\{\w+:\w+\}|\\'/;

function everyRenderedSql(): string[] {
  const ids = [92, 106];
  const signals = (args: Record<string, unknown>) => {
    const { filtered, orderBy } = buildListSignalsSql(listSignalsInput.parse({ company_ids: ids, ...args }), ids);
    return `${filtered}\nORDER BY ${orderBy}`;
  };
  return [
    buildMonthToDateSpendSql(ids),
    buildRunsSql(ids),
    buildRunsSql(ids, '2026-12-02', '2026-12-10'),
    buildListTrackedAsinsSql(listTrackedInput.parse({ company_ids: ids }), ids),
    buildListTrackedAsinsSql(listTrackedInput.parse({ company_ids: ids, include_inactive: true, tags: ['q4'], priority: [1] }), ids),
    signals({}),
    signals({ view: 'region' }),
    signals({ view: 'region', tags: ['a'], is_expected_seller: false, date: '2026-12-09' }),
    signals({ tier: ['NO_BUYBOX'], min_days_in_signal: 3, tags: ['a'], date_from: '2026-12-02' }),
    buildDigestSql(ids),
    buildDigestSql(ids, '2026-12-09', '2026-12-05', ['ATVPDKIKX0DER']),
    buildHistorySql(ids, ['B0CY2R5BY2'], '2026-12-02', '2026-12-10', ['EAST']),
    buildAdhocSql(ids, ['B0CY2R5BY2'], '2026-12-02', '2026-12-10', ['10001']),
    buildOffersSql(['t1'], '2026-12-02', '2026-12-10'),
    buildCurrentTrackedSql(106),
    buildCheckSnapshotsSql('2957c618-018e-493a-97e1-bce0116292e6', 92),
    ...(Object.keys(DM_TABLES) as DmTable[]).map((t) => latestSql(t, 'company_id = 1')),
  ];
}

const ATHENA_TYPE: Record<string, string> = {
  string: 'varchar',
  bigint: 'bigint',
  double: 'double',
  date: 'date',
  timestamp: 'timestamp',
  'array<string>': 'array(varchar)',
  'array<bigint>': 'array(bigint)',
};

test('DM_TABLES matches the Iceberg contract in athena_ddl/delivery_monitor_state/schema.json', () => {
  assert.deepEqual(Object.keys(DM_TABLES).sort(), Object.keys(schema).sort());
  for (const [table, spec] of Object.entries(DM_TABLES)) {
    const contract = schema[table];
    assert.deepEqual(
      spec.columns.map(([name, type]) => [name, type]),
      contract.columns.map(([name, type]) => [name, ATHENA_TYPE[type]]),
      `${table} columns`,
    );
    assert.deepEqual([...spec.key], contract.key, `${table} key`);
    assert.equal(spec.version, contract.version, `${table} version`);
    assert.equal(spec.currentFilter, contract.current_filter, `${table} current filter`);
  }
});

test('the delivery monitor group no longer touches ClickHouse', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk(dmRoot);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/clients\/clickhouse|_clickhouse'|ClickHouseQuery|ClickHouseJsonEachRow/.test(text), false, `${file}: ClickHouse client`);
    assert.equal(text.match(/\b(?:analytics|etl)\.(?:dm|ba)_\w+/)?.[0], undefined, `${file}: ClickHouse table`);
  }
  for (const sql of everyRenderedSql()) {
    const hit = sql.match(CLICKHOUSE_SQL);
    assert.equal(hit, null, `ClickHouse construct ${hit?.[0]} in:\n${sql}`);
    assert.match(sql, /delivery_monitor_iceberg\.dm_/);
  }
});

test('reads use the latest version per business key; include_inactive skips the is_active view', () => {
  const latest = latestSql('dm_tracked_asins', 'company_id IN (5)');
  assert.match(latest, /row_number\(\) OVER \(PARTITION BY company_id, marketplace_id, asin ORDER BY version DESC\)/);
  assert.match(latest, /WHERE company_id IN \(5\)\n/);
  assert.doesNotMatch(latest, /is_active = 1/);
  assert.match(latestSql('dm_offers'), /PARTITION BY capture_date, location_code, asin, task_id, offer_rank ORDER BY inserted_at DESC/);

  const active = buildListTrackedAsinsSql(listTrackedInput.parse({ company_ids: [5] }), [5]);
  assert.match(active, /FROM delivery_monitor_iceberg\.dm_tracked_asins_current AS t/);
  const all = buildListTrackedAsinsSql(listTrackedInput.parse({ company_ids: [5], include_inactive: true, limit: 10, offset: 20 }), [5]);
  assert.match(all, /FROM \(\n  SELECT company_id, marketplace_id, asin/);
  assert.doesNotMatch(all, /dm_tracked_asins_current/);
  assert.match(all, /OFFSET 20 LIMIT 10$/);
  assert.match(all, /CAST\(t\.region_codes AS JSON\) AS region_codes/);
  assert.match(all, /format_datetime\(t\.created_at, 'yyyy-MM-dd HH:mm:ss\.SSS'\) AS created_at/);
  assert.match(all, /LEFT JOIN \(SELECT marketplace_id, arbitrary\(country_code\) AS country_code FROM lh_marts\.ba_marketplaces/);

  // list_signals tags come from every latest tracked row (as before), titles from lh_marts.ba_asin_attributes.
  const signals = buildListSignalsSql(listSignalsInput.parse({ company_ids: [5], tags: ['q4'] }), [5]).filtered;
  assert.match(signals, /arrays_overlap\(t\.tags, ARRAY\['q4'\]\)/);
  assert.match(signals, /FROM lh_marts\.ba_asin_attributes AS a\n  WHERE coalesce\(a\.company_id, 0\) IN \(5\)/);
  assert.match(signals, /CAST\(d\.regions AS JSON\) AS regions/);
  assert.match(signals, /array_agg\(CAST\(ROW\(region_code, tier, signal/);

  assert.match(buildRunsSql([5, 6]), /arrays_overlap\(company_ids, CAST\(ARRAY\[5, 6\] AS ARRAY\(bigint\)\)\)/);
  assert.match(buildRunsSql([5]), /capture_date >= current_date - INTERVAL '7' DAY\n  AND capture_date <= current_date/);
  assert.match(buildMonthToDateSpendSql([5]), /capture_date >= date_trunc\('month', current_date\)/);
  assert.match(buildCheckSnapshotsSql('abc', 5), /run_id = 'abc' AND is_adhoc = 1 AND requested_by_company_id = 5/);
  assert.match(buildCurrentTrackedSql(5), /CAST\(tags AS JSON\) AS tags/);
});

test('digest keeps the empty-string / zero defaults of a region with no capture in a window', () => {
  const sql = buildDigestSql([5]);
  assert.match(sql, /coalesce\(max_by\(signal, capture_date\) FILTER \(WHERE capture_date < as_of_d\), ''\) AS signal_then/);
  assert.match(sql, /coalesce\(max_by\(days_in_current_signal, capture_date\) FILTER \(WHERE capture_date = as_of_d\), 0\) AS days_in_signal/);
  assert.match(sql, /WHEN st\.signal_now = 'red' AND st\.signal_then != 'red' THEN 'new_red'/);
  assert.match(buildDigestSql([5], undefined, '2026-12-01'), /FILTER \(WHERE capture_date <= DATE '2026-12-01'\)/);
  // Athena returns captured_now as a boolean.
  const [d] = shapeDigest(
    [
      { company_id: 5, marketplace_id: 'ATVPDKIKX0DER', as_of_date: '2026-12-10', captured_now: true, asin: 'A', region_code: 'EAST', signal_now: 'red', tier_now: 'SLOW', signal_then: '', tier_then: '', days_in_signal: 1, severity_score: 60, digest_bucket: 'new_red' },
      { company_id: 5, marketplace_id: 'ATVPDKIKX0DER', as_of_date: '2026-12-10', captured_now: false, asin: 'B', region_code: 'WEST', signal_now: '', tier_now: '', signal_then: 'green', days_in_signal: 0, severity_score: null, digest_bucket: 'not_captured' },
    ],
    { minSeverity: 0, onlyChanges: true, expectedRegions: new Map([[5, ['EAST', 'WEST']]]) },
  );
  assert.equal(d.headline.region_rows, 1);
  assert.deepEqual(d.data_quality.regions_not_captured, ['WEST']);
  assert.equal(d.new_red.items[0].previous_tier, null);
});

test('literals: quotes doubled, backslashes and newlines verbatim, NUL dropped, typed NULLs', () => {
  assert.equal(dmLiteral("O'Brien \\ a\nb\u0000", 'varchar'), "'O''Brien \\ a\nb'");
  assert.equal(dmLiteral('日本 😀', 'varchar'), "'日本 😀'");
  assert.equal(dmLiteral(null, 'varchar'), 'CAST(NULL AS varchar)');
  assert.equal(dmLiteral(null, 'timestamp'), 'CAST(NULL AS timestamp(6))');
  assert.equal(dmLiteral(1, 'bigint'), 'CAST(1 AS bigint)');
  assert.equal(dmLiteral([], 'array(varchar)'), 'CAST(ARRAY[] AS ARRAY(varchar))');
  assert.equal(dmLiteral(["a'b"], 'array(varchar)'), "CAST(ARRAY['a''b'] AS ARRAY(varchar))");
  assert.equal(dmLiteral([92, 106], 'array(bigint)'), 'ARRAY[CAST(92 AS bigint), CAST(106 AS bigint)]');
  assert.equal(dmLiteral('2026-12-09', 'date'), "DATE '2026-12-09'");
  assert.throws(() => dmLiteral('x', 'bigint'));
});

test('timestamps normalise to UTC from ISO, Athena text and DataForSEO offsets', () => {
  assert.equal(utcTimestamp('2026-12-16T10:00:00.123Z'), '2026-12-16 10:00:00.123');
  assert.equal(utcTimestamp('2026-12-16 10:00:00.123'), '2026-12-16 10:00:00.123');
  assert.equal(utcTimestamp('2026-12-16 10:00:00.123456'), '2026-12-16 10:00:00.123');
  assert.equal(utcTimestamp('2026-12-08 22:40:31 +00:00'), '2026-12-08 22:40:31.000');
  assert.equal(utcTimestamp('2026-12-09 01:30:00 +02:00'), '2026-12-08 23:30:00.000');
  assert.equal(utcTimestamp('2026-12-09 01:30:00 -0500'), '2026-12-09 06:30:00.000');
  assert.equal(utcTimestamp(''), null);
  assert.equal(utcTimestamp(null), null);
  assert.equal(utcTimestamp('not a date'), null);
  assert.equal(dmLiteral('2026-12-08 22:40:31 +00:00', 'timestamp'), "CAST(TIMESTAMP '2026-12-08 22:40:31.000' AS timestamp(6))");
});

function snapshotRow(i: number, responseBytes: number): Record<string, unknown> {
  return {
    task_id: `task-${i}`,
    run_id: 'check',
    is_adhoc: 1,
    requested_by_company_id: 92,
    marketplace_id: 'ATVPDKIKX0DER',
    asin: 'B0CY2R5BY2',
    location_code: 9030997,
    zip: '90210',
    capture_date: '2026-12-09',
    attempt: 1,
    status: 'ok',
    status_code: 20000,
    status_message: 'Ok.',
    posted_at: '2026-12-09T10:00:00.000Z',
    completed_at: '2026-12-09T10:01:00.000Z',
    captured_at: '2026-12-09 10:00:31 +00:00',
    cost_usd: 0.003,
    speed: 'priority',
    check_url: 'https://www.amazon.com/dp/B0CY2R5BY2',
    response_json: JSON.stringify({ items: 'x'.repeat(responseBytes), note: "it's" }),
    version: '2026-12-09T10:01:00.000Z',
  };
}

test('inserts batch ~10 KB snapshot rows under the Athena statement limit and keep every row', () => {
  const rows = Array.from({ length: 50 }, (_, i) => snapshotRow(i, 10_000));
  const statements = renderInsertSql('dm_snapshots_raw', rows);
  assert.ok(statements.length >= 3, `expected batching, got ${statements.length}`);
  let tuples = 0;
  for (const sql of statements) {
    assert.ok(Buffer.byteLength(sql) <= MAX_STATEMENT_BYTES, `${Buffer.byteLength(sql)} bytes`);
    assert.ok(sql.startsWith(`INSERT INTO delivery_monitor_iceberg.dm_snapshots_raw (${dmColumns('dm_snapshots_raw').join(', ')})\nVALUES\n`));
    tuples += (sql.match(/^\('task-\d+'/gm) ?? []).length;
  }
  assert.equal(tuples, 50);
  assert.match(statements[0], /"note":"it''s"/);
  assert.match(statements[0], /CAST\(TIMESTAMP '2026-12-09 10:00:31\.000' AS timestamp\(6\)\)/);
  assert.equal(renderInsertSql('dm_snapshots_raw', [snapshotRow(1, 10)]).length, 1);
  assert.deepEqual(renderInsertSql('dm_offers', []), []);
  assert.throws(() => renderInsertSql('dm_snapshots_raw', [snapshotRow(1, MAX_STATEMENT_BYTES)]), /exceeds/);
  const { version: _v, ...missing } = snapshotRow(1, 10);
  assert.throws(() => renderInsertSql('dm_snapshots_raw', [missing]), /missing column version/);
});

test('ad-hoc offer rows and tracked-ASIN rows read back from Athena render as valid INSERTs', () => {
  const offers = offerRowsFor(
    { task_id: 't1', marketplace_id: '', asin: 'B0CY2R5BY2', location_code: 9030997, capture_date: '2026-12-09' },
    {
      items: [
        {
          type: 'amazon_seller_main_item',
          seller_name: 'Acme',
          condition: 'New',
          price: { current: 9.99, currency: 'USD' },
          delivery_info: { delivery_message: 'FREE delivery Tomorrow', fastest_delivery_date_from: '2026-12-10 00:00:00 +00:00' },
        },
      ],
    },
    '2026-12-09T10:01:00.000Z',
  );
  const [offerSql] = renderInsertSql('dm_offers', offers);
  assert.match(offerSql, /'ATVPDKIKX0DER'/);
  assert.match(offerSql, /CAST\(TIMESTAMP '2026-12-10 00:00:00\.000' AS timestamp\(6\)\)/);
  assert.match(offerSql, /CAST\(NULL AS date\)/);

  // A row as buildCurrentTrackedSql returns it: arrays parsed from JSON, timestamps as text.
  const existing = {
    company_id: 92, marketplace_id: 'ATVPDKIKX0DER', asin: 'B0CY2R5BY2', parent_asin: 'B0DMTBL1LX', product_family: '',
    brand: 'Cookie Box', priority: 1, expected_seller: 'Florida Deals Inc', region_codes: ['EAST'], tags: ['q4'], notes: 'Lola',
    is_active: 1, created_at: '2026-12-02 07:49:47.420', updated_at: '2026-12-02 07:49:47.420', updated_by: '41', reason: 'r',
    version: '2026-12-02 07:49:47.420',
  };
  const row = mergeRow(existing, { marketplace: 'ATVPDKIKX0DER', asin: 'B0CY2R5BY2', notes: "Lola's" }, {
    companyId: 92, marketplaceId: 'ATVPDKIKX0DER', version: '2026-12-16T10:00:00.000Z', userId: '7', reason: 'update notes',
  });
  const [sql] = renderInsertSql('dm_tracked_asins', [row]);
  assert.match(sql, /CAST\(ARRAY\['EAST'\] AS ARRAY\(varchar\)\), CAST\(ARRAY\['q4'\] AS ARRAY\(varchar\)\), 'Lola''s'/);
  assert.match(sql, /CAST\(TIMESTAMP '2026-12-02 07:49:47\.420' AS timestamp\(6\)\)/);
  assert.match(sql, /CAST\(TIMESTAMP '2026-12-16 10:00:00\.000' AS timestamp\(6\)\)\)$/);
});

test('writes retry Iceberg commit conflicts and nothing else', async () => {
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls < 3) throw new Error('Athena query failed. Reason: ICEBERG_COMMIT_ERROR: Failed to commit Iceberg update to table');
  };
  assert.equal(await executeWithRetry('INSERT ...', flaky, { baseDelayMs: 1 }), 3);

  let other = 0;
  await assert.rejects(
    executeWithRetry('INSERT ...', async () => { other += 1; throw new Error('SYNTAX_ERROR: line 1:1'); }, { baseDelayMs: 1 }),
    /SYNTAX_ERROR/,
  );
  assert.equal(other, 1);

  let always = 0;
  await assert.rejects(
    executeWithRetry('INSERT ...', async () => { always += 1; throw new Error('ICEBERG_COMMIT_ERROR'); }, { attempts: 4, baseDelayMs: 1 }),
    /ICEBERG_COMMIT_ERROR/,
  );
  assert.equal(always, 4);
  assert.ok(isCommitConflict(new Error('org.apache.iceberg.exceptions.CommitFailedException: Cannot commit')));
  assert.ok(!isCommitConflict(new Error('TABLE_NOT_FOUND')));
});
