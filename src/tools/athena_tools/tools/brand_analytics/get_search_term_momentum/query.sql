-- Tool query for brand_analytics_get_search_term_momentum (Athena, lakehouse, detail grain)
-- Reads lh_marts.ba_search_query_performance_current, lh_marts.ba_search_terms_current,
-- lh_marts.sku_dimensions, lh_marts.ba_marketplaces, asin_revenue_class_daily (via asinClassCteSql) and
-- lh_aurora.app_companies; intents are ClickHouse MCP state, inlined as VALUES.
--
-- The tool rebuilds the old search_term_smart_snapshot from the two reports it
-- was assembled from:
--
--   * "my" side (volume, my click share, ASIN classification) comes from
--     Search Query Performance: searchquerydata_searchqueryvolume ->
--     search_query_volume and clickdata_asinclickshare -> asin_click_share.
--   * competitor side (the top-3 clicked ASINs of a search term) comes from
--     Top Search Terms, pivoted here on click_share_rank 1/2/3.
--
-- DROPPED OUTPUT FIELDS. rank_N_itemname, rank_N_department and the `category`
-- dimension they fed are not available: the Amazon search-terms payload is not
-- retained, and the competitor ASINs belong to other sellers so the ASIN
-- attributes cannot supply a title either. They are omitted rather than filled
-- with empty strings, so a caller cannot mistake "unknown" for "no department".
-- asin_class is dropped for the same reason; use pareto_abc_class.
--
-- 12 extra weeks are read before start_date so the rolling baselines have
-- history; `windowed` trims back to the requested range.
--
-- Output compatibility: a term without intents reports intent_ids [] and empty
-- primary_intent_id / primary_intent_label (the ClickHouse version's LEFT JOIN
-- defaults), so the coalesces below keep those values.

WITH {{asin_class_cte_sql}},

{{term_intents_cte_sql}},

-- ─── Top-3 clicked ASINs per search term × week ─────────────────────────────
-- A rank that was not reported comes out NULL.
-- ba_search_terms_current holds only the newest week, already de-duplicated.
-- Top Search Terms is MARKETPLACE-WIDE (identical for every seller) and each
-- marketplace is stored once, under whichever company loaded it: rows are chosen
-- per marketplace (see searchTermsSourceScopeSql), never by the caller's
-- company_id, and top3 is joined to the caller's SQP rows on marketplace + week +
-- term only.
top3 AS (
    SELECT
        src.marketplace_id AS marketplace_id,
        src.week_start AS week_start,
        src.search_term AS search_term,
        max(src.clicked_asin) FILTER (WHERE src.click_share_rank = 1) AS rank_1_asin,
        max(src.click_share) FILTER (WHERE src.click_share_rank = 1) AS rank_1_clickshare,
        max(src.conversion_share) FILTER (WHERE src.click_share_rank = 1) AS rank_1_conversionshare,
        max(src.clicked_asin) FILTER (WHERE src.click_share_rank = 2) AS rank_2_asin,
        max(src.click_share) FILTER (WHERE src.click_share_rank = 2) AS rank_2_clickshare,
        max(src.conversion_share) FILTER (WHERE src.click_share_rank = 2) AS rank_2_conversionshare,
        max(src.clicked_asin) FILTER (WHERE src.click_share_rank = 3) AS rank_3_asin,
        max(src.click_share) FILTER (WHERE src.click_share_rank = 3) AS rank_3_clickshare,
        max(src.conversion_share) FILTER (WHERE src.click_share_rank = 3) AS rank_3_conversionshare
    FROM lh_marts.ba_search_terms_current AS src
    WHERE {{st_source_scope_sql}}
      -- Only the terms the caller can join to: the table holds every term of the
      -- marketplace (millions of rows), so it is cut down before the aggregation.
      AND ({{top3_term_filter_sql}})
    GROUP BY src.marketplace_id, src.week_start, src.search_term
),

-- ─── ASIN brand / product family ─────────────────────────────────────────────
-- Newest sku_dimensions row per (company, marketplace, ASIN). Class and revenue
-- share come from asin_revenue_class instead.
asin_dim AS (
    SELECT company_id, marketplace_id, asin, brand, product_family
    FROM (
        SELECT
            company_id,
            amazon_marketplace_id AS marketplace_id,
            child_asin AS asin,
            brand,
            product_family,
            row_number() OVER (
                PARTITION BY company_id, amazon_marketplace_id, child_asin
                ORDER BY source_updated_at DESC, inventory_id DESC
            ) AS rn
        FROM lh_marts.sku_dimensions
        WHERE contains({{company_ids_array}}, company_id) AND child_asin <> 'undefined'
    )
    WHERE rn = 1
),

