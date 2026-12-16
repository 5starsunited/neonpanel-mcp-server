import { logger } from '../../../../logging/logger';
import { runLakehouseQuery } from '../supply_chain/lakehouse';
import { isValidIntentIdSlug } from './_intent_common';
import { athenaLiteral, athenaString, type AthenaColumnType } from './_sql';
import { latestStateSql } from './_state';

export { athenaLiteral, type AthenaColumnType } from './_sql';

export { athenaBigintArray, athenaVarcharArray } from '../supply_chain/lakehouse';

/**
 * Brand Analytics runs entirely on Athena.
 *  - Report data: lh_marts.ba_* (Glue database lh_marts, rebuilt by the lakehouse MERGE service from
 *    merge/cdc_merge/marts_sql/ba_*.sql), lh_marts.asin_revenue_class_daily, lh_aurora.*.
 *  - MCP-owned state (watchlist, competitors, tracked terms, SQP uploads, RYG thresholds, intents,
 *    clustering audit): Iceberg tables in the brand_analytics state database, see _state.ts. Report
 *    queries join it directly as subqueries.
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
    const nulls = columns.map(([name, type]) => `${athenaLiteral(null, type)} AS ${name}`).join(', ');
    return `(SELECT ${nulls} WHERE FALSE) AS ${alias}`;
  }
  const values = rows.map((row) => `(${columns.map(([name, type]) => athenaLiteral(row[name], type)).join(', ')})`);
  return `(VALUES ${values.join(',\n  ')}) AS ${alias} (${names})`;
}

// ── Shared query pieces ─────────────────────────────────────────────────────────────────────────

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
 * within a day). Join it with asinClassJoinSql.
 *
 * Why the daily table: ba_asin_attributes and the class denormalised onto the ba_search_* tables come
 * from the rolling 30-day classification, recomputed on every rebuild, so a historical week came back
 * stamped with today's class. Coverage caveat: the upstream classification only covers SKUs with
 * `available > 0` in the restock recommendations, so some (marketplace, asin) pairs seen in SQP stay
 * unclassified; queries expose `classification_as_of` so a stale class can be told from a missing one.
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
 * LEFT JOIN binding `asin_revenue_class` to a fact alias. LEFT, not INNER: an unclassified ASIN must
 * still return its report rows with a NULL class.
 */
export function asinClassJoinSql(factAlias: string, asinColumnSql?: string): string {
  const asinSql = asinColumnSql ?? `${factAlias}.asin`;
  return (
    `LEFT JOIN asin_revenue_class AS cls\n` +
    `    ON cls.company_id = ${factAlias}.company_id\n` +
    `   AND cls.marketplace_id = ${factAlias}.marketplace_id\n` +
    `   AND cls.asin = ${asinSql}`
  );
}

/** Map a caller-supplied choice to a fixed SQL fragment; unknown values fall back. */
export function allowListedSql<T extends string>(
  value: string | undefined,
  values: Readonly<Record<T, string>>,
  fallback: T,
): string {
  if (value && Object.prototype.hasOwnProperty.call(values, value)) {
    return values[value as T];
  }
  return values[fallback];
}

/**
 * Body of a `term_intents` CTE mapping (company_id, lower(search_term)) to its intent ids (sorted) and
 * the highest-confidence one (ties broken by intent_id), read from the current intent state.
 */
export function termIntentsCteSql(companyIds: number | readonly number[]): string {
  const companyClause = companyIdListClause(companyIds) ?? 'FALSE';
  return (
    `term_intents AS (\n` +
    `  SELECT\n` +
    `    sti.company_id AS company_id,\n` +
    `    sti.term_norm AS term_norm,\n` +
    `    array_sort(array_distinct(array_agg(sti.intent_id))) AS intent_ids,\n` +
    `    max_by(sti.intent_id, sti.rn_primary = 1) AS primary_intent_id,\n` +
    `    max_by(ui.intent_name, sti.rn_primary = 1) AS primary_intent_label\n` +
    `  FROM (\n` +
    `    SELECT company_id, lower(search_term) AS term_norm, intent_id,\n` +
    `      row_number() OVER (PARTITION BY company_id, lower(search_term) ORDER BY confidence DESC, intent_id ASC) AS rn_primary\n` +
    `    FROM ${latestStateSql('ba_search_term_to_intent', { where: companyClause })} AS m\n` +
    `  ) AS sti\n` +
    `  LEFT JOIN ${latestStateSql('ba_user_intents', { where: companyClause })} AS ui\n` +
    `    ON ui.intent_id = sti.intent_id AND ui.company_id = sti.company_id\n` +
    `  GROUP BY sti.company_id, sti.term_norm\n` +
    `)`
  );
}

/**
 * WHERE-clause fragment restricting a search-term column to the terms mapped to any of the given
 * intents. 'TRUE' when there is nothing to filter on.
 */
export function intentTermsFilterClauseSql(
  companyIds: number | readonly number[],
  intentIds: readonly string[] | null | undefined,
  searchTermColumnSql: string,
): string {
  if (!intentIds || intentIds.length === 0) return 'TRUE';
  const safeIds = intentIds.filter((s) => isValidIntentIdSlug(s));
  if (safeIds.length === 0) return 'TRUE';
  const companyClause = companyIdListClause(companyIds);
  if (!companyClause) return 'TRUE';
  return (
    `lower(${searchTermColumnSql}) IN (\n` +
    `    SELECT lower(m.search_term) FROM ${latestStateSql('ba_search_term_to_intent', { where: companyClause })} AS m\n` +
    `    WHERE m.intent_id IN (${safeIds.map(athenaString).join(', ')}))`
  );
}

/**
 * WHERE-clause fragment choosing which rows of lh_marts.ba_search_terms_current (Amazon Top Search Terms,
 * newest week only) a tool reads. The report is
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

/** String and date literal helpers. */
export function athenaStringLiteral(value: string): string {
  return athenaString(value);
}

export function athenaNullableDateExpr(value?: string | null): string {
  if (value == null || value.trim().length === 0) return 'CAST(NULL AS date)';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Dates must use YYYY-MM-DD.');
  return `DATE '${value}'`;
}
