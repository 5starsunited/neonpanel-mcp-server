-- Tool: brand_analytics_get_keyword_funnel_metrics (GROUPED variant)
-- Athena, lakehouse: reads lh_marts.ba_search_query_performance and lh_marts.ba_marketplaces.
-- Produces weighted aggregations over the chosen group_by dimensions.
-- Skips WoW trends and per-row metrics — only roll-ups + weighted KPIs.
--
-- Pre-aggregation rationale:
--   • In SQP, `*_total*` columns are at (company × keyword × marketplace × week)
--     grain, repeated per ASIN. We collapse to that grain first (MAX for totals,
--     SUM for brand metrics) so the outer aggregation does not double-count.

WITH {{asin_class_cte_sql}},

{{term_intents_cte_sql}},

raw AS (
  SELECT
    sqp.company_id AS company_id,
    sqp.search_query AS search_query,
    coalesce(marketplace.country_code, '') AS marketplace,
    sqp.week_start AS week_start,
    sqp.search_query_volume AS search_query_volume,
    sqp.search_query_score AS search_query_score,
    coalesce(sqp.total_query_impression_count, 0) AS total_query_impression_count,
    coalesce(sqp.asin_impression_count, 0) AS asin_impression_count,
    coalesce(sqp.total_click_count, 0) AS total_click_count,
    coalesce(sqp.asin_click_count, 0) AS asin_click_count,
    coalesce(sqp.total_cart_add_count, 0) AS total_cart_add_count,
    coalesce(sqp.asin_cart_add_count, 0) AS asin_cart_add_count,
    coalesce(sqp.total_purchase_count, 0) AS total_purchase_count,
    coalesce(sqp.asin_purchase_count, 0) AS asin_purchase_count
  FROM lh_marts.ba_search_query_performance AS sqp
  {{asin_class_join_sql}}
  LEFT JOIN lh_marts.ba_marketplaces AS marketplace
    ON sqp.marketplace_id = marketplace.marketplace_id
  WHERE
    contains({{company_ids_array}}, sqp.company_id)
    AND (
      cardinality({{keywords_array}}) = 0
      OR CASE
           WHEN {{match_type_sql}} = 'exact'
             THEN any_match({{keywords_array}}, k -> lower(k) = lower(sqp.search_query))
           WHEN {{match_type_sql}} = 'starts_with'
             THEN any_match({{keywords_array}}, k -> starts_with(lower(sqp.search_query), lower(k)))
           ELSE any_match({{keywords_array}}, k -> strpos(lower(sqp.search_query), lower(k)) > 0)
         END
    )
    AND ({{intent_terms_filter_sql}})
    AND (
      cardinality({{marketplaces_array}}) = 0
      OR any_match(
           {{marketplaces_array}},
           m -> lower(m) IN (lower(coalesce(marketplace.country_code, '')), lower(coalesce(marketplace.marketplace_name, '')))
         )
    )
    AND (cardinality({{asins_array}}) = 0 OR any_match({{asins_array}}, a -> lower(a) = lower(sqp.asin)))
    AND (cardinality({{brands_array}}) = 0 OR any_match({{brands_array}}, b -> lower(b) = lower(coalesce(sqp.brand, ''))))
    AND (cardinality({{product_families_array}}) = 0
         OR any_match({{product_families_array}}, f -> lower(f) = lower(coalesce(sqp.product_family, ''))))
    AND (cardinality({{revenue_abcd_class_array}}) = 0
         OR any_match({{revenue_abcd_class_array}}, c -> upper(c) = upper(coalesce(cls.revenue_abcd_class, ''))))
    AND (cardinality({{pareto_abc_class_array}}) = 0
         OR any_match({{pareto_abc_class_array}}, c -> upper(c) = upper(coalesce(cls.pareto_abc_class, ''))))
),

date_bounds AS (
  SELECT
    coalesce({{start_date_sql}}, date_add('week', -1 * ({{periods_back}} - 1), max(week_start))) AS start_date,
    coalesce({{end_date_sql}}, max(week_start)) AS end_date
  FROM raw
),

windowed AS (
  SELECT *
  FROM raw
  WHERE week_start >= (SELECT start_date FROM date_bounds)
    AND week_start <= (SELECT end_date FROM date_bounds)
),

-- Collapse to (company × keyword × marketplace × week) grain so that
-- total_* (per-keyword) is taken via MAX, while brand_* (per-ASIN) is summed.
kw_period AS (
  SELECT
    w.company_id                        AS company_id,
    w.marketplace                       AS marketplace_country_code,
    w.search_query                      AS keyword,
    w.week_start                        AS week_start,
    MAX(w.search_query_volume)          AS search_query_volume,
    MAX(w.search_query_score)           AS search_query_score,
    MAX(w.total_query_impression_count) AS total_impressions,
    MAX(w.total_click_count)            AS total_clicks,
    MAX(w.total_cart_add_count)         AS total_cart_adds,
    MAX(w.total_purchase_count)         AS total_purchases,
    SUM(w.asin_impression_count)        AS brand_impressions,
    SUM(w.asin_click_count)             AS brand_clicks,
    SUM(w.asin_cart_add_count)          AS brand_cart_adds,
    SUM(w.asin_purchase_count)          AS brand_purchases
  FROM windowed w
  GROUP BY
    w.company_id,
    w.marketplace,
    w.search_query,
    w.week_start
),

