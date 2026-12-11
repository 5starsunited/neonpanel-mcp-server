import { logger } from '../../../../logging/logger';
import { runLakehouseQuery } from '../supply_chain/lakehouse';
import { executeBrandAnalyticsQuery, sqlStringLiteral } from './_clickhouse';
import { isValidIntentIdSlug } from './_intent_common';

export { athenaBigintArray, athenaVarcharArray } from '../supply_chain/lakehouse';

/**
 * Brand Analytics report data in the lakehouse: lh_marts.ba_* (Glue database lh_marts, rebuilt by the
 * lakehouse MERGE service from merge/cdc_merge/marts_sql/ba_*.sql). They replace the ClickHouse etl.ba_*
 * views of the same names and read the same producer Parquet (lh_brand_analytics). The MCP-owned state
 * (watchlist, competitors, tracked terms, SQP uploads, RYG thresholds, intents) stays in ClickHouse
 * analytics.ba_* until it moves to the NeonPanel API; tools that join it read it there and pass the rows
 * into the Athena query with clickHouseRowsAsValues.
 */
// The Athena client returns 200 rows unless told otherwise; ClickHouse returned everything. The queries
// carry their own LIMIT, so read up to the client's ceiling.
const MAX_ROWS = 10000;

export async function executeBrandAnalyticsLakehouseQuery(
  query: string,
  maxRows: number = MAX_ROWS,
): Promise<{ rows: Array<Record<string, unknown>> }> {
  const t0 = Date.now();
  const result = await runLakehouseQuery(query, maxRows);
  logger.info(
    { brandAnalytics: { rows: result.rows.length, elapsedMs: Date.now() - t0, engine: 'athena' } },
    'Brand Analytics lakehouse query completed',
  );
  return result;
}

export type AthenaColumnType = 'varchar' | 'bigint' | 'double' | 'boolean' | 'date' | 'timestamp' | 'array(varchar)';

function athenaString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function literal(value: unknown, type: AthenaColumnType): string {
  if (value === null || value === undefined) return `CAST(NULL AS ${type === 'timestamp' ? 'timestamp(6)' : type})`;
  switch (type) {
    case 'array(varchar)': {
      const items = Array.isArray(value) ? value : [];
      return items.length === 0
        ? 'CAST(ARRAY[] AS ARRAY(varchar))'
        : `ARRAY[${items.map((item) => athenaString(String(item))).join(', ')}]`;
    }
    case 'bigint': {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new Error(`Not a number for bigint column: ${String(value)}`);
      return `CAST(${Math.trunc(n)} AS bigint)`;
    }
    case 'double': {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new Error(`Not a number for double column: ${String(value)}`);
      return `CAST(${n} AS double)`;
    }
    case 'boolean':
      return value === true || value === 1 || value === '1' || value === 'true' ? 'TRUE' : 'FALSE';
    case 'date':
      return `DATE '${String(value).slice(0, 10).replace(/'/g, "''")}'`;
    case 'timestamp':
      return `CAST(TIMESTAMP '${String(value).replace('T', ' ').replace(/Z$/, '').replace(/'/g, "''")}' AS timestamp(6))`;
    default:
      return athenaString(String(value));
  }
}

/**
 * An inline Athena relation, `(VALUES ...) AS alias (cols)`, holding the given rows. With no rows it is an
 * empty relation of the same columns, so joins and IN lists keep working.
 */
export function rowsAsValues(
  rows: Array<Record<string, unknown>>,
  columns: Array<[string, AthenaColumnType]>,
  alias: string,
): string {
  const names = columns.map(([name]) => name).join(', ');
  if (rows.length === 0) {
    const nulls = columns.map(([name, type]) => `${literal(null, type)} AS ${name}`).join(', ');
    return `(SELECT ${nulls} WHERE FALSE) AS ${alias}`;
  }
  const values = rows.map((row) => `(${columns.map(([name, type]) => literal(row[name], type)).join(', ')})`);
  return `(VALUES ${values.join(',\n  ')}) AS ${alias} (${names})`;
}

