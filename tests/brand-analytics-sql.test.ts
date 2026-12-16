import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { allowListedSql } from '../src/tools/athena_tools/tools/brand_analytics/_lakehouse';

/**
 * Guards for the Brand Analytics tool group, which runs entirely on Athena:
 *  - REPORT tools read Amazon report data from the lakehouse (lh_marts.ba_*,
 *    lh_marts.asin_revenue_class_daily, lh_aurora.*);
 *  - STATE tools list and write the MCP-owned state in the Brand Analytics Iceberg state tables
 *    (_state.ts), which report tools also join.
 * Nothing in the group may execute anything against ClickHouse.
 * The remaining assertions pin the bug classes earlier migrations uncovered; each produced plausible
 * numbers rather than an error.
 */

const groupRoot = path.join(process.cwd(), 'src/tools/athena_tools/tools/brand_analytics');

function toolDirs(): string[] {
  return fs
    .readdirSync(groupRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(groupRoot, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, 'register.ts')));
}

/** Comments mention the tables a query was ported from; strip them before scanning. */
function stripComments(text: string, ext: string): string {
  const withoutBlock = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
  return ext === '.sql'
    ? withoutBlock.replace(/--[^\n]*/g, ' ')
    : withoutBlock.replace(/^\s*\/\/[^\n]*/gm, ' ');
}

function readAll(dir: string, extensions: string[]): Array<{ file: string; text: string }> {
  return fs
    .readdirSync(dir)
    .filter((name) => extensions.includes(path.extname(name)))
    .map((name) => ({
      file: path.join(dir, name),
      text: stripComments(fs.readFileSync(path.join(dir, name), 'utf8'), path.extname(name)),
    }));
}

const registeredTools = toolDirs();

const REPORT_TOOLS = new Set([
  'analyze_repeat_purchases',
  'analyze_search_catalog_performance',
  'analyze_search_query_performance',
  'get_competitive_landscape',
  'get_conversion_leak_analysis',
  'get_cross_sell_opportunities',
  'get_keyword_funnel_metrics',
  'get_search_term_momentum',
  'growth_machine_diagnosis',
]);

test('every Brand Analytics tool is registered and classified', () => {
  // Update deliberately when adding or removing a tool.
  assert.equal(registeredTools.length, 23, `expected 23 registered tools, found ${registeredTools.length}`);
  const names = registeredTools.map((dir) => path.basename(dir));
  for (const tool of REPORT_TOOLS) assert.ok(names.includes(tool), `${tool} is not registered`);
});

const CLICKHOUSE_RELATION = /\b(?:etl|staging|analytics|app)\.\w+/g;
const CLICKHOUSE_CONSTRUCT = /\b(?:FINAL|SETTINGS|QUALIFY|lagInFrame|argMax|groupArray|groupUniqArray|ifNull|maxIf|anyIf|toNullable|toDate|count\(\))/g;

