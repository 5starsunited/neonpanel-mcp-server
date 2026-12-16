import { athenaStringLiteral, rowsAsValues } from '../_lakehouse';
import { latestStateSql, rygThresholdPivotSql, type RygThresholdColumn } from '../_state';

/**
 * MCP state the diagnosis reads (tracked terms, intents, competitors, Seller Central uploads, RYG
 * thresholds). It is written by the brand_analytics_write_* / upload tools into the Brand Analytics
 * Iceberg state tables (see _state.ts), so it is joined into the Athena query as subqueries over the
 * latest active version of each key.
 */
export type GrowthMachineStateSql = {
  tracked_keywords_sql: string;
  intent_keywords_sql: string;
  intent_filter_active: string;
  competitor_registry_sql: string;
  screenshots_sql: string;
  thresholds_sql: string;
};

const KW_COLUMNS: Array<[string, 'varchar']> = [['kw_norm', 'varchar']];

// Resolved Growth Machine thresholds: per (tool, signal_group, metric, color) the company row wins
// over the global (NULL company_id) default, updated_at breaks ties. A threshold nobody set stays NULL,
// so the query's COALESCE defaults apply.
const THRESHOLD_COLUMNS: RygThresholdColumn[] = (
  [
    ['gm_proven_ppc_cvr_g', 'proven_winner', 'ppc_cvr', 'green'],
    ['gm_proven_brand_share_r', 'proven_winner', 'brand_purchase_share', 'red'],
    ['gm_bleed_clicks_min', 'bleeder', 'ppc_clicks_min', 'red'],
    ['gm_bleed_sales_max', 'bleeder', 'ppc_sales_max', 'red'],
    ['gm_cannib_brand_share_g', 'cannibalization', 'brand_purchase_share', 'green'],
    ['gm_cannib_spend_min', 'cannibalization', 'ppc_spend_min', 'yellow'],
    ['gm_leak_c2p_r', 'cart_leak', 'cart_to_purchase_rate', 'red'],
    ['gm_leak_spend_min', 'cart_leak', 'ppc_spend_min', 'yellow'],
    ['gm_weak_leader_r', 'weak_leader', 'leader_conversion_share', 'red'],
    ['gm_weak_gap_y', 'weak_leader', 'my_share_gap', 'yellow'],
    ['gm_defend_share_g', 'defend', 'brand_purchase_share', 'green'],
    ['gm_defend_share_wow_r', 'defend', 'brand_purchase_share_wow', 'red'],
  ] as const
).map(([alias, signalGroup, metric, color]) => ({ alias, tool: 'growth_machine', signalGroup, metric, color }));

export function growthMachineThresholdsSql(companyId: number): string {
  return rygThresholdPivotSql({
    companyId,
    tools: ['growth_machine', 'sqp', 'scp', 'global'],
    columns: THRESHOLD_COLUMNS,
    alias: 'thr',
  });
}

// Latest upload per keyword whose period overlaps the diagnosis period. competitors_json is a JSON
// string; the leader click rate is the highest click_rate among rank-1 competitors (an absent
// click_rate reads as 0, an unparseable or rank-1-less list as NULL). uploaded_at is formatted the
// way the ClickHouse implementation returned it.
export function growthMachineScreenshotsSql(
  companyId: number,
  marketplaceId: string,
  periodStart: string,
  periodEnd: string,
): string {
  const source = latestStateSql('ba_sqp_query_details_uploads', {
    where: `company_id = ${companyId} AND marketplace_id = ${athenaStringLiteral(marketplaceId)}`,
  });
  return (
    `(\n  SELECT kw_norm,\n` +
    `    format_datetime(max(uploaded_at), 'yyyy-MM-dd HH:mm:ss.SSS') AS ss_uploaded_at,\n` +
    `    max_by(total_impressions, uploaded_at) AS ss_total_impressions,\n` +
    `    max_by(total_clicks, uploaded_at) AS ss_total_clicks,\n` +
    `    max_by(total_click_rate, uploaded_at) AS ss_total_click_rate,\n` +
    `    max_by(leader_click_rate, uploaded_at) AS ss_leader_click_rate,\n` +
    `    max_by(competitors_json, uploaded_at) AS ss_competitors\n` +
    `  FROM (\n` +
    `    SELECT lower(trim(u.keyword)) AS kw_norm, u.total_impressions, u.total_clicks, u.total_click_rate,\n` +
    `      u.competitors_json, u.uploaded_at,\n` +
    `      array_max(transform(\n` +
    `        filter(TRY(CAST(json_parse(u.competitors_json) AS ARRAY(JSON))),\n` +
    `          x -> TRY_CAST(json_extract_scalar(x, '$.rank') AS double) = 1),\n` +
    `        x -> coalesce(TRY_CAST(json_extract_scalar(x, '$.click_rate') AS double), 0))) AS leader_click_rate\n` +
    `    FROM ${source} AS u\n` +
    `    WHERE u.period_start <= DATE '${assertDate(periodEnd)}'\n` +
    `      AND u.period_end >= DATE '${assertDate(periodStart)}'\n` +
    `  ) AS uploads\n` +
    `  GROUP BY kw_norm\n` +
    `) AS ss`
  );
}

function assertDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`Dates must use YYYY-MM-DD (got ${value}).`);
  return value;
}

export function loadGrowthMachineStateSql(params: {
  companyId: number;
  marketplaceId: string;
  periodStart: string;
  periodEnd: string;
  keywords: string[];
  intentIds: string[];
  useTracked: boolean;
  useCompetitors: boolean;
}): GrowthMachineStateSql {
  const { companyId, marketplaceId } = params;
  if (!Number.isSafeInteger(companyId) || companyId <= 0) throw new Error('company_id must be a positive integer.');
  const scope = `company_id = ${companyId} AND marketplace_id = ${athenaStringLiteral(marketplaceId)}`;
  const none = (columns: Array<[string, 'varchar']>, alias: string) => rowsAsValues([], columns, alias);
  const competitorColumns: Array<[string, 'varchar']> = [
    ['asin', 'varchar'],
    ['against_my_asin', 'varchar'],
  ];

  return {
    // Tracked terms scope the keywords only when no explicit keywords were given.
    tracked_keywords_sql:
      params.useTracked && params.keywords.length === 0
        ? `(\n  SELECT DISTINCT lower(trim(r.keyword)) AS kw_norm\n` +
          `  FROM ${latestStateSql('ba_tracked_search_terms', { where: scope })} AS r\n) AS tracked`
        : none(KW_COLUMNS, 'tracked'),
    intent_keywords_sql:
      params.intentIds.length > 0
        ? `(\n  SELECT DISTINCT lower(trim(m.search_term)) AS kw_norm\n` +
          `  FROM ${latestStateSql('ba_search_term_to_intent', { where: `company_id = ${companyId}` })} AS m\n` +
          `  WHERE m.intent_id IN (${params.intentIds.map(athenaStringLiteral).join(', ')})\n) AS intent_kw`
        : none(KW_COLUMNS, 'intent_kw'),
    intent_filter_active: params.intentIds.length > 0 ? 'TRUE' : 'FALSE',
    competitor_registry_sql: params.useCompetitors
      ? `(\n  SELECT c.competitor_asin AS asin, c.against_my_asin AS against_my_asin\n` +
        `  FROM ${latestStateSql('ba_competitor_asins', { where: scope })} AS c\n) AS registry`
      : none(competitorColumns, 'registry'),
    screenshots_sql: growthMachineScreenshotsSql(companyId, marketplaceId, params.periodStart, params.periodEnd),
    thresholds_sql: growthMachineThresholdsSql(companyId),
  };
}