/** Read a small MCP state relation from ClickHouse and return it as an inline Athena relation. */
export async function clickHouseRowsAsValues(
  query: string,
  columns: Array<[string, AthenaColumnType]>,
  alias: string,
): Promise<string> {
  const result = await executeBrandAnalyticsQuery(query);
  return rowsAsValues(result.rows, columns, alias);
}

// ── Shared query pieces (Athena versions of the ClickHouse helpers in _clickhouse.ts) ──────────────

function companyIdList(companyIds: number | readonly number[]): number[] {
  const ids = Array.isArray(companyIds) ? companyIds : [companyIds as number];
  return (ids as number[]).filter((n) => Number.isSafeInteger(n) && n > 0);
}

function companyIdListClause(companyIds: number | readonly number[], column = 'company_id'): string | null {
  const safe = companyIdList(companyIds);
  if (safe.length === 0) return null;
  return safe.length === 1 ? `${column} = ${safe[0]}` : `${column} IN (${safe.join(', ')})`;
}

/**
 * Body of an `asin_revenue_class` CTE: the ABCD / Pareto revenue class per (company_id, marketplace_id,
 * asin), from lh_marts.asin_revenue_class_daily (one classification date, rebuilt daily, so a class holds
 * within a day; see asinClassCteSql in _clickhouse.ts for why the class comes from there). Join it with
 * asinClassJoinSql from _clickhouse.ts, which is the same in both dialects.
 */
export function asinClassCteSql(companyIds: number | readonly number[]): string {
  const companyClause = companyIdListClause(companyIds, 'daily.company_id') ?? '1 = 0';
  return (
    `asin_revenue_class AS (\n` +
    `  SELECT\n` +
    `    daily.company_id AS company_id,\n` +
    `    daily.marketplace_id AS marketplace_id,\n` +
    `    daily.asin AS asin,\n` +
    `    nullif(daily.revenue_abcd_class, '') AS revenue_abcd_class,\n` +
    `    nullif(daily.pareto_abc_class, '') AS pareto_abc_class,\n` +
    // ClickHouse holds the shares as Decimal(38, 4); truncating keeps the same four digits.
    `    truncate(CAST(daily.revenue_share AS double) * 10000) / 10000 AS revenue_share,\n` +
    `    truncate(CAST(daily.cumulative_revenue_share AS double) * 10000) / 10000 AS cumulative_revenue_share,\n` +
    `    daily.classification_date AS classification_as_of\n` +
    `  FROM lh_marts.asin_revenue_class_daily AS daily\n` +
    `  WHERE ${companyClause}\n` +
    `    AND daily.asin <> ''\n` +
    `)`
  );
}

/**
 * Body of a `term_intents` CTE mapping (company_id, lower(search_term)) to its intent ids and the
 * highest-confidence one. Intents are MCP state and live in ClickHouse (analytics.ba_search_term_to_intent
 * and analytics.ba_user_intents), so they are read there and inlined.
 */
export async function termIntentsCteSql(companyIds: number | readonly number[]): Promise<string> {
  const companyClause = companyIdListClause(companyIds) ?? '1 = 0';
  const relation = await clickHouseRowsAsValues(
    `SELECT sti.company_id AS company_id, sti.term_norm AS term_norm,\n` +
      `  arraySort(groupUniqArray(sti.intent_id)) AS intent_ids,\n` +
      `  anyIf(sti.intent_id, sti.rn_primary = 1) AS primary_intent_id,\n` +
      `  anyIf(ui.intent_name, sti.rn_primary = 1) AS primary_intent_label\n` +
      `FROM (\n` +
      `  SELECT company_id, lower(search_term) AS term_norm, intent_id,\n` +
      `    row_number() OVER (PARTITION BY company_id, lower(search_term) ORDER BY confidence DESC, intent_id ASC) AS rn_primary\n` +
      `  FROM etl.ba_search_term_to_intent_current WHERE ${companyClause}\n` +
      `) AS sti\n` +
      `LEFT JOIN etl.ba_user_intents_current AS ui ON ui.intent_id = sti.intent_id AND ui.company_id = sti.company_id\n` +
      `GROUP BY sti.company_id, sti.term_norm`,
    [
      ['company_id', 'bigint'],
      ['term_norm', 'varchar'],
      ['intent_ids', 'array(varchar)'],
      ['primary_intent_id', 'varchar'],
      ['primary_intent_label', 'varchar'],
    ],
    'ti',
  );
  return `term_intents AS (\n  SELECT * FROM ${relation}\n)`;
}