test('no Brand Analytics tool or helper touches ClickHouse', () => {
  const violations: string[] = [];
  const helperFiles = fs
    .readdirSync(groupRoot)
    .filter((name) => /^_.*\.ts$/.test(name))
    .map((name) => ({
      file: path.join(groupRoot, name),
      text: stripComments(fs.readFileSync(path.join(groupRoot, name), 'utf8'), '.ts'),
    }));
  const toolFiles = registeredTools.flatMap((dir) => readAll(dir, ['.ts', '.sql']));
  for (const { file, text } of [...helperFiles, ...toolFiles]) {
    const relative = path.relative(process.cwd(), file);
    if (/clients\/clickhouse|runClickHouseQuery|insertClickHouseJsonEachRow|_clickhouse'|clickHouseRowsAsValues/.test(text)) {
      violations.push(`${relative}: imports or calls the ClickHouse client`);
    }
    if (/\bexecuteBrandAnalyticsQuery\(/.test(text)) violations.push(`${relative}: calls the retired ClickHouse executor`);
    for (const ref of text.match(CLICKHOUSE_RELATION) ?? []) violations.push(`${relative}: ${ref}`);
    if (file.endsWith('.sql')) {
      for (const construct of text.match(CLICKHOUSE_CONSTRUCT) ?? []) {
        violations.push(`${relative}: ClickHouse construct ${construct}`);
      }
    }
  }
  assert.deepEqual(violations, [], `ClickHouse references in Brand Analytics:\n${violations.join('\n')}`);
});

test('state tools read and write the Iceberg state through _state.ts', () => {
  const stateTools = registeredTools.filter((dir) => !REPORT_TOOLS.has(path.basename(dir)));
  assert.equal(stateTools.length, 14);
  const violations: string[] = [];
  for (const dir of stateTools) {
    const reg = fs.readFileSync(path.join(dir, 'register.ts'), 'utf8');
    if (!/from '\.\.\/_state'/.test(reg)) violations.push(`${path.basename(dir)}: does not use _state.ts`);
    // State is append-only: no UPDATE / DELETE / MERGE anywhere in the group.
    for (const { file, text } of readAll(dir, ['.ts', '.sql'])) {
      if (/\b(?:DELETE\s+FROM|UPDATE\s+\w+\s+SET|MERGE\s+INTO)\b/i.test(text)) {
        violations.push(`${path.relative(process.cwd(), file)}: mutates state in place`);
      }
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('tool.json descriptions name no retired tables', () => {
  // Descriptions are read by the model at call time; a stale table name there is a live instruction.
  const violations: string[] = [];
  for (const dir of registeredTools) {
    const manifest = path.join(dir, 'tool.json');
    if (!fs.existsSync(manifest)) continue;
    const text = fs.readFileSync(manifest, 'utf8');
    const stale = text.match(/\b\w*_iceberg\.\w+/g) ?? [];
    if (REPORT_TOOLS.has(path.basename(dir))) stale.push(...(text.match(/\betl\.(?:asin_revenue_class_daily|ba_search_(?:query|catalog)_\w+|ba_search_terms\w*|ba_asin_attributes)\b/g) ?? []));
    for (const name of stale) violations.push(`${path.relative(process.cwd(), manifest)}: ${name}`);
  }
  assert.deepEqual(violations, [], `stale table names:\n${violations.join('\n')}`);
});

test('ranked output uses the rank column, not a re-sorted duplicate ORDER BY', () => {
  // row_number() OVER (ORDER BY <sort>) plus a separate final ORDER BY <sort> lets the two break
  // ties independently. Observed live: a "top 3" that returned ranks 184, 183, 182.
  const violations: string[] = [];
  for (const dir of registeredTools) {
    for (const { file, text } of readAll(dir, ['.sql'])) {
      if (!/\brow_number\(\)[\s\S]{0,400}?AS\s+["`]rank["`]/i.test(text)) continue;
      const finalOrderBy = text.match(/ORDER BY[\s\S]*$/i)?.[0] ?? '';
      if (!/ORDER BY\s+["`]rank["`]/i.test(finalOrderBy)) violations.push(path.relative(process.cwd(), file));
    }
  }
  assert.deepEqual(violations, [], `computed a rank but did not order by it:\n${violations.join('\n')}`);
});

test('SQL assets declare no malformed template tokens', () => {
  const violations: string[] = [];
  for (const dir of registeredTools) {
    for (const { file, text } of readAll(dir, ['.sql'])) {
      const stray = text.match(/\{\{[^}]*$|^[^{]*\}\}/gm) ?? [];
      const unbalanced = stray.filter((s) => s.includes('{{') !== s.includes('}}'));
      if (unbalanced.length > 0) violations.push(`${path.relative(process.cwd(), file)}: ${unbalanced.join(' | ')}`);
    }
  }
  assert.deepEqual(violations, [], `malformed template tokens:\n${violations.join('\n')}`);
});

test('no {{placeholder}} sits inside a SQL comment', () => {
  // A placeholder inside a -- comment is still substituted; a multi-line value breaks the SQL.
  const violations: string[] = [];
  for (const dir of registeredTools) {
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.sql'))) {
      const raw = fs.readFileSync(path.join(dir, name), 'utf8');
      const comments = raw.split('\n').filter((l) => l.trim().startsWith('--')).join('\n');
      if (/\{\{\w+\}\}/.test(comments)) violations.push(`${path.basename(dir)}/${name}`);
    }
  }
  assert.deepEqual(violations, [], `placeholders inside comments:\n${violations.join('\n')}`);
});

test('revenue/Pareto classification is read only from the dated daily table', () => {
  // ba_asin_attributes and the enriched ba_search_* tables carry a class from the rolling 30-day
  // classification, recomputed on every rebuild; a historical week came back with TODAY's class.
  // The class must come from the `asin_revenue_class` CTE over lh_marts.asin_revenue_class_daily.
  const classColumn = /(?:revenue_abcd_class|pareto_abc_class)/;
  const liveClassSources = new Set([
    'lh_marts.ba_asin_attributes',
    'lh_marts.ba_search_query_performance',
    'lh_marts.ba_search_catalog_performance',
    'lh_marts.sku_classification_last30',
  ]);
  const violations: string[] = [];
  for (const dir of registeredTools) {
    for (const { file, text } of readAll(dir, ['.sql'])) {
      if (!classColumn.test(text)) continue;
      const relative = path.relative(process.cwd(), file);
      const bound = new Map<string, string>();
      for (const [, table, alias] of text.matchAll(/(?:FROM|JOIN)\s+(lh_marts\.\w+)\s+(?:AS\s+)?(\w+)/gi)) {
        if (liveClassSources.has(table.toLowerCase())) bound.set(alias, table);
      }
      for (const [, alias] of text.matchAll(/\b(\w+)\.(?:revenue_abcd_class|pareto_abc_class)\b/g)) {
        const table = bound.get(alias);
        if (table) violations.push(`${relative}: reads ${alias}.<class> off the live ${table}`);
      }
      if (/sku_classification_last30/.test(text)) violations.push(`${relative}: references the rolling classification`);
      if (!/\{\{\s*asin_class_cte_sql\s*\}\}/.test(text)) {
        violations.push(`${relative}: uses class columns without the {{asin_class_cte_sql}} token`);
      }
    }
  }
  assert.deepEqual([...new Set(violations)], [], `classification must come from asin_revenue_class_daily:\n${violations.join('\n')}`);
});

test('queries that expose a class column also expose classification_as_of', () => {
  // The class is a point-in-time fact rebuilt daily; a response carrying it must carry the as-of date.
  const exposesClass = new Set([
    'analyze_search_query_performance/query.sql',
    'analyze_search_catalog_performance/query.sql',
    'get_conversion_leak_analysis/query.sql',
    'get_search_term_momentum/query.sql',
    'analyze_repeat_purchases/query.sql',
    'get_cross_sell_opportunities/query.sql',
  ]);
  const filtersOnly = new Set([
    'analyze_search_query_performance/query_grouped.sql',
    'get_search_term_momentum/query_grouped.sql',
    'get_keyword_funnel_metrics/query.sql',
    'get_keyword_funnel_metrics/query_grouped.sql',
  ]);
  const usingCte: string[] = [];
  const missingAsOf: string[] = [];
  const unexpectedAsOf: string[] = [];
  for (const dir of registeredTools) {
    for (const { file, text } of readAll(dir, ['.sql'])) {
      if (!/\{\{\s*asin_class_cte_sql\s*\}\}/.test(text)) continue;
      const id = `${path.basename(dir)}/${path.basename(file)}`;
      usingCte.push(id);
      const hasAsOf = /classification_as_of/.test(text);
      if (exposesClass.has(id) && !hasAsOf) missingAsOf.push(id);
      if (filtersOnly.has(id) && hasAsOf) unexpectedAsOf.push(id);
    }
  }
  assert.deepEqual(usingCte.sort(), [...exposesClass, ...filtersOnly].sort());
  assert.deepEqual(missingAsOf, [], `class exposed without classification_as_of:\n${missingAsOf.join('\n')}`);
  assert.deepEqual(unexpectedAsOf, [], `filter-only query returns classification_as_of:\n${unexpectedAsOf.join('\n')}`);
});

test('Top Search Terms are sourced by marketplace, never by the caller company', () => {
  // Amazon returns the same Top Search Terms to every seller in a marketplace, and each marketplace is
  // stored once under whichever company loaded it; filtering by the caller's company hid most
  // marketplaces (company 106 "had no US").
  for (const tool of ['get_competitive_landscape', 'get_search_term_momentum']) {
    for (const file of ['query.sql', 'query_grouped.sql']) {
      const sql = stripComments(fs.readFileSync(path.join(groupRoot, tool, file), 'utf8'), '.sql');
      assert.match(sql, /lh_marts\.ba_search_terms_current/, `${tool}/${file} must read the lakehouse search terms`);
      assert.match(sql, /\{\{st_source_scope_sql\}\}/, `${tool}/${file} must use the marketplace scope`);
      assert.doesNotMatch(sql, /ba_search_terms_current\s+(?:AS\s+)?\w+\s+WHERE\s+contains\(\{\{company_ids_array\}\}/, `${tool}/${file} filters by the caller company`);
    }
    const reg = fs.readFileSync(path.join(groupRoot, tool, 'register.ts'), 'utf8');
    assert.match(reg, /st_source_scope_sql: searchTermsSourceScopeSql\(/, `${tool} must render the marketplace scope`);
    assert.match(reg, /from '\.\.\/_lakehouse'/, `${tool} must use the Athena scope helper`);
  }
  const mom = stripComments(fs.readFileSync(path.join(groupRoot, 'get_search_term_momentum', 'query.sql'), 'utf8'), '.sql');
  assert.doesNotMatch(mom, /top3\.company_id/, 'the marketplace-wide top-3 joins SQP without company');
});

test('growth_machine PPC leg reads only the Ads serving table, SP EXACT targets', () => {
  const dir = path.join(groupRoot, 'growth_machine_diagnosis');
  const sql = stripComments(fs.readFileSync(path.join(dir, 'ppc_athena.sql'), 'utf8'), '.sql');
  const tables = [...sql.matchAll(/FROM\s+("[^"]+"\.)?"?([a-z_]+)"?\."?([a-z_]+)"?/gi)].map((m) => `${m[2]}.${m[3]}`);
  assert.deepEqual([...new Set(tables)], ['amazon_ads.ads_dataset']);
  assert.match(sql, /company_id = \{\{company_id\}\}/, 'must be tenant-scoped');
  assert.match(sql, /amazon_marketplace_id = \{\{marketplace_id_literal\}\}/);
  assert.match(sql, /match_type = 'EXACT'/, 'only EXACT targets map to a search term');
  // Conversion rows carry no keyword text: rebuild it from target_keyword_id.
  assert.match(sql, /LEFT JOIN kw_dim AS k ON k\.target_keyword_id = sp\.target_keyword_id/);
  for (const file of ['query.sql', 'query_grouped.sql']) {
    const raw = fs.readFileSync(path.join(dir, file), 'utf8');
    const body = stripComments(raw, '.sql');
    assert.match(body, /FROM \(\{\{ppc_rows_sql\}\}\) AS ppc_src/, `${file} must read the PPC rows`);
    assert.equal((body.match(/\{\{ppc_rows_sql\}\}/g) ?? []).length, 1, `${file}: ppc_rows_sql must appear once`);
    // PPC-driven signals are NULL, not false, when no EXACT target exists (CASE without ELSE).
    for (const sig of ['sig_cart_leak', 'sig_bleeder', 'sig_proven_winner', 'sig_cannibalization']) {
      const m = body.match(new RegExp(`CASE WHEN f\\.ppc_evaluated\\b((?:(?!CASE WHEN)[\\s\\S])*?)END AS ${sig}\\b`));
      assert.ok(m, `${file}: ${sig} must be gated on ppc_evaluated`);
      assert.doesNotMatch(m![1], /\bELSE\b/, `${file}: ${sig} must stay NULL when not evaluated`);
    }
  }
});

test('growth_machine organic-share signals use the ASIN purchase share and NULL when unknown', () => {
  const dir = path.join(groupRoot, 'growth_machine_diagnosis');
  for (const file of ['query.sql', 'query_grouped.sql']) {
    const body = stripComments(fs.readFileSync(path.join(dir, file), 'utf8'), '.sql');
    // total_purchase_rate is the MARKET conversion rate; it must never feed the share column.
    assert.match(body, /avg\(asin_purchase_share\) AS sqp_brand_purchase_share/, file);
    assert.match(body, /avg\(total_purchase_rate\) AS sqp_market_purchase_rate/, file);
    assert.doesNotMatch(body, /total_purchase_rate\) AS sqp_brand_purchase_share/, file);
    assert.doesNotMatch(body, /coalesce\(f\.sqp_brand_purchase_share, 0\)/, file);
    for (const sig of ['sig_proven_winner', 'sig_cannibalization', 'sig_defend']) {
      const m = body.match(new RegExp(`CASE WHEN [^\\n]*f\\.sqp_brand_purchase_share IS NOT NULL THEN((?:(?!CASE WHEN)[\\s\\S])*?)END AS ${sig}\\b`));
      assert.ok(m, `${file}: ${sig} must be NULL when organic share is unknown`);
      assert.doesNotMatch(m![1], /\bELSE\b/, `${file}: ${sig}`);
    }
    assert.doesNotMatch(body, /ba_ppc_search_terms_weekly/, `${file} reads the dropped PPC table`);
  }
});

test('allowListedSql only renders allow-listed dimensions', () => {
  const dimensions = { company: 'company_id', week: 'date_trunc(\'week\', week_start)' } as const;
  assert.equal(allowListedSql('week', dimensions, 'company'), "date_trunc('week', week_start)");
  assert.equal(allowListedSql('company_id; DROP TABLE', dimensions, 'company'), 'company_id');
});
