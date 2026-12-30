import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { renderSqlTemplate } from '../src/tools/athena_tools/runtime/render-sql';

// Runs the real query.sql against synthetic Marketing Stream rows. DuckDB stands in for Athena:
// macros supply the few Trino functions it lacks, and only the table name and date_add differ.
const template = fs.readFileSync(
  path.join(
    process.cwd(),
    'src/tools/athena_tools/tools/amazon_advertising/analyze_campaign_performance/query.sql',
  ),
  'utf8',
);

const GROUPS = [
  'campaign_name', 'ad_group_name', 'placement', 'match_type', 'dataset', 'target_keyword',
  'advertised_asin', 'product_family', 'brand', 'company', 'marketplace',
];
const list = (values: string[] = []) =>
  `CAST([${values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ')}] AS VARCHAR[])`;

type Options = {
  groupBy: string[];
  keywords?: string[];
  keywordMatch?: string;
  matchTypes?: string[];
  asins?: string[];
};
type Row = Record<string, unknown>;

let instance: DuckDBInstance;
let db: DuckDBConnection;

async function run(options: Options): Promise<Row[]> {
  const sql = renderSqlTemplate(template, {
    catalog: 'awsdatacatalog',
    company_ids_array: 'CAST([1] AS BIGINT[])',
    campaign_types_array: list(),
    marketplaces_array: list(),
    campaign_names_array: list(),
    ad_group_names_array: list(),
    target_keywords_array: list(options.keywords),
    keyword_match_type_sql: `'${options.keywordMatch ?? 'contains'}'`,
    placements_array: list(),
    match_types_array: list(options.matchTypes),
    asins_array: list(options.asins),
    product_families_array: list(),
    brands_array: list(),
    start_date_sql: "DATE '2026-12-01'",
    end_date_sql: "DATE '2026-12-07'",
    periods_back: 4,
    period_expr: 'CAST(NULL AS VARCHAR)',
    sort_column: 'cost_usd',
    sort_direction: 'DESC',
    limit_top_n: 100,
    ...Object.fromEntries(GROUPS.map((g) => [`group_by_${g}`, options.groupBy.includes(g) ? 1 : 0])),
  })
    .replaceAll('"awsdatacatalog"."amazon_ads"."ads_dataset"', 'ads_dataset')
    .replaceAll('date_add(', 'trino_date_add(');
  const rows = (await db.runAndReadAll(sql)).getRowObjectsJson() as Row[];
  return rows.map((row) => ({
    ...row,
    cost_usd: Number(row.cost_usd),
    attributed_sales_usd: Number(row.attributed_sales_usd),
    conversions: Number(row.conversions),
    clicks: Number(row.clicks),
  }));
}

const total = (rows: Row[], field: string) => rows.reduce((sum, row) => sum + Number(row[field]), 0);