-- ─── Base rows: one SQP row per ASIN × search term × week, plus its top-3 ────
-- No dates are applied here so `date_bounds` below can find the true max week.
base_filtered AS (
    SELECT
        sqp.company_id AS company_id,
        coalesce(companies.name, 'unknown') AS company_name,
        lower(coalesce(marketplace.country_code, '')) AS marketplace,
        sqp.marketplace_id AS marketplace_id,
        marketplace.marketplace_currency AS currency,
        sqp.week_start AS week_start,
        sqp.search_query AS search_term,
        sqp.asin AS asin,
        coalesce(nullif(dim.brand, ''), 'unknown') AS my_brand,
        coalesce(nullif(dim.product_family, ''), 'unknown') AS product_family,
        coalesce(cls.revenue_abcd_class, 'D') AS revenue_abcd_class,
        coalesce(cls.pareto_abc_class, 'C') AS pareto_abc_class,
        cls.revenue_share AS revenue_share,
        CAST(sqp.search_query_volume AS bigint) AS volume,
        CAST(sqp.asin_click_share AS double) AS my_click_share,
        top3.rank_1_asin AS rank_1_asin,
        top3.rank_1_clickshare AS rank_1_clickshare,
        top3.rank_1_conversionshare AS rank_1_conversionshare,
        top3.rank_2_asin AS rank_2_asin,
        top3.rank_2_clickshare AS rank_2_clickshare,
        top3.rank_2_conversionshare AS rank_2_conversionshare,
        top3.rank_3_asin AS rank_3_asin,
        top3.rank_3_clickshare AS rank_3_clickshare,
        top3.rank_3_conversionshare AS rank_3_conversionshare
    FROM lh_marts.ba_search_query_performance_current AS sqp
    LEFT JOIN asin_dim AS dim
        ON dim.company_id = sqp.company_id
       AND dim.marketplace_id = sqp.marketplace_id
       AND dim.asin = sqp.asin
    {{asin_class_join_sql}}
    LEFT JOIN lh_marts.ba_marketplaces AS marketplace
        ON sqp.marketplace_id = marketplace.marketplace_id
    LEFT JOIN lh_aurora.app_companies AS companies
        ON companies.id = sqp.company_id
    LEFT JOIN top3
        ON top3.marketplace_id = sqp.marketplace_id
       AND top3.week_start = sqp.week_start
       AND top3.search_term = sqp.search_query
    WHERE
        contains({{company_ids_array}}, sqp.company_id)
        -- Scan guard: covers any 52-week lookback plus the 12-week baseline.
        AND sqp.week_start >= date_add('year', -3, current_date)

        AND (
            cardinality({{search_terms_array}}) = 0
            OR {{search_term_match_sql}}
        )

        AND ({{intent_terms_filter_sql}})

        AND (
            cardinality({{marketplaces_array}}) = 0
            OR any_match(
                {{marketplaces_array}},
                m -> lower(m) IN (
                    lower(coalesce(marketplace.country_code, '')),
                    lower(coalesce(marketplace.marketplace_name, '')),
                    lower(sqp.marketplace_id)
                )
            )
        )

        AND (
            cardinality({{brands_array}}) = 0
            OR any_match({{brands_array}}, b -> lower(b) = lower(coalesce(dim.brand, '')))
        )

        AND (
            cardinality({{revenue_abcd_class_array}}) = 0
            OR any_match({{revenue_abcd_class_array}}, c -> upper(c) = upper(coalesce(cls.revenue_abcd_class, 'D')))
        )

        AND (
            cardinality({{pareto_abc_class_array}}) = 0
            OR any_match({{pareto_abc_class_array}}, c -> upper(c) = upper(coalesce(cls.pareto_abc_class, 'C')))
        )

        AND (
            cardinality({{product_families_array}}) = 0
            OR any_match({{product_families_array}}, f -> lower(f) = lower(coalesce(dim.product_family, '')))
        )

        -- asins / competitor_asins are an OR pair: when either is supplied the
        -- row must match at least one of them, on my ASIN or in the top 3.
        AND (
            (cardinality({{asins_array}}) = 0 AND cardinality({{competitor_asins_array}}) = 0)
            OR any_match({{asins_array}}, a -> lower(a) = lower(sqp.asin))
            OR any_match(
                {{competitor_asins_array}},
                a -> lower(a) IN (
                    lower(coalesce(top3.rank_1_asin, '')),
                    lower(coalesce(top3.rank_2_asin, '')),
                    lower(coalesce(top3.rank_3_asin, ''))
                )
            )
        )
),

