import { sqlStringArrayExpr, sqlStringLiteral } from '../_clickhouse';
import { clickHouseRowsAsValues, rowsAsValues } from '../_lakehouse';

/**
 * MCP state the diagnosis reads. It is written by the brand_analytics_write_* / upload tools into
 * ClickHouse (analytics.ba_* and the etl.ba_*_current views over them), so it is read there and
 * passed into the Athena query as inline relations. All of it is tiny (thresholds: one row).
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
// over the global (NULL company_id) default, updated_at breaks ties. toNullable keeps a threshold
// nobody set NULL (maxIf would return 0.0), so the query's COALESCE defaults apply.
const THRESHOLD_COLUMNS: Array<[string, string, string, string]> = [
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
];

function thresholdsChSql(companyId: number): string {
  const columns = THRESHOLD_COLUMNS.map(
    ([alias, group, metric, color]) =>
      `maxIf(toNullable(threshold_value), tool = 'growth_machine' AND signal_group = '${group}' ` +
      `AND metric = '${metric}' AND color = '${color}') AS ${alias}`,
  );
  return (
    `SELECT ${columns.join(',\n  ')}\n` +
    `FROM (\n` +
    `  SELECT tool, signal_group, metric, color, threshold_value,\n` +
    `    row_number() OVER (PARTITION BY tool, signal_group, metric, color\n` +
    `      ORDER BY if(ifNull(company_id, 0) = ${companyId}, 0, 1) ASC, updated_at DESC) AS rn\n` +
    `  FROM etl.ba_ryg_thresholds_current\n` +
    `  WHERE (ifNull(company_id, 0) = ${companyId} OR company_id IS NULL)\n` +
    `    AND is_active = 1\n` +
    `    AND tool IN ('growth_machine', 'sqp', 'scp', 'global')\n` +
    `) WHERE rn = 1`
  );
}

// Latest upload per keyword whose period overlaps the diagnosis period. competitors_json is a JSON
// string; the leader click rate is the highest click_rate among rank-1 competitors (JSONExtractFloat
// reads an absent click_rate as 0). uploaded_at is returned as ClickHouse formats it.
function screenshotsChSql(companyId: number, marketplaceId: string, periodStart: string, periodEnd: string): string {
  return (
    `SELECT kw_norm,\n` +
    `  toString(argMax(uploaded_at, uploaded_at)) AS ss_uploaded_at,\n` +
    `  argMax(total_impressions, uploaded_at) AS ss_total_impressions,\n` +
    `  argMax(total_clicks, uploaded_at) AS ss_total_clicks,\n` +
    `  argMax(total_click_rate, uploaded_at) AS ss_total_click_rate,\n` +
    `  argMax(if(length(leader_elements) = 0, NULL,\n` +
    `    arrayMax(arrayMap(x -> JSONExtractFloat(x, 'click_rate'), leader_elements))), uploaded_at) AS ss_leader_click_rate,\n` +
    `  argMax(competitors_json, uploaded_at) AS ss_competitors\n` +
    `FROM (\n` +
    `  SELECT lower(trimBoth(keyword)) AS kw_norm, total_impressions, total_clicks, total_click_rate,\n` +
    `    competitors_json, uploaded_at,\n` +
    `    arrayFilter(x -> JSONExtractInt(x, 'rank') = 1, JSONExtractArrayRaw(competitors_json)) AS leader_elements\n` +
    `  FROM analytics.ba_sqp_query_details_uploads FINAL\n` +
    `  WHERE company_id = ${companyId}\n` +
    `    AND marketplace_id = ${sqlStringLiteral(marketplaceId)}\n` +
    `    AND is_active = 1\n` +
    `    AND period_start <= toDate(${sqlStringLiteral(periodEnd)})\n` +
    `    AND period_end >= toDate(${sqlStringLiteral(periodStart)})\n` +
    `)\n` +
    `GROUP BY kw_norm`
  );
}

export async function loadGrowthMachineStateSql(params: {
  companyId: number;
  marketplaceId: string;
  periodStart: string;
  periodEnd: string;
  keywords: string[];
  intentIds: string[];
  useTracked: boolean;
  useCompetitors: boolean;
}): Promise<GrowthMachineStateSql> {
  const { companyId, marketplaceId } = params;
  const mp = sqlStringLiteral(marketplaceId);
  const none = async (columns: Array<[string, 'varchar']>, alias: string) => rowsAsValues([], columns, alias);

  const [tracked, intents, competitors, screenshots, thresholds] = await Promise.all([
    // Tracked terms scope the keywords only when no explicit keywords were given.
    params.useTracked && params.keywords.length === 0
      ? clickHouseRowsAsValues(
          `SELECT DISTINCT lower(trimBoth(keyword)) AS kw_norm FROM analytics.ba_tracked_search_terms FINAL\n` +
            `WHERE company_id = ${companyId} AND marketplace_id = ${mp} AND is_active = 1`,
          KW_COLUMNS,
          'tracked',
        )
      : none(KW_COLUMNS, 'tracked'),
    params.intentIds.length > 0
      ? clickHouseRowsAsValues(
          `SELECT DISTINCT lower(trimBoth(search_term)) AS kw_norm FROM etl.ba_search_term_to_intent_current\n` +
            `WHERE company_id = ${companyId} AND has(${sqlStringArrayExpr(params.intentIds)}, intent_id)`,
          KW_COLUMNS,
          'intent_kw',
        )
      : none(KW_COLUMNS, 'intent_kw'),
    params.useCompetitors
      ? clickHouseRowsAsValues(
          `SELECT competitor_asin AS asin, against_my_asin FROM analytics.ba_competitor_asins FINAL\n` +
            `WHERE company_id = ${companyId} AND marketplace_id = ${mp} AND is_active = 1`,
          [
            ['asin', 'varchar'],
            ['against_my_asin', 'varchar'],
          ],
          'registry',
        )
      : none(
          [
            ['asin', 'varchar'],
            ['against_my_asin', 'varchar'],
          ],
          'registry',
        ),
    clickHouseRowsAsValues(
      screenshotsChSql(companyId, marketplaceId, params.periodStart, params.periodEnd),
      [
        ['kw_norm', 'varchar'],
        ['ss_uploaded_at', 'varchar'],
        ['ss_total_impressions', 'bigint'],
        ['ss_total_clicks', 'bigint'],
        ['ss_total_click_rate', 'double'],
        ['ss_leader_click_rate', 'double'],
        ['ss_competitors', 'varchar'],
      ],
      'ss',
    ),
    clickHouseRowsAsValues(
      thresholdsChSql(companyId),
      THRESHOLD_COLUMNS.map(([alias]) => [alias, 'double'] as [string, 'double']),
      'thr',
    ),
  ]);

  return {
    tracked_keywords_sql: tracked,
    intent_keywords_sql: intents,
    intent_filter_active: params.intentIds.length > 0 ? 'TRUE' : 'FALSE',
    competitor_registry_sql: competitors,
    screenshots_sql: screenshots,
    thresholds_sql: thresholds,
  };
}
