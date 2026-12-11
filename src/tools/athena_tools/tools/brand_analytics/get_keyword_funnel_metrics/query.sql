-- Tool: brand_analytics_get_keyword_funnel_metrics
-- Purpose: Raw funnel stage metrics (Impressions → Clicks → Cart Adds → Purchases)
--          with brand share vs total market at each stage, plus WoW trending.
-- Source:  Athena, lakehouse: lh_marts.ba_search_query_performance (the SQP weekly report,
--          enriched with ASIN attributes); lh_marts.ba_marketplaces supplies country_code.
-- Difference from analyze_search_query_performance:
--   • Keyword-centric (optional keywords filter with match_type, returns all if omitted)
--   • Returns raw funnel totals + shares, NOT scored RYG signals
--   • Computes funnel stage drop-off rates
-- NOTE: revenue_abcd_class / pareto_abc_class come from the inventory-planning
--       snapshot (see asin_class), so they are stable between runs but remain
--       as-of attributes of the ASIN, not the class in effect during a past
--       report week. `classification_as_of` carries the snapshot load date.

WITH {{asin_class_cte_sql}},

{{term_intents_cte_sql}},

-- ─── 1. Pull raw SQP rows, apply keyword + standard filters ────────────────
raw AS (
  SELECT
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

    -- Keyword matching (optional — when empty, returns all keywords).
    -- startsWith/position rather than LIKE: a keyword containing % or _ would
    -- otherwise act as a wildcard and silently widen the match.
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

    -- Optional marketplace
    AND (
      cardinality({{marketplaces_array}}) = 0
      OR any_match(
           {{marketplaces_array}},
           m -> lower(m) IN (lower(coalesce(marketplace.country_code, '')), lower(coalesce(marketplace.marketplace_name, '')))
         )
    )

    -- Optional ASIN filter
    AND (cardinality({{asins_array}}) = 0 OR any_match({{asins_array}}, a -> lower(a) = lower(sqp.asin)))

    -- Optional brand filter
    AND (cardinality({{brands_array}}) = 0 OR any_match({{brands_array}}, b -> lower(b) = lower(coalesce(sqp.brand, ''))))

    -- Optional product family
    AND (cardinality({{product_families_array}}) = 0
         OR any_match({{product_families_array}}, f -> lower(f) = lower(coalesce(sqp.product_family, ''))))

    -- Optional revenue ABCD class
    AND (cardinality({{revenue_abcd_class_array}}) = 0
         OR any_match({{revenue_abcd_class_array}}, c -> upper(c) = upper(coalesce(cls.revenue_abcd_class, ''))))

    -- Optional Pareto ABC class
    AND (cardinality({{pareto_abc_class_array}}) = 0
         OR any_match({{pareto_abc_class_array}}, c -> upper(c) = upper(coalesce(cls.pareto_abc_class, ''))))
),

-- ─── 2. Determine date window ──────────────────────────────────────────────
-- lookback_start reaches one week further back so the LAG has a prior row even
-- when periods_back = 1.
date_bounds AS (
  SELECT
    coalesce({{start_date_sql}}, date_add('week', -1 * ({{periods_back}} - 1), max(week_start))) AS start_date,
    coalesce({{end_date_sql}}, max(week_start)) AS end_date,
    date_add('week', -1, coalesce({{start_date_sql}}, date_add('week', -1 * ({{periods_back}} - 1), max(week_start)))) AS lookback_start
  FROM raw
),

windowed AS (
  SELECT *
  FROM raw
  WHERE week_start >= (SELECT lookback_start FROM date_bounds)
    AND week_start <= (SELECT end_date FROM date_bounds)
),

