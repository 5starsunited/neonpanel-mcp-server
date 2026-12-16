import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { renderAll } from '../scripts/render-ba-state-ddl';
import {
  BA_STATE_TABLES,
  athenaInClause,
  baStateTableRef,
  latestStateSql,
  marketplaceTokenFilterSql,
  renderDeactivateCompanyStateSql,
  renderResolveMarketplaceIdsSql,
  renderStateInsertSql,
  rygThresholdPivotSql,
  stateColumns,
  type BaStateTable,
} from '../src/tools/athena_tools/tools/brand_analytics/_state';
import { athenaLiteral } from '../src/tools/athena_tools/tools/brand_analytics/_sql';
import { intentTermsFilterClauseSql, termIntentsCteSql } from '../src/tools/athena_tools/tools/brand_analytics/_lakehouse';
import { loadGrowthMachineStateSql } from '../src/tools/athena_tools/tools/brand_analytics/growth_machine_diagnosis/state';

const ddlDir = path.join(process.cwd(), 'athena_ddl', 'brand_analytics_state');
const NO_CLICKHOUSE = /\b(?:etl|staging|analytics)\.\w+|\bFINAL\b|ifNull|maxIf|anyIf|groupUniqArray|toNullable|toDate\(/;

function fullRow(table: BaStateTable, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const sample: Record<string, unknown> = {};
  for (const [name, type] of BA_STATE_TABLES[table].columns) {
    sample[name] =
      type === 'bigint' ? 7 : type === 'double' ? 0.5 : type === 'boolean' ? true : type === 'date' ? '2026-11-01'
        : type === 'timestamp' ? '2026-12-16T10:00:00.123Z' : type === 'array(varchar)' ? ['B0X'] : 'v';
  }
  return { ...sample, ...overrides };
}

test('the checked-in Athena DDL matches BA_STATE_TABLES', () => {
  const expected = renderAll();
  const actual = fs.readdirSync(ddlDir).filter((name) => name.endsWith('.sql')).sort();
  assert.deepEqual(actual, Object.keys(expected).sort(), 'DDL file set drifted: run npx tsx scripts/render-ba-state-ddl.ts');
  for (const [name, text] of Object.entries(expected)) {
    assert.equal(fs.readFileSync(path.join(ddlDir, name), 'utf8'), text, `${name} drifted: re-render it`);
  }
  for (const table of Object.keys(BA_STATE_TABLES) as BaStateTable[]) {
    const ddl = expected[Object.keys(expected).find((n) => n.endsWith(`_${table}.table.sql`))!];
    assert.match(ddl, /'table_type' = 'ICEBERG'/);
    assert.match(ddl, new RegExp(`LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/brand_analytics_iceberg/brand_analytics_iceberg/${table}/'`));
    assert.match(ddl, /\bversion\s+timestamp\b/);
    assert.match(ddl, /\bis_active\s+boolean\b/);
  }
});

test('every state table has a version and an is_active column and a key made of its columns', () => {
  for (const [table, spec] of Object.entries(BA_STATE_TABLES)) {
    const names = spec.columns.map(([name]) => name);
    assert.ok(names.includes('version') && names.includes('is_active'), table);
    assert.equal(new Set(names).size, names.length, `${table}: duplicate column`);
    for (const part of spec.key) assert.ok(names.includes(part.column), `${table}: key column ${part.column}`);
  }
});

test('latestStateSql picks the newest version per key before applying the tombstone', () => {
  const sql = latestStateSql('ba_analytics_watchlist', { where: 'company_id IN (106)' });
  assert.match(sql, /FROM brand_analytics_iceberg\.ba_analytics_watchlist\n\s+WHERE \(company_id IN \(106\)\)/);
  assert.match(
    sql,
    /row_number\(\) OVER \(PARTITION BY company_id, marketplace_id, lower\(watchlist_name\) ORDER BY version DESC\) AS state_rn/,
  );
  // The active filter sits outside the ranking, so a tombstone hides the key instead of
  // resurfacing an older active version.
  assert.match(sql, /\) AS versions\n {2}WHERE state_rn = 1 AND is_active\n\)$/);
  assert.doesNotMatch(latestStateSql('ba_analytics_watchlist', { activeOnly: false }), /AND is_active/);
  assert.match(latestStateSql('ba_ryg_thresholds'), /PARTITION BY coalesce\(company_id, 0\), tool, signal_group, metric, color/);
  assert.match(latestStateSql('ba_search_term_to_intent'), /PARTITION BY company_id, lower\(search_term\), intent_id/);
  assert.match(latestStateSql('ba_sqp_query_details_uploads'), /PARTITION BY company_id, marketplace_id, lower\(keyword\), period_start/);
  for (const table of Object.keys(BA_STATE_TABLES) as BaStateTable[]) {
    assert.doesNotMatch(latestStateSql(table), NO_CLICKHOUSE, table);
    assert.match(latestStateSql(table), new RegExp(`SELECT ${stateColumns(table).join(', ')}\\n`));
  }
});