before(async () => {
  instance = await DuckDBInstance.create(':memory:');
  db = await instance.connect();
  await db.run(`
    SET lambda_syntax = 'ENABLE_SINGLE_ARROW';
    CREATE MACRO any_match(l, f) AS len(list_filter(l, f)) > 0;
    CREATE MACRO cardinality(l) AS len(l);
    CREATE MACRO trino_date_add(unit, n, d) AS
      CAST(d + CASE unit WHEN 'week' THEN to_days(CAST(7 * n AS INTEGER)) ELSE to_days(CAST(n AS INTEGER)) END AS DATE);
    CREATE TABLE ads_dataset (
      company_id BIGINT, dataset VARCHAR, time_window_start TIMESTAMP, campaign_id VARCHAR,
      campaign_name VARCHAR, ad_group_name VARCHAR, target_keyword_id VARCHAR, target_keyword VARCHAR,
      match_type VARCHAR, placement VARCHAR, currency VARCHAR, currency_rate DOUBLE,
      advertised_asin VARCHAR, purchased_asin VARCHAR, impressions BIGINT, clicks BIGINT, cost DOUBLE,
      attributed_sales DOUBLE, conversions BIGINT, attributed_units_ordered BIGINT,
      product_family VARCHAR, brand VARCHAR, marketplace VARCHAR, marketplace_country_code VARCHAR,
      marketplace_country VARCHAR
    );
  `);
  const row = (
    company: number, day: number, id: string | null, keyword: string | null, match: string | null,
    purchased: string, clicks: number, cost: number, sales: number, orders: number,
    dataset = 'sponsored_products',
  ) => {
    const q = (v: string | null) => (v === null ? 'NULL' : `'${v}'`);
    return `(${company}, '${dataset}', TIMESTAMP '2026-12-0${day} 00:00:00', 'c1', 'Campaign', 'Group',
      ${q(id)}, ${q(keyword)}, ${q(match)}, 'Top of Search on-Amazon', 'USD', NULL, 'ASIN-A',
      ${q(purchased)}, ${clicks * 10}, ${clicks}, ${cost}, ${sales}, ${orders}, ${orders},
      'Rings', 'Brand', 'Amazon.com', 'US', 'United States')`;
  };
  await db.run(`INSERT INTO ads_dataset VALUES
    ${[
      // k1: two traffic days (the lookup must not duplicate sales), conversions without text.
      row(1, 1, 'k1', 'ring sizer', 'EXACT', 'ASIN-A', 10, 10, 0, 0),
      row(1, 2, 'k1', 'ring sizer', 'EXACT', 'ASIN-A', 20, 20, 0, 0),
      row(1, 2, 'k1', null, null, 'ASIN-A', 0, 0, 90, 3),
      row(1, 3, 'k1', null, null, 'ASIN-B', 0, 0, 30, 1),
      // k2: same text, different match type.
      row(1, 1, 'k2', 'ring sizer', 'BROAD', 'ASIN-A', 5, 5, 0, 0),
      row(1, 1, 'k2', '', '', 'ASIN-A', 0, 0, 7, 1),
      // k3: spend that genuinely never sold.
      row(1, 1, 'k3', 'donut pillow', 'EXACT', 'ASIN-A', 8, 8, 0, 0),
      // Sales that cannot be attributed: unknown id, and no id at all.
      row(1, 1, 'k-unknown', null, null, 'ASIN-A', 0, 0, 11, 1),
      row(1, 1, null, null, null, 'ASIN-A', 0, 0, 13, 1),
      // Another tenant naming the same unknown id must not label company 1's sales.
      row(2, 1, 'k-unknown', 'other tenant keyword', 'EXACT', 'ASIN-Z', 9, 9, 99, 9),
      // Organic rows are never ad performance.
      row(1, 1, null, null, null, 'ASIN-A', 0, 0, 1000, 50, 'placed_orders'),
    ].join(',\n')}`);
});

after(() => {
  db?.closeSync();
  instance?.closeSync();
});

test('keyword rows carry the sales of their conversion events', async () => {
  const rows = await run({ groupBy: ['target_keyword', 'match_type'] });
  const find = (keyword: string | null, match: string | null) =>
    rows.find((r) => r.target_keyword === keyword && r.match_type === match);

  const exact = find('ring sizer', 'EXACT');
  assert.equal(exact?.cost_usd, 30);
  assert.equal(exact?.attributed_sales_usd, 120);
  assert.equal(exact?.conversions, 4);
  assert.equal(Number(exact?.roas), 4);
  assert.equal(Number(exact?.acos_pct), 25);
  assert.equal(find('ring sizer', 'BROAD')?.attributed_sales_usd, 7);
  assert.equal(find('donut pillow', 'EXACT')?.attributed_sales_usd, 0);
});

test('unattributable sales stay visible on the NULL keyword and never borrow another company\'s text', async () => {
  const rows = await run({ groupBy: ['target_keyword'] });
  assert.equal(rows.find((r) => r.target_keyword === null)?.attributed_sales_usd, 24);
  assert.ok(!rows.some((r) => r.target_keyword === 'other tenant keyword'));
});

test('grouping by keyword preserves campaign totals', async () => {
  const [campaign] = await run({ groupBy: ['campaign_name'] });
  const keywords = await run({ groupBy: ['campaign_name', 'target_keyword', 'match_type'] });
  assert.equal(campaign.attributed_sales_usd, 151);
  for (const field of ['cost_usd', 'clicks', 'attributed_sales_usd', 'conversions']) {
    assert.equal(total(keywords, field), campaign[field], field);
  }
});

test('keyword and match-type filters keep the matching conversion sales', async () => {
  for (const [keywordMatch, keyword] of [['exact', 'Ring Sizer'], ['starts_with', 'ring'], ['contains', 'sizer']]) {
    const [row] = await run({ groupBy: ['campaign_name'], keywords: [keyword], keywordMatch });
    assert.equal(row.attributed_sales_usd, 127, keywordMatch);
    assert.equal(row.cost_usd, 35, keywordMatch);
  }
  const [exact] = await run({ groupBy: ['campaign_name'], matchTypes: ['exact'] });
  assert.equal(exact.attributed_sales_usd, 120);
  assert.equal(exact.cost_usd, 38);
});

test('an ASIN filter does not remove the traffic row that names the keyword', async () => {
  const [row] = await run({ groupBy: ['target_keyword'], asins: ['ASIN-B'] });
  assert.equal(row.target_keyword, 'ring sizer');
  assert.equal(row.attributed_sales_usd, 30);
});
