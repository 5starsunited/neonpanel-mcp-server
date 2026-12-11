-- Tool query for brand_analytics_get_competitive_landscape (Athena, lakehouse, detail grain)
-- Reads lh_marts.ba_search_terms_current, lh_marts.ba_marketplaces, lh_marts.ba_asin_attributes.
--
-- lh_marts.ba_search_terms_current is Amazon Top Search Terms, one row per company x
-- marketplace x week x search term x clicked ASIN, already deduplicated (newest export
-- per row, tombstones removed) and holding only the newest week.
--
-- DROPPED `category`. departmentname came from the raw Amazon payload, which is not
-- retained (raw_payload is empty for this report). The `category` filter and the
-- `category` group_by dimension are therefore gone rather than silently matching nothing.
--
-- title / brand are NULL for competitor ASINs. Amazon's clickeditemname is likewise not
-- retained, so the only titles available are the ones NeonPanel holds for the seller's
-- OWN catalog (ba_asin_attributes). Competitor rows carry JSON null instead of a
-- fabricated string, so a caller cannot mistake "we do not know this product" for
-- "this product has no title".
--
-- top_3_products, weak_leader_analysis and share_gaps are returned as structured
-- columns (top_3_products as JSON, the other two as cl_* scalar columns); register.ts
-- serialises them into the JSON strings of the tool contract.

WITH {{term_intents_cte_sql}},

-- ─── Own-catalog titles, pre-collapsed ──────────────────────────────────────
-- Grouped before the join: ba_asin_attributes can hold more than one row per
-- (company, marketplace, asin), and a fan-out here would double-count the
-- avg(click_share) in `aggregated_base`. Keyed by marketplace + ASIN only: the
-- search-terms rows are marketplace-wide (their company_id is just the loader), so
-- titles come from the caller's own catalog, matched on the clicked ASIN.
asin_attrs AS (
    SELECT
        coalesce(marketplace_id, '') AS marketplace_id,
        asin AS asin,
        arbitrary(title) AS title,
        arbitrary(brand) AS brand
    FROM lh_marts.ba_asin_attributes
    WHERE contains({{company_ids_array}}, coalesce(company_id, 0))
    GROUP BY coalesce(marketplace_id, ''), asin
),

-- ─── Base rows ──────────────────────────────────────────────────────────────
-- No date window here so `date_bounds` below can find the true latest week.
--
-- Top Search Terms is MARKETPLACE-WIDE (identical for every seller) and each marketplace
-- is stored once, under whichever company loaded it, so rows are chosen per marketplace
-- by searchTermsSourceScopeSql (in _lakehouse.ts), never by the caller's company_id.
base_filtered AS (
    SELECT
        st.marketplace_id AS marketplace_id,
        lower(coalesce(nullif(marketplace.country_code, ''), st.marketplace_id)) AS marketplace,
        st.week_start AS week_start,
        st.search_term AS search_term,
        st.search_frequency_rank AS search_frequency_rank,
        coalesce(st.clicked_asin, '') AS asin,
        st.click_share_rank AS click_share_rank,
        st.click_share AS click_share,
        st.conversion_share AS conversion_share,
        attrs.title AS title,
        attrs.brand AS brand
    FROM (
        SELECT
            src.company_id, src.marketplace_id, src.week_start, src.search_term,
            src.search_frequency_rank, src.clicked_asin, src.click_share_rank,
            src.click_share, src.conversion_share
        FROM lh_marts.ba_search_terms_current AS src
        WHERE {{st_source_scope_sql}}
          AND (
              cardinality({{search_terms_array}}) = 0
              OR any_match({{search_terms_array}}, term -> lower(term) = lower(src.search_term))
          )
          AND ({{st_term_prefilter_sql}})
    ) AS st
    LEFT JOIN lh_marts.ba_marketplaces AS marketplace
        ON st.marketplace_id = marketplace.marketplace_id
    LEFT JOIN asin_attrs AS attrs
        ON attrs.marketplace_id = st.marketplace_id
       AND attrs.asin = coalesce(st.clicked_asin, '')
    WHERE
        TRUE
        -- Scan guard: covers the widest supported window (26 quarters back).
        AND st.week_start >= date_add('year', -7, current_date)

        AND ({{intent_terms_filter_sql}})

        AND (
            cardinality({{marketplaces_array}}) = 0
            OR any_match(
                {{marketplaces_array}},
                m -> lower(m) IN (
                    lower(coalesce(marketplace.country, '')),
                    lower(coalesce(marketplace.country_code, '')),
                    lower(coalesce(marketplace.marketplace_name, '')),
                    lower(st.marketplace_id)
                )
            )
        )

        AND (
            (cardinality({{my_asins_array}}) = 0 AND cardinality({{competitor_asins_array}}) = 0)
            OR any_match({{my_asins_array}}, a -> lower(a) = lower(coalesce(st.clicked_asin, '')))
            OR any_match({{competitor_asins_array}}, a -> lower(a) = lower(coalesce(st.clicked_asin, '')))
        )
),