test('renderStateInsertSql renders typed Athena literals for every column type', () => {
  const [sql] = renderStateInsertSql('ba_analytics_watchlist', [
    fullRow('ba_analytics_watchlist', {
      company_id: 106,
      marketplace_id: 'ATVPDKIKX0DER',
      watchlist_name: "Bob's \\ list",
      entity_ids: ['B0A', "B0'B"],
      last_run_at: null,
      is_active: false,
      created_at: '2026-01-02 03:04:05.678',
      version: '2026-12-16T10:00:00.123Z',
    }),
  ]);
  assert.match(
    sql,
    /^INSERT INTO brand_analytics_iceberg\.ba_analytics_watchlist \(company_id, marketplace_id, watchlist_name, grain, entity_ids, cadence, focus, owner, last_run_at, is_active, created_at, updated_at, created_by, updated_by, notes, version\)\nVALUES\n\(/,
  );
  assert.match(sql, /\(CAST\(106 AS bigint\), 'ATVPDKIKX0DER', 'Bob''s \\ list', 'v', CAST\(ARRAY\['B0A', 'B0''B'\] AS ARRAY\(varchar\)\)/);
  assert.match(sql, /CAST\(NULL AS timestamp\(6\)\), FALSE, CAST\(TIMESTAMP '2026-01-02 03:04:05\.678' AS timestamp\(6\)\)/);
  assert.match(sql, /CAST\(TIMESTAMP '2026-12-16 10:00:00\.123' AS timestamp\(6\)\)\)$/);

  const [uploads] = renderStateInsertSql('ba_sqp_query_details_uploads', [
    fullRow('ba_sqp_query_details_uploads', { total_impressions: null, total_click_rate: 0.125, period_start: '2026-11-02' }),
  ]);
  assert.match(uploads, /DATE '2026-11-02'/);
  assert.match(uploads, /CAST\(NULL AS bigint\)/);
  assert.match(uploads, /CAST\(0\.125 AS double\)/);
  assert.doesNotMatch(uploads, NO_CLICKHOUSE);
});

test('renderStateInsertSql rejects missing or unknown columns and bad values', () => {
  const row = fullRow('ba_competitor_asins');
  delete row.priority;
  assert.throws(() => renderStateInsertSql('ba_competitor_asins', [row]), /missing column priority/);
  assert.throws(() => renderStateInsertSql('ba_competitor_asins', [fullRow('ba_competitor_asins', { marketplace: 'US' })]), /unknown column marketplace/);
  assert.throws(() => renderStateInsertSql('ba_competitor_asins', [fullRow('ba_competitor_asins', { added_at: 'yesterday' })]), /Not a timestamp/);
  assert.throws(() => renderStateInsertSql('ba_competitor_asins', [fullRow('ba_competitor_asins', { priority: 'high' })]), /Not a number/);
  assert.deepEqual(renderStateInsertSql('ba_competitor_asins', []), []);
});

test('renderStateInsertSql keeps the last row per business key (case-insensitive where the key is)', () => {
  const statements = renderStateInsertSql('ba_analytics_watchlist', [
    fullRow('ba_analytics_watchlist', { watchlist_name: 'Core', notes: 'first' }),
    fullRow('ba_analytics_watchlist', { watchlist_name: 'core', notes: 'second' }),
    fullRow('ba_analytics_watchlist', { watchlist_name: 'Other', notes: 'third' }),
  ]);
  assert.equal(statements.length, 1);
  assert.doesNotMatch(statements[0], /'first'/);
  assert.match(statements[0], /'second'/);
  assert.match(statements[0], /'third'/);
  // Distinct marketplaces are distinct keys.
  const both = renderStateInsertSql('ba_competitor_asins', [
    fullRow('ba_competitor_asins', { marketplace_id: 'A' }),
    fullRow('ba_competitor_asins', { marketplace_id: 'B' }),
  ]);
  assert.equal((both[0].match(/^\(/gm) ?? []).length, 2);
});

test('renderStateInsertSql splits large writes under the Athena statement limit', () => {
  const rows = Array.from({ length: 1000 }, (_, i) =>
    fullRow('ba_search_term_to_intent', { id: i, search_term: `term ${i} ${'x'.repeat(280)}` }),
  );
  const statements = renderStateInsertSql('ba_search_term_to_intent', rows);
  assert.ok(statements.length > 1);
  let tuples = 0;
  for (const statement of statements) {
    assert.ok(Buffer.byteLength(statement) < 262_144, 'statement exceeds Athena limit');
    assert.match(statement, /^INSERT INTO brand_analytics_iceberg\.ba_search_term_to_intent /);
    tuples += (statement.match(/^\(CAST/gm) ?? []).length;
  }
  assert.equal(tuples, 1000);
});

test('long arrays are built in chunks of at most 250 elements', () => {
  const ids = Array.from({ length: 600 }, (_, i) => `B${i}`);
  const sql = athenaLiteral(ids, 'array(varchar)');
  assert.match(sql, /^concat\(CAST\(ARRAY\[/);
  assert.equal((sql.match(/CAST\(ARRAY\[/g) ?? []).length, 3);
  assert.equal(athenaLiteral([], 'array(varchar)'), 'CAST(ARRAY[] AS ARRAY(varchar))');
});

test('deactivate renders a count and an INSERT ... SELECT tombstone copy of the active rows', () => {
  const { countSql, insertSql } = renderDeactivateCompanyStateSql({
    table: 'ba_analytics_watchlist',
    companyId: 106,
    version: '2026-12-16T10:00:00.000Z',
  });
  assert.match(countSql, /^SELECT count\(\*\) AS n FROM \(/);
  assert.match(countSql, /WHERE \(company_id = 106\)/);
  assert.match(countSql, /WHERE state_rn = 1 AND is_active/);
  assert.match(
    insertSql,
    /^INSERT INTO brand_analytics_iceberg\.ba_analytics_watchlist \(company_id, marketplace_id, watchlist_name, grain, entity_ids, cadence, focus, owner, last_run_at, is_active, created_at, updated_at, created_by, updated_by, notes, version\)\nSELECT company_id, marketplace_id, watchlist_name, grain, entity_ids, cadence, focus, owner, last_run_at, FALSE AS is_active, created_at, updated_at, created_by, updated_by, notes, CAST\(TIMESTAMP '2026-12-16 10:00:00\.000' AS timestamp\(6\)\) AS version\nFROM \(/,
  );
  // The seeded system defaults (company_id NULL) are never part of a company reset.
  const ryg = renderDeactivateCompanyStateSql({ table: 'ba_ryg_thresholds', companyId: 106, version: '2026-12-16T10:00:00Z' });
  assert.match(ryg.countSql, /WHERE \(company_id = 106\)/);
  assert.doesNotMatch(ryg.countSql, /IS NULL/);
  const scoped = renderDeactivateCompanyStateSql({
    table: 'ba_competitor_asins',
    companyId: 7,
    version: '2026-12-16T10:00:00Z',
    extraWhereSql: "marketplace_id = 'A'",
  });
  assert.match(scoped.insertSql, /WHERE \(company_id = 7 AND \(marketplace_id = 'A'\)\)/);
  assert.throws(() => renderDeactivateCompanyStateSql({ table: 'ba_competitor_asins', companyId: 0, version: 'x' }), /positive company_id/);
});

test('marketplace resolution reads the lakehouse and prefers the real Amazon marketplace', () => {
  assert.equal(renderResolveMarketplaceIdsSql(['', ' ']), null);
  const sql = renderResolveMarketplaceIdsSql(['US', ' us', "U'K"])!;
  assert.match(sql, /FROM lh_marts\.ba_marketplaces/);
  assert.match(sql, /lower\(country_code\) IN \('us', 'u''k'\)/);
  assert.match(sql, /ORDER BY \(marketplace_id = 'A2ZV50J4W1RKNI' OR coalesce\(marketplace_name, ''\) LIKE 'Non-Amazon%'\), marketplace_id$/);
});

test('list filters render Athena booleans and escaping', () => {
  assert.equal(athenaInClause(undefined, 'w.grain'), 'TRUE');
  assert.equal(athenaInClause(["it's"], 'w.owner'), "w.owner IN ('it''s')");
  assert.equal(athenaInClause(['Core'], 'w.watchlist_name', true), "lower(w.watchlist_name) IN ('core')");
  assert.equal(marketplaceTokenFilterSql([], 'w.marketplace_id', 'mk'), 'TRUE');
  assert.equal(
    marketplaceTokenFilterSql(['US'], 'w.marketplace_id', 'mk'),
    "lower(w.marketplace_id) IN ('us') OR lower(coalesce(mk.country_code, '')) IN ('us')",
  );
});

test('intent helpers read the Iceberg intent state, not ClickHouse', () => {
  const cte = termIntentsCteSql([106, 103]);
  assert.match(cte, /^term_intents AS \(/);
  assert.match(cte, new RegExp(`FROM \\(\\n[\\s\\S]*FROM ${baStateTableRef('ba_search_term_to_intent').replace('.', '\\.')}\\n\\s+WHERE \\(company_id IN \\(106, 103\\)\\)`));
  assert.match(cte, /LEFT JOIN \([\s\S]*brand_analytics_iceberg\.ba_user_intents\n/);
  assert.match(cte, /array_sort\(array_distinct\(array_agg\(sti\.intent_id\)\)\) AS intent_ids/);
  assert.match(cte, /ORDER BY confidence DESC, intent_id ASC\) AS rn_primary/);
  assert.doesNotMatch(cte, NO_CLICKHOUSE);
  assert.match(termIntentsCteSql([]), /WHERE \(FALSE\)/);

  assert.equal(intentTermsFilterClauseSql([106], [], 'k'), 'TRUE');
  assert.equal(intentTermsFilterClauseSql([106], ['Bad Slug!'], 'k'), 'TRUE');
  const filter = intentTermsFilterClauseSql([106], ['heel_pain', 'Bad Slug!'], 'sqp.search_query');
  assert.match(filter, /^lower\(sqp\.search_query\) IN \(\n\s+SELECT lower\(m\.search_term\) FROM \(/);
  assert.match(filter, /WHERE m\.intent_id IN \('heel_pain'\)\)$/);
});

test('RYG pivot prefers the company override and keeps missing thresholds NULL', () => {
  const sql = rygThresholdPivotSql({
    companyId: 106,
    tools: ['sqp', 'global'],
    columns: [
      { alias: 'str_g', tool: 'sqp', signalGroup: 'strength', metric: 'click_share', color: 'green' },
      { alias: 'trend_r', signalGroup: 'trend', metric: 'delta', color: 'red' },
    ],
    alias: 'thr',
  });
  assert.match(sql, /max\(threshold_value\) FILTER \(WHERE tool = 'sqp' AND signal_group = 'strength' AND metric = 'click_share' AND color = 'green'\) AS str_g/);
  assert.match(sql, /max\(threshold_value\) FILTER \(WHERE signal_group = 'trend' AND metric = 'delta' AND color = 'red'\) AS trend_r/);
  assert.match(sql, /WHERE \(company_id = 106 OR company_id IS NULL\)/);
  assert.match(sql, /ORDER BY CASE WHEN company_id IS NOT NULL THEN 0 ELSE 1 END, updated_at DESC\) AS rn/);
  assert.match(sql, /WHERE tool IN \('sqp', 'global'\)/);
  assert.match(sql, /\) AS thr$/);
  assert.doesNotMatch(sql, NO_CLICKHOUSE);
  assert.throws(() => rygThresholdPivotSql({ companyId: 106, tools: [], columns: [], alias: 'x; DROP' }), /alias/);
});

test('growth machine state is joined from the Iceberg state as subqueries', () => {
  const state = loadGrowthMachineStateSql({
    companyId: 106,
    marketplaceId: 'ATVPDKIKX0DER',
    periodStart: '2026-10-01',
    periodEnd: '2026-10-31',
    keywords: [],
    intentIds: ['heel_pain'],
    useTracked: true,
    useCompetitors: true,
  });
  assert.match(state.tracked_keywords_sql, /brand_analytics_iceberg\.ba_tracked_search_terms\n\s+WHERE \(company_id = 106 AND marketplace_id = 'ATVPDKIKX0DER'\)[\s\S]*\) AS tracked$/);
  assert.match(state.intent_keywords_sql, /WHERE m\.intent_id IN \('heel_pain'\)\n\) AS intent_kw$/);
  assert.equal(state.intent_filter_active, 'TRUE');
  assert.match(state.competitor_registry_sql, /c\.competitor_asin AS asin, c\.against_my_asin AS against_my_asin[\s\S]*\) AS registry$/);
  assert.match(state.screenshots_sql, /u\.period_start <= DATE '2026-10-31'\n\s+AND u\.period_end >= DATE '2026-10-01'/);
  assert.match(state.screenshots_sql, /format_datetime\(max\(uploaded_at\), 'yyyy-MM-dd HH:mm:ss\.SSS'\) AS ss_uploaded_at/);
  assert.match(state.thresholds_sql, /tool IN \('growth_machine', 'sqp', 'scp', 'global'\)/);
  for (const sql of Object.values(state)) assert.doesNotMatch(sql, NO_CLICKHOUSE);

  const off = loadGrowthMachineStateSql({
    companyId: 106,
    marketplaceId: 'ATVPDKIKX0DER',
    periodStart: '2026-10-01',
    periodEnd: '2026-10-31',
    keywords: ['donut pillow'],
    intentIds: [],
    useTracked: true,
    useCompetitors: false,
  });
  assert.match(off.tracked_keywords_sql, /WHERE FALSE\) AS tracked$/);
  assert.match(off.competitor_registry_sql, /AS registry$/);
  assert.equal(off.intent_filter_active, 'FALSE');
  assert.throws(
    () => loadGrowthMachineStateSql({ ...{ companyId: 106, marketplaceId: 'A', keywords: [], intentIds: [], useTracked: false, useCompetitors: false }, periodStart: 'x', periodEnd: '2026-01-01' }),
    /YYYY-MM-DD/,
  );
});