-- ─── 3. Aggregate to keyword × period level ────────────────────────────────
-- One keyword can appear across multiple ASINs; we aggregate brand-level shares.
keyword_agg AS (
  SELECT
    w.search_query                                                AS keyword,
    w.marketplace                                                 AS marketplace,
    w.week_start                                                  AS period_start,
    date_add('day', 6, w.week_start)                                      AS period_end,

    -- Search volume and score (use max since it's the same per keyword per period)
    MAX(w.search_query_volume)                                    AS search_query_volume,
    MAX(w.search_query_score)                                     AS search_query_score,

    -- Impressions (total repeats on every ASIN row for the query-week, so MAX
    -- takes it once; brand = sum across this company's ASINs)
    MAX(w.total_query_impression_count)                           AS total_impressions,
    SUM(w.asin_impression_count)                                  AS brand_impressions,
    CASE WHEN MAX(w.total_query_impression_count) > 0
      THEN CAST(SUM(w.asin_impression_count) AS double) / MAX(w.total_query_impression_count)
      ELSE 0 END                                                  AS brand_impression_share,

    -- Clicks
    MAX(w.total_click_count)                                      AS total_clicks,
    SUM(w.asin_click_count)                                       AS brand_clicks,
    CASE WHEN MAX(w.total_click_count) > 0
      THEN CAST(SUM(w.asin_click_count) AS double) / MAX(w.total_click_count)
      ELSE 0 END                                                  AS brand_click_share,

    -- Cart Adds
    MAX(w.total_cart_add_count)                                   AS total_cart_adds,
    SUM(w.asin_cart_add_count)                                    AS brand_cart_adds,
    CASE WHEN MAX(w.total_cart_add_count) > 0
      THEN CAST(SUM(w.asin_cart_add_count) AS double) / MAX(w.total_cart_add_count)
      ELSE 0 END                                                  AS brand_cart_add_share,

    -- Purchases
    MAX(w.total_purchase_count)                                   AS total_purchases,
    SUM(w.asin_purchase_count)                                    AS brand_purchases,
    CASE WHEN MAX(w.total_purchase_count) > 0
      THEN CAST(SUM(w.asin_purchase_count) AS double) / MAX(w.total_purchase_count)
      ELSE 0 END                                                  AS brand_purchase_share

  FROM windowed w
  GROUP BY
    w.search_query,
    w.marketplace,
    w.week_start
),

-- ─── 4. WoW trends via lag ─────────────────────────────────────────────────
-- No prior week yields NULL, not a fabricated 0 delta.
with_trends AS (
  SELECT
    k.*,

    k.brand_impression_share - lag(k.brand_impression_share, 1)
      OVER (PARTITION BY k.keyword, k.marketplace ORDER BY k.period_start)
      AS brand_impression_share_wow,
    k.brand_click_share - lag(k.brand_click_share, 1)
      OVER (PARTITION BY k.keyword, k.marketplace ORDER BY k.period_start)
      AS brand_click_share_wow,
    k.brand_cart_add_share - lag(k.brand_cart_add_share, 1)
      OVER (PARTITION BY k.keyword, k.marketplace ORDER BY k.period_start)
      AS brand_cart_add_share_wow,
    k.brand_purchase_share - lag(k.brand_purchase_share, 1)
      OVER (PARTITION BY k.keyword, k.marketplace ORDER BY k.period_start)
      AS brand_purchase_share_wow

  FROM keyword_agg k
),

-- ─── 5. Funnel drop-off rates ──────────────────────────────────────────────
with_funnel AS (
  SELECT
    t.*,

    -- Market-level funnel rates
    CASE WHEN t.total_impressions > 0
      THEN CAST(t.total_clicks AS double) / t.total_impressions ELSE NULL END
      AS market_impression_to_click_rate,
    CASE WHEN t.total_clicks > 0
      THEN CAST(t.total_cart_adds AS double) / t.total_clicks ELSE NULL END
      AS market_click_to_cart_rate,
    CASE WHEN t.total_cart_adds > 0
      THEN CAST(t.total_purchases AS double) / t.total_cart_adds ELSE NULL END
      AS market_cart_to_purchase_rate,
    CASE WHEN t.total_impressions > 0
      THEN CAST(t.total_purchases AS double) / t.total_impressions ELSE NULL END
      AS market_impression_to_purchase_rate,

    -- Brand-level funnel rates
    CASE WHEN t.brand_impressions > 0
      THEN CAST(t.brand_clicks AS double) / t.brand_impressions ELSE NULL END
      AS brand_impression_to_click_rate,
    CASE WHEN t.brand_clicks > 0
      THEN CAST(t.brand_cart_adds AS double) / t.brand_clicks ELSE NULL END
      AS brand_click_to_cart_rate,
    CASE WHEN t.brand_cart_adds > 0
      THEN CAST(t.brand_purchases AS double) / t.brand_cart_adds ELSE NULL END
      AS brand_cart_to_purchase_rate,
    CASE WHEN t.brand_impressions > 0
      THEN CAST(t.brand_purchases AS double) / t.brand_impressions ELSE NULL END
      AS brand_impression_to_purchase_rate

  FROM with_trends t
),

-- ─── 6. Keep only latest period per keyword for the final output ───────────
-- (trend rows from earlier periods were only needed for the LAG calculation)
-- The key columns are renamed so they do not clash with with_funnel's in the join below.
latest_period AS (
  SELECT
    keyword           AS lp_keyword,
    marketplace       AS lp_marketplace,
    MAX(period_start) AS lp_max_period_start
  FROM with_funnel
  GROUP BY keyword, marketplace
),

final AS (
  SELECT
    f.*,
    -- A keyword without intents carries [] and '' (the ClickHouse contract).
    CAST(coalesce(ti.intent_ids, CAST(ARRAY[] AS ARRAY(varchar))) AS JSON) AS intent_ids,
    coalesce(ti.primary_intent_id, '') AS primary_intent_id,
    coalesce(ti.primary_intent_label, '') AS primary_intent_label,
    -- Lifted into response meta by register.ts (window + "data as of" week).
    (SELECT start_date FROM date_bounds) AS _window_start,
    (SELECT end_date FROM date_bounds)   AS _window_end
  FROM with_funnel f
  INNER JOIN latest_period lp
    ON  f.keyword      = lp.lp_keyword
    AND f.marketplace  = lp.lp_marketplace
    AND f.period_start = lp.lp_max_period_start
  -- Intent enrichment: flatten across companies (keyword_agg is not split by company).
  LEFT JOIN (
    SELECT
      term_norm AS term_norm,
      array_distinct(flatten(array_agg(intent_ids))) AS intent_ids,
      arbitrary(primary_intent_id)                   AS primary_intent_id,
      arbitrary(primary_intent_label)                AS primary_intent_label
    FROM term_intents
    GROUP BY term_norm
  ) AS ti ON ti.term_norm = lower(f.keyword)
  WHERE
    -- windowed reads one extra week for the WoW LAG. Without this bound, a
    -- keyword absent from the newest week kept its lookback-week row as its
    -- "latest period", so periods_back = 1 returned two different weeks.
    f.period_start >= (SELECT start_date FROM date_bounds)
    -- Optional min_search_query_score filter
    AND
    ({{min_search_frequency_rank}} = 0 OR f.search_query_score <= {{min_search_frequency_rank}})
    -- Optional min_impressions
    AND ({{min_impressions}} = 0 OR COALESCE(f.total_impressions, 0) >= {{min_impressions}})
)

-- The window ORDER BY and the final ORDER BY must be identical and total.
-- With only {{sort_column}} to order by, ties are broken independently by the
-- window and by the final sort, so a LIMITed "top N" can come back carrying
-- arbitrary rank values. Ordering the result by the computed rank, and giving
-- both sorts the same key tiebreakers, keeps the two in lockstep.
SELECT
  row_number() OVER (
    ORDER BY {{sort_column}} {{sort_direction}} NULLS LAST,
             keyword ASC, marketplace ASC, period_start ASC
  ) AS "rank",
  final.*
FROM final
ORDER BY "rank" ASC
LIMIT {{limit_top_n}}