-- ─── Period window ──────────────────────────────────────────────────────────
-- An empty base yields NULL bounds and thus no rows.
date_bounds AS (
    SELECT
        coalesce(
            {{start_date_sql}},
            date_add({{period_unit_sql}}, -1 * ({{periods_back}} - 1), date_trunc({{period_unit_sql}}, max(week_start)))
        ) AS start_date,
        coalesce(
            {{end_date_sql}},
            date_add('day', -1, date_add({{period_unit_sql}}, 1, date_trunc({{period_unit_sql}}, max(week_start))))
        ) AS end_date
    FROM base_filtered
),

windowed AS (
    SELECT
        b.*,
        date_trunc({{period_unit_sql}}, b.week_start) AS period_start
    FROM base_filtered AS b
    WHERE b.week_start >= (SELECT start_date FROM date_bounds)
      AND b.week_start <= (SELECT end_date FROM date_bounds)
),

-- ─── Collapse to one row per search term x period x ASIN ────────────────────
aggregated AS (
    SELECT
        search_term,
        period_start,
        date_add('day', -1, date_add({{period_unit_sql}}, 1, period_start)) AS period_end,
        asin,
        min(search_frequency_rank) AS search_frequency_rank,
        max(title) AS title,
        max(brand) AS brand,
        min(click_share_rank) AS click_share_rank,
        avg(coalesce(click_share, 0.0)) AS click_share,
        avg(coalesce(conversion_share, 0.0)) AS conversion_share
    FROM windowed
    GROUP BY search_term, period_start, asin
),

-- ─── Rank within the period, then read the previous period ──────────────────
-- Unranked ASINs (NULL click_share_rank) go to the back.
ranked_base AS (
    SELECT
        a.*,
        row_number() OVER (
            PARTITION BY a.search_term, a.period_start
            ORDER BY coalesce(a.click_share_rank, 999999) ASC, a.click_share DESC
        ) AS rank_position
    FROM aggregated AS a
),

-- lag() is NULL when the ASIN has no earlier period; the trends below then
-- collapse to zero instead of counting the whole share as a gain.
ranked AS (
    SELECT
        r.*,
        lag(r.click_share, 1) OVER (PARTITION BY r.search_term, r.asin ORDER BY r.period_start) AS click_share_prev,
        lag(r.conversion_share, 1) OVER (PARTITION BY r.search_term, r.asin ORDER BY r.period_start) AS conversion_share_prev,
        lag(r.rank_position, 1) OVER (PARTITION BY r.search_term, r.asin ORDER BY r.period_start) AS prev_position
    FROM ranked_base AS r
),

top3 AS (
    SELECT
        r.*,
        any_match({{my_asins_array}}, a -> lower(a) = lower(r.asin)) AS is_mine,
        any_match({{competitor_asins_array}}, a -> lower(a) = lower(r.asin)) AS is_competitor
    FROM ranked AS r
    WHERE r.rank_position <= 3
),

