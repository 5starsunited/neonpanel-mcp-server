import path from 'node:path';
import { runAthenaQuery } from '../../../../../clients/athena';
import { config } from '../../../../../config';
import { logger } from '../../../../../logging/logger';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';

/**
 * PPC leg of brand_analytics_growth_machine_diagnosis.
 *
 * Ads live in Athena (amazon_ads.ads_dataset), like the Brand Analytics report data
 * (lh_marts.ba_*). ppc_athena.sql (SP EXACT-match keyword targets aggregated to keyword × ASIN over
 * the SQP weeks of the period) serves two purposes: fetchPpcExactTargets runs it on its own for the
 * header (coverage, totals, truncation, source status), and ppcRowsRelationSql embeds it in the
 * diagnosis query as the PPC relation, capped to the same rows. Keeping the join and the
 * prescription cascade in one query means the grouped and ungrouped paths cannot diverge.
 */

/** Cap on keyword × ASIN rows used by the diagnosis. Rows are ranked by spend, so the cap drops the tail. */
export const MAX_PPC_ROWS = 5000;

export const PPC_SOURCE_LABEL = 'athena:amazon_ads.ads_dataset (Sponsored Products EXACT keyword targets)';

export type PpcExactRow = {
  kw_norm: string;
  child_asin: string;
  ppc_impressions: number;
  ppc_clicks: number;
  ppc_spend: number;
  ppc_sales: number;
  ppc_purchases: number;
  ppc_campaign_count: number;
};

export type PpcSourceStatus = 'ok' | 'no_ad_data' | 'error';

export type PpcFetchResult = {
  status: PpcSourceStatus;
  rows: PpcExactRow[];
  truncated: boolean;
  /** Total SP spend (USD) for the company / marketplace / period, all match types. */
  totalSpSpendUsd: number | null;
  /** SP spend (USD) on EXACT keyword targets, before the diagnosis entity/keyword scope. */
  exactSpendUsd: number | null;
  error?: string;
};

function athenaStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function athenaDateLiteral(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error('Athena dates must use YYYY-MM-DD.');
  }
  return `DATE '${value}'`;
}