-- ─── Date window ────────────────────────────────────────────────────────────
-- An empty base yields NULL bounds, and thus no rows.
date_bounds AS (
    SELECT
        coalesce({{start_date_sql}}, date_add('week', -1 * ({{periods_back}} - 1), max(week_start))) AS start_date,
        coalesce({{end_date_sql}}, max(week_start)) AS end_date,
        date_add('week', -12, coalesce({{start_date_sql}}, date_add('week', -1 * ({{periods_back}} - 1), max(week_start)))) AS lookback_start
    FROM base_filtered
),

-- ─── Cap the term set before the window functions ───────────────────────────
-- Guards against carrying every term of a large company; the cap is a
-- multiple of the requested limit so post-filters still have candidates.
-- search_term breaks volume ties at the cap so the chosen set is reproducible.
top_terms AS (
    SELECT search_term
    FROM (
        SELECT search_term, max(volume) AS max_vol
        FROM base_filtered
        WHERE week_start >= (SELECT start_date FROM date_bounds)
          AND week_start <= (SELECT end_date FROM date_bounds)
        GROUP BY search_term
    )
    ORDER BY max_vol DESC NULLS LAST, search_term ASC
    LIMIT {{top_terms_limit}}
),

expanded AS (
    SELECT *
    FROM base_filtered
    WHERE week_start >= (SELECT lookback_start FROM date_bounds)
      AND week_start <= (SELECT end_date FROM date_bounds)
      AND search_term IN (SELECT search_term FROM top_terms)
),

-- ─── Momentum baselines ─────────────────────────────────────────────────────
-- lag() is NULL for a first week, so it reports no week-on-week change and is
-- labelled 'new'.
with_momentum AS (
    SELECT
        *,
        lag(my_click_share, 1) OVER (
            PARTITION BY search_term, asin, marketplace_id, company_id
            ORDER BY week_start
        ) AS prev_week_share,
        my_click_share - lag(my_click_share, 1) OVER (
            PARTITION BY search_term, asin, marketplace_id, company_id
            ORDER BY week_start
        ) AS wow_delta,
        avg(my_click_share) OVER (
            PARTITION BY search_term, asin, marketplace_id, company_id
            ORDER BY week_start
            ROWS BETWEEN 3 PRECEDING AND CURRENT ROW
        ) AS avg_share_l4w,
        avg(my_click_share) OVER (
            PARTITION BY search_term, asin, marketplace_id, company_id
            ORDER BY week_start
            ROWS BETWEEN 11 PRECEDING AND CURRENT ROW
        ) AS avg_share_l12w
    FROM expanded
),

-- ─── Trim to the requested range and label the signal ───────────────────────
windowed AS (
    SELECT
        *,
        -- The averages are compared at 9 decimals: over the same weeks the 4- and
        -- 12-week windows must tie, and Athena's sliding-window sums can leave them
        -- 1e-17 apart, which would turn 'declining' into 'collapsing'.
        CASE
            WHEN wow_delta IS NULL                                                      THEN 'new'
            WHEN wow_delta > 0 AND round(avg_share_l4w, 9) > round(avg_share_l12w, 9)   THEN 'accelerating'
            WHEN wow_delta > 0                                                          THEN 'growing'
            WHEN wow_delta < 0 AND round(avg_share_l4w, 9) < round(avg_share_l12w, 9)   THEN 'collapsing'
            WHEN wow_delta < 0                                                          THEN 'declining'
            ELSE                                                                             'stable'
        END AS momentum_signal
    FROM with_momentum
    WHERE week_start >= (SELECT start_date FROM date_bounds)
      AND week_start <= (SELECT end_date FROM date_bounds)
),

-- ─── Latest week per (search_term, asin, marketplace) ───────────────────────
current_rows AS (
    SELECT *
    FROM (
        SELECT
            *,
            row_number() OVER (
                PARTITION BY search_term, asin, marketplace_id
                ORDER BY week_start DESC
            ) AS rn
        FROM windowed
    )
    WHERE rn = 1
),