-- Enrich each (keyword × period) row with primary intent.
-- term_intents has one row per (company × term_norm); flatten across companies.
enriched AS (
  SELECT
    k.*,
    -- An unclassified keyword carries '' (the ClickHouse contract).
    coalesce(ti.primary_intent_id, '') AS primary_intent_id,
    coalesce(ti.primary_intent_label, '') AS primary_intent_label
  FROM kw_period k
  LEFT JOIN (
    SELECT
      term_norm AS term_norm,
      arbitrary(primary_intent_id)    AS primary_intent_id,
      arbitrary(primary_intent_label) AS primary_intent_label
    FROM term_intents
    GROUP BY term_norm
  ) AS ti ON ti.term_norm = lower(k.keyword)
  WHERE
    ({{min_search_frequency_rank}} = 0 OR k.search_query_score <= {{min_search_frequency_rank}})
    AND ({{min_impressions}} = 0 OR COALESCE(k.total_impressions, 0) >= {{min_impressions}})
),

aggregated AS (
  SELECT
    {{group_by_select_clause}},
    COUNT(*)                                                          AS row_count,
    count(DISTINCT w.keyword)                                              AS keyword_count,
    count(DISTINCT w.company_id)                                           AS company_count,
    count(DISTINCT w.marketplace_country_code)                             AS marketplace_count,
    count(DISTINCT w.week_start)                                           AS week_count,

    SUM(w.search_query_volume)                                        AS total_search_volume,
    SUM(w.total_impressions)                                          AS total_impressions,
    SUM(w.total_clicks)                                               AS total_clicks,
    SUM(w.total_cart_adds)                                            AS total_cart_adds,
    SUM(w.total_purchases)                                            AS total_purchases,
    SUM(w.brand_impressions)                                          AS brand_impressions,
    SUM(w.brand_clicks)                                               AS brand_clicks,
    SUM(w.brand_cart_adds)                                            AS brand_cart_adds,
    SUM(w.brand_purchases)                                            AS brand_purchases,

    -- Weighted brand shares (SUM(brand) / SUM(total))
    CAST(SUM(w.brand_impressions) AS double) / nullif(SUM(w.total_impressions), 0) AS brand_impression_share,
    CAST(SUM(w.brand_clicks) AS double)      / nullif(SUM(w.total_clicks), 0)      AS brand_click_share,
    CAST(SUM(w.brand_cart_adds) AS double)   / nullif(SUM(w.total_cart_adds), 0)   AS brand_cart_add_share,
    CAST(SUM(w.brand_purchases) AS double)   / nullif(SUM(w.total_purchases), 0)   AS brand_purchase_share,

    -- Market-level funnel rates (weighted)
    CAST(SUM(w.total_clicks) AS double)     / nullif(SUM(w.total_impressions), 0) AS market_impression_to_click_rate,
    CAST(SUM(w.total_cart_adds) AS double)  / nullif(SUM(w.total_clicks), 0)      AS market_click_to_cart_rate,
    CAST(SUM(w.total_purchases) AS double)  / nullif(SUM(w.total_cart_adds), 0)   AS market_cart_to_purchase_rate,
    CAST(SUM(w.total_purchases) AS double)  / nullif(SUM(w.total_impressions), 0) AS market_impression_to_purchase_rate,

    -- Brand-level funnel rates (weighted)
    CAST(SUM(w.brand_clicks) AS double)     / nullif(SUM(w.brand_impressions), 0) AS brand_impression_to_click_rate,
    CAST(SUM(w.brand_cart_adds) AS double)  / nullif(SUM(w.brand_clicks), 0)      AS brand_click_to_cart_rate,
    CAST(SUM(w.brand_purchases) AS double)  / nullif(SUM(w.brand_cart_adds), 0)   AS brand_cart_to_purchase_rate,
    CAST(SUM(w.brand_purchases) AS double)  / nullif(SUM(w.brand_impressions), 0) AS brand_impression_to_purchase_rate,

    -- Volume-weighted score
    CAST(SUM(w.search_query_score * w.search_query_volume) AS double)
      / nullif(SUM(w.search_query_volume), 0)                         AS weighted_search_query_score
  FROM enriched w
  GROUP BY {{group_by_clause}}
)

SELECT *
FROM aggregated
ORDER BY total_search_volume DESC NULLS LAST
LIMIT {{limit_top_n}}