per_term AS (
    SELECT
        search_term,
        min(search_frequency_rank) AS search_frequency_rank,
        period_start,
        period_end,
        array_agg(
            CAST(
                ROW(
                    rank_position,
                    asin,
                    title,
                    brand,
                    is_mine,
                    click_share,
                    click_share - coalesce(click_share_prev, click_share),
                    conversion_share,
                    conversion_share - coalesce(conversion_share_prev, conversion_share),
                    coalesce(prev_position, rank_position) - rank_position
                )
                AS ROW(position integer, asin varchar, title varchar, brand varchar, is_mine boolean,
                       click_share double, click_share_trend double, conversion_share double,
                       conversion_share_trend double, position_change integer)
            )
            ORDER BY rank_position
        ) AS top_3_products_arr,
        min(rank_position) FILTER (WHERE is_mine) AS my_position,
        max(conversion_share) FILTER (WHERE rank_position = 1) AS leader_conversion_share,
        max(click_share) FILTER (WHERE rank_position = 1) AS leader_click_share,
        max(click_share) FILTER (WHERE is_mine) AS my_click_share,
        max(conversion_share) FILTER (WHERE is_mine) AS my_conversion_share,
        max(IF(is_competitor, 1, 0)) AS has_competitor
    FROM top3
    GROUP BY search_term, period_start, period_end
),

-- Intent ids are mapped per company; flatten across the permitted companies so
-- a term carries the union of its intents.
term_intents_flat AS (
    SELECT
        term_norm,
        array_distinct(flatten(array_agg(intent_ids))) AS intent_ids,
        arbitrary(primary_intent_id) AS primary_intent_id,
        arbitrary(primary_intent_label) AS primary_intent_label
    FROM term_intents
    GROUP BY term_norm
)

SELECT
    pt.search_term AS search_term,
    pt.search_frequency_rank AS search_frequency_rank,
    pt.period_start AS period_start,
    pt.period_end AS period_end,
    CAST(pt.top_3_products_arr AS JSON) AS top_3_products,
    pt.my_position AS my_position,
    -- weak_leader_analysis
    CASE
        WHEN pt.leader_conversion_share IS NULL THEN false
        WHEN pt.leader_conversion_share <= {{weak_leader_max_conversion_share}}
            AND coalesce(pt.search_frequency_rank, 999999999) <= {{weak_leader_min_search_volume_rank}}
            AND ({{weak_leader_require_my_presence}} = 0 OR pt.my_position IS NOT NULL)
            THEN true
        ELSE false
    END AS cl_is_weak_leader,
    coalesce(pt.leader_conversion_share, 0.0) AS cl_leader_conversion_share,
    CASE
        WHEN pt.leader_conversion_share IS NULL THEN 0.0
        ELSE greatest(0.0, 1.0 - pt.leader_conversion_share)
            * (1.0 / (1.0 + CAST(coalesce(pt.search_frequency_rank, 0) AS double)))
            * 100000.0
    END AS cl_displacement_opportunity_score,
    CASE
        WHEN pt.leader_conversion_share IS NULL THEN 'insufficient_data'
        WHEN pt.leader_conversion_share <= {{weak_leader_max_conversion_share}} THEN 'optimize_listing_to_displace'
        ELSE 'monitor_competitor_strength'
    END AS cl_recommended_action,
    -- share_gaps: my_* are NULL when none of my ASINs made the top 3, so the
    -- subtraction is already NULL — no explicit guard needed.
    pt.leader_click_share - pt.my_click_share AS cl_click_share_to_leader,
    pt.leader_conversion_share - pt.my_conversion_share AS cl_conversion_share_to_leader,
    -- A term without intents carries [] and '' (the ClickHouse contract).
    CAST(coalesce(ti.intent_ids, CAST(ARRAY[] AS ARRAY(varchar))) AS JSON) AS intent_ids,
    coalesce(ti.primary_intent_id, '') AS primary_intent_id,
    coalesce(ti.primary_intent_label, '') AS primary_intent_label
FROM per_term AS pt
LEFT JOIN term_intents_flat AS ti
    ON ti.term_norm = lower(pt.search_term)
WHERE cardinality({{competitor_asins_array}}) = 0 OR pt.has_competitor = 1
ORDER BY pt.search_frequency_rank ASC NULLS LAST, pt.search_term ASC, pt.period_start ASC
LIMIT {{limit_top_n}}