function toCount(value: string | null | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function toMoney(value: string | null | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function renderPpcAthenaSql(
  template: string,
  params: { catalog: string; companyId: number; marketplaceId: string; periodStart: string; periodEnd: string },
): string {
  if (!Number.isSafeInteger(params.companyId) || params.companyId < 1) {
    throw new Error('company_id must be a positive integer.');
  }
  return renderSqlTemplate(template, {
    catalog: params.catalog,
    company_id: params.companyId,
    marketplace_id_literal: athenaStringLiteral(params.marketplaceId),
    period_start_date: athenaDateLiteral(params.periodStart),
    period_end_date: athenaDateLiteral(params.periodEnd),
  });
}

/** Splits Athena output into the coverage row and the EXACT keyword × ASIN rows. */
export function parsePpcAthenaRows(
  rows: Array<Record<string, string | null>>,
): Pick<PpcFetchResult, 'rows' | 'totalSpSpendUsd' | 'exactSpendUsd' | 'truncated'> {
  let totalSpSpendUsd: number | null = null;
  const exact: PpcExactRow[] = [];
  for (const row of rows) {
    if (row.row_kind === 'coverage') {
      totalSpSpendUsd = row.ppc_spend == null ? 0 : toMoney(row.ppc_spend);
      continue;
    }
    const kw = (row.kw_norm ?? '').trim().toLowerCase();
    const asin = (row.child_asin ?? '').trim();
    if (!kw || !asin) continue;
    exact.push({
      kw_norm: kw,
      child_asin: asin,
      ppc_impressions: toCount(row.ppc_impressions),
      ppc_clicks: toCount(row.ppc_clicks),
      ppc_spend: toMoney(row.ppc_spend),
      ppc_sales: toMoney(row.ppc_sales),
      ppc_purchases: toCount(row.ppc_purchases),
      ppc_campaign_count: toCount(row.ppc_campaign_count),
    });
  }
  const truncated = exact.length > MAX_PPC_ROWS;
  const kept = truncated ? exact.slice(0, MAX_PPC_ROWS) : exact;
  const exactSpendUsd = exact.reduce((acc, r) => acc + r.ppc_spend, 0);
  return { rows: kept, totalSpSpendUsd, exactSpendUsd, truncated };
}

/** Empty relation with the PPC column contract (used when the PPC leg failed). */
export const EMPTY_PPC_ROWS_SQL =
  "SELECT CAST(NULL AS varchar) AS kw_norm, CAST(NULL AS varchar) AS child_asin, " +
  'CAST(NULL AS bigint) AS ppc_impressions, CAST(NULL AS bigint) AS ppc_clicks, ' +
  'CAST(NULL AS double) AS ppc_spend, CAST(NULL AS double) AS ppc_sales, ' +
  'CAST(NULL AS bigint) AS ppc_purchases, CAST(NULL AS bigint) AS ppc_campaign_count WHERE FALSE';

/**
 * The rendered ppc_athena.sql as the diagnosis query's PPC relation, keeping exactly the rows
 * parsePpcAthenaRows keeps: EXACT rows with a keyword and an ASIN, keyword lower-cased and trimmed,
 * the top MAX_PPC_ROWS by spend (then keyword, ASIN, as ppc_athena.sql sorts them), counts as
 * non-negative integers and money as double.
 */
export function buildPpcRowsSql(renderedPpcSql: string): string {
  const count = (col: string) => `CASE WHEN ${col} > 0 THEN CAST(floor(${col}) AS bigint) ELSE CAST(0 AS bigint) END`;
  return `SELECT kw_norm, child_asin,
    ${count('ppc_impressions')} AS ppc_impressions,
    ${count('ppc_clicks')} AS ppc_clicks,
    coalesce(CAST(ppc_spend AS double), 0) AS ppc_spend,
    coalesce(CAST(ppc_sales AS double), 0) AS ppc_sales,
    ${count('ppc_purchases')} AS ppc_purchases,
    ${count('ppc_campaign_count')} AS ppc_campaign_count
FROM (
    SELECT lower(trim(u.kw_norm)) AS kw_norm, trim(u.child_asin) AS child_asin,
        u.ppc_impressions, u.ppc_clicks, u.ppc_spend, u.ppc_sales, u.ppc_purchases, u.ppc_campaign_count,
        row_number() OVER (ORDER BY u.ppc_spend DESC, u.kw_norm, u.child_asin) AS ppc_rank
    FROM (
${renderedPpcSql}
    ) AS u
    WHERE u.row_kind = 'exact'
      AND coalesce(trim(u.kw_norm), '') <> ''
      AND coalesce(trim(u.child_asin), '') <> ''
) AS ranked
WHERE ppc_rank <= ${MAX_PPC_ROWS}`;
}

async function renderPpcSqlForParams(params: {
  companyId: number;
  marketplaceId: string;
  periodStart: string;
  periodEnd: string;
}): Promise<string> {
  const template = await loadTextFile(path.join(__dirname, 'ppc_athena.sql'));
  return renderPpcAthenaSql(template, { ...params, catalog: config.athena.catalog });
}

/** PPC relation for the diagnosis query (see buildPpcRowsSql). */
export async function ppcRowsRelationSql(params: {
  companyId: number;
  marketplaceId: string;
  periodStart: string;
  periodEnd: string;
}): Promise<string> {
  return buildPpcRowsSql(await renderPpcSqlForParams(params));
}

/**
 * Runs the Athena PPC query. Never throws: an Athena failure degrades to status 'error' with no
 * rows, so the diagnosis still returns its SQP/SCP prescriptions with PPC signals NULL.
 */
export async function fetchPpcExactTargets(params: {
  companyId: number;
  marketplaceId: string;
  periodStart: string;
  periodEnd: string;
}): Promise<PpcFetchResult> {
  try {
    const query = await renderPpcSqlForParams(params);
    const result = await runAthenaQuery({
      query,
      database: 'amazon_ads',
      workGroup: config.athena.workgroup,
      outputLocation: config.athena.outputLocation,
      // +1 for the coverage row, +1 so truncation is detectable.
      maxRows: MAX_PPC_ROWS + 2,
    });
    const parsed = parsePpcAthenaRows(result.rows ?? []);
    const status: PpcSourceStatus = (parsed.totalSpSpendUsd ?? 0) > 0 ? 'ok' : 'no_ad_data';
    return { status, ...parsed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn({ err: message, companyId: params.companyId }, 'Growth machine PPC (Athena) query failed');
    return {
      status: 'error',
      rows: [],
      truncated: false,
      totalSpSpendUsd: null,
      exactSpendUsd: null,
      error: message,
    };
  }
}

/** Header fields describing the PPC leg. */
export function ppcHeaderFields(
  ppc: PpcFetchResult,
  matchStats: { exactKeywords: number | null; exactKeywordsInSqp: number | null },
): Record<string, unknown> {
  const warnings: string[] = [];
  if (ppc.status === 'error') {
    warnings.push(
      `PPC source unavailable (${ppc.error ?? 'Athena query failed'}); PPC-driven signals are NULL (not evaluated).`,
    );
  } else if (ppc.status === 'no_ad_data') {
    warnings.push('No Sponsored Products spend for this company/marketplace/period; PPC-driven signals are NULL.');
  } else {
    warnings.push(
      'PPC covers Sponsored Products EXACT keyword targets only. BROAD/PHRASE/auto/ASIN targets cannot be ' +
        'attributed to a search term, so rows without an EXACT target have ppc_evaluated=false and NULL PPC signals.',
    );
  }
  if (ppc.truncated) {
    warnings.push(`PPC rows capped at the top ${MAX_PPC_ROWS} keyword × ASIN pairs by spend.`);
  }
  const coverage =
    ppc.exactSpendUsd != null && ppc.totalSpSpendUsd != null && ppc.totalSpSpendUsd > 0
      ? Math.round((ppc.exactSpendUsd / ppc.totalSpSpendUsd) * 1000) / 10
      : null;
  const { exactKeywords, exactKeywordsInSqp } = matchStats;
  return {
    ppc_source: PPC_SOURCE_LABEL,
    ppc_source_status: ppc.status,
    ppc_total_sp_spend_usd: ppc.totalSpSpendUsd == null ? null : Math.round(ppc.totalSpSpendUsd * 100) / 100,
    ppc_exact_spend_usd: ppc.exactSpendUsd == null ? null : Math.round(ppc.exactSpendUsd * 100) / 100,
    ppc_exact_spend_coverage_pct: coverage,
    ppc_rows_truncated: ppc.truncated,
    normalization_match_rate:
      exactKeywords != null && exactKeywords > 0 && exactKeywordsInSqp != null
        ? Math.round((exactKeywordsInSqp / exactKeywords) * 1000) / 1000
        : null,
    warnings,
  };
}

/** Reads and removes the run-level `_ppc_*` columns the diagnosis query repeats on every row. */
export function extractMatchStats(rows: Array<Record<string, unknown>>): {
  rows: Array<Record<string, unknown>>;
  exactKeywords: number | null;
  exactKeywordsInSqp: number | null;
} {
  let exactKeywords: number | null = null;
  let exactKeywordsInSqp: number | null = null;
  const cleaned = rows.map((row) => {
    const { _ppc_exact_keywords: a, _ppc_exact_keywords_in_sqp: b, ...rest } = row;
    if (exactKeywords == null && a != null) exactKeywords = Number(a);
    if (exactKeywordsInSqp == null && b != null) exactKeywordsInSqp = Number(b);
    return rest;
  });
  return { rows: cleaned, exactKeywords, exactKeywordsInSqp };
}