/**
 * WHERE-clause fragment restricting a search-term column to the terms mapped to any of the given intents
 * (read from ClickHouse MCP state and inlined). 'TRUE' when there is nothing to filter on; a filter that
 * matches no term yields 'FALSE'.
 */
export async function intentTermsFilterClauseSql(
  companyIds: number | readonly number[],
  intentIds: readonly string[] | null | undefined,
  searchTermColumnSql: string,
): Promise<string> {
  if (!intentIds || intentIds.length === 0) return 'TRUE';
  const safeIds = intentIds.filter((s) => isValidIntentIdSlug(s));
  if (safeIds.length === 0) return 'TRUE';
  const companyClause = companyIdListClause(companyIds);
  if (!companyClause) return 'TRUE';
  const result = await executeBrandAnalyticsQuery(
    `SELECT DISTINCT lower(search_term) AS t FROM etl.ba_search_term_to_intent_current ` +
      `WHERE ${companyClause} AND intent_id IN (${safeIds.map(sqlStringLiteral).join(', ')})`,
  );
  const terms = result.rows.map((row) => String(row.t));
  if (terms.length === 0) return 'FALSE';
  return `lower(${searchTermColumnSql}) IN (${terms.map(athenaString).join(', ')})`;
}

/**
 * WHERE-clause fragment choosing which rows of lh_marts.ba_search_terms_current (Amazon Top Search Terms,
 * newest week only) a tool reads. Port of searchTermsSourceScopeSql in _clickhouse.ts: the report is
 * marketplace-wide and each marketplace is stored once under whichever company loaded it, so rows are
 * chosen per marketplace (the caller's `marketplaces` filter, else where the caller has Search Query
 * Performance data in the last 120 days), from the loader company with the newest export.
 * marketplacesArrayExpr is an Athena ARRAY(varchar) expression.
 */
export function searchTermsSourceScopeSql(
  companyIds: readonly number[],
  marketplacesArrayExpr: string,
  alias: string,
): string {
  const companies = companyIdListClause(companyIds, 'sqp.company_id') ?? '1 = 0';
  return `(${alias}.company_id, ${alias}.marketplace_id) IN (
            SELECT max_by(loader.company_id, loader.last_export) AS company_id, loader.marketplace_id
            FROM (
                SELECT company_id, marketplace_id, max(export_ts) AS last_export
                FROM lh_marts.ba_search_terms_current
                WHERE (
                      (cardinality(${marketplacesArrayExpr}) > 0 AND (
                          any_match(${marketplacesArrayExpr}, m -> lower(m) = lower(marketplace_id))
                          OR marketplace_id IN (
                              SELECT mp.marketplace_id FROM lh_marts.ba_marketplaces AS mp
                              WHERE any_match(${marketplacesArrayExpr}, m -> lower(m) IN (
                                  lower(coalesce(mp.country, '')),
                                  lower(coalesce(mp.country_code, '')),
                                  lower(coalesce(mp.marketplace_name, ''))
                              ))
                          )
                      ))
                      OR (cardinality(${marketplacesArrayExpr}) = 0 AND marketplace_id IN (
                          SELECT DISTINCT sqp.marketplace_id
                          FROM lh_marts.ba_search_query_performance_current AS sqp
                          WHERE ${companies}
                            AND sqp.week_start >= current_date - INTERVAL '120' DAY
                      ))
                  )
                GROUP BY company_id, marketplace_id
            ) AS loader
            GROUP BY loader.marketplace_id
        )`;
}

/** Athena counterparts of the literal helpers in _clickhouse.ts. */
export function athenaStringLiteral(value: string): string {
  return athenaString(value);
}

export function athenaNullableDateExpr(value?: string | null): string {
  if (value == null || value.trim().length === 0) return 'CAST(NULL AS date)';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Dates must use YYYY-MM-DD.');
  return `DATE '${value}'`;
}