enriched AS (
    SELECT
        c.search_term AS search_term,
        c.company_name AS company_name,
        c.marketplace AS marketplace,
        c.marketplace_id AS marketplace_id,
        c.currency AS currency,
        c.volume AS search_volume,
        c.week_start AS period_start,
        date_add('day', 6, c.week_start) AS period_end,

        c.asin AS my_asin,
        c.my_brand AS my_brand,
        c.my_click_share AS my_click_share,
        c.prev_week_share AS prev_week_share,
        round(c.wow_delta, 6) AS wow_delta,
        round(c.avg_share_l4w, 6) AS avg_share_l4w,
        round(c.avg_share_l12w, 6) AS avg_share_l12w,
        c.momentum_signal AS momentum_signal,

        c.revenue_abcd_class AS revenue_abcd_class,
        c.pareto_abc_class AS pareto_abc_class,
        c.product_family AS product_family,
        round(c.revenue_share, 4) AS revenue_share,

        nullif(c.rank_1_asin, '') AS rank_1_asin,
        c.rank_1_clickshare AS rank_1_clickshare,
        c.rank_1_conversionshare AS rank_1_conversionshare,
        nullif(c.rank_2_asin, '') AS rank_2_asin,
        c.rank_2_clickshare AS rank_2_clickshare,
        c.rank_2_conversionshare AS rank_2_conversionshare,
        nullif(c.rank_3_asin, '') AS rank_3_asin,
        c.rank_3_clickshare AS rank_3_clickshare,
        c.rank_3_conversionshare AS rank_3_conversionshare,

        CASE
            WHEN lower(c.asin) = lower(c.rank_1_asin) THEN 1
            WHEN lower(c.asin) = lower(c.rank_2_asin) THEN 2
            WHEN lower(c.asin) = lower(c.rank_3_asin) THEN 3
        END AS my_position,

        CASE
            WHEN c.rank_1_conversionshare IS NULL THEN false
            WHEN c.rank_1_conversionshare <= {{weak_leader_max_conversion_share}}
                AND coalesce(c.volume, 0) >= {{weak_leader_min_search_volume}} THEN true
            ELSE false
        END AS is_weak_leader,

        coalesce(c.rank_1_conversionshare, 0.0) AS leader_conversion_share,

        IF(
            c.rank_1_conversionshare IS NULL,
            0.0,
            greatest(0.0, 1.0 - c.rank_1_conversionshare) * coalesce(c.volume, 0) / 1000.0
        ) AS displacement_opportunity_score,

        IF(
            c.my_click_share IS NOT NULL AND c.rank_1_clickshare IS NOT NULL,
            c.rank_1_clickshare - c.my_click_share,
            CAST(NULL AS double)
        ) AS click_share_to_leader,

        -- JSON so the row carries a real array (Athena returns ARRAY columns as text).
        CAST(coalesce(ti.intent_ids, CAST(ARRAY[] AS ARRAY(varchar))) AS JSON) AS intent_ids,
        coalesce(ti.primary_intent_id, '') AS primary_intent_id,
        coalesce(ti.primary_intent_label, '') AS primary_intent_label
    FROM current_rows AS c
    LEFT JOIN term_intents AS ti
        ON ti.company_id = c.company_id
       AND ti.term_norm = lower(c.search_term)
),

filtered AS (
    SELECT *
    FROM enriched
    WHERE
        (
            cardinality({{momentum_signals_array}}) = 0
            OR any_match({{momentum_signals_array}}, s -> lower(s) = lower(momentum_signal))
        )
        AND ({{min_click_share}} = 0 OR coalesce(my_click_share, 0) >= {{min_click_share}})
        AND ({{min_search_volume}} = 0 OR coalesce(search_volume, 0) >= {{min_search_volume}})
)

-- The window ORDER BY and the final ORDER BY must be identical and total.
-- With only the sort column to order by, ties are broken independently by the
-- window and by the final sort, so a LIMITed "top N" can come back carrying
-- arbitrary rank values. Ordering the result by the computed rank, and giving
-- both sorts the same key tiebreakers, keeps the two in lockstep.
SELECT
    row_number() OVER (
        ORDER BY {{sort_column}} {{sort_direction}} NULLS LAST,
                 search_term ASC, my_asin ASC, marketplace_id ASC
    ) AS "rank",
    f.*,
    (SELECT max(classification_as_of) FROM asin_revenue_class) AS classification_as_of
FROM filtered AS f
ORDER BY "rank" ASC
LIMIT {{limit_top_n}}
