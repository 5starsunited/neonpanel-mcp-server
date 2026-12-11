-- Tool query for brand_analytics_get_competitive_landscape (Athena, lakehouse, GROUPED variant)
-- Reads lh_marts.ba_search_terms_current and lh_marts.ba_marketplaces.
--
-- Portfolio rollup across search_term / marketplace / intent. Returns one row
-- per bucket in `aggregations` instead of per-term `items`.
--
-- Volume weighting uses 1/(1+search_frequency_rank) so popular keywords dominate.
-- my_term_coverage_rate = distinct terms where any my_asin appears / distinct
-- terms in the bucket.
--
-- The `category` dimension of the original version is gone: departmentname came
-- from the raw Amazon payload, which is not retained.

WITH {{term_intents_cte_sql}},

-- Top Search Terms is MARKETPLACE-WIDE (identical for every seller) and each marketplace
-- is stored once, under whichever company loaded it, so rows are chosen per marketplace
-- by searchTermsSourceScopeSql (in _lakehouse.ts), never by the caller's company_id.
-- lh_marts.ba_search_terms_current is already deduplicated and holds only the newest week.
base_filtered AS (
    SELECT
        lower(coalesce(nullif(marketplace.country_code, ''), st.marketplace_id)) AS marketplace,
        st.week_start AS week_start,
        st.search_term AS search_term,
        st.search_frequency_rank AS search_frequency_rank,
        coalesce(st.clicked_asin, '') AS asin,
        st.click_share AS click_share,
        st.conversion_share AS conversion_share
    FROM (
        SELECT
            src.marketplace_id, src.week_start, src.search_term, src.search_frequency_rank,
            src.clicked_asin, src.click_share, src.conversion_share
        FROM lh_marts.ba_search_terms_current AS src
        WHERE {{st_source_scope_sql}}
          AND (
              cardinality({{search_terms_array}}) = 0
              OR any_match({{search_terms_array}}, term -> lower(term) = lower(src.search_term))
          )
          -- Unnarrowed rollups only (see grouped_rank_cap_sql in register.ts).
          AND ({{grouped_rank_cap_sql}})
    ) AS st
    LEFT JOIN lh_marts.ba_marketplaces AS marketplace
        ON st.marketplace_id = marketplace.marketplace_id
    WHERE
        TRUE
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

term_intents_flat AS (
    SELECT
        term_norm,
        arbitrary(primary_intent_id) AS primary_intent_id,
        arbitrary(primary_intent_label) AS primary_intent_label
    FROM term_intents
    GROUP BY term_norm
),

-- An unclassified term has intent '__UNCLASSIFIED__' and label '' (the ClickHouse contract).
enriched AS (
    SELECT
        w.marketplace AS marketplace,
        w.period_start AS period_start,
        w.search_term AS search_term,
        w.search_frequency_rank AS search_frequency_rank,
        w.asin AS asin,
        w.click_share AS click_share,
        w.conversion_share AS conversion_share,
        coalesce(ti.primary_intent_id, '__UNCLASSIFIED__') AS primary_intent_id,
        coalesce(ti.primary_intent_label, '') AS primary_intent_label,
        1.0 / (1.0 + CAST(coalesce(w.search_frequency_rank, 0) AS double)) AS volume_weight,
        any_match({{my_asins_array}}, a -> lower(a) = lower(w.asin)) AS is_mine,
        any_match({{competitor_asins_array}}, a -> lower(a) = lower(w.asin)) AS is_competitor
    FROM windowed AS w
    LEFT JOIN term_intents_flat AS ti
        ON ti.term_norm = lower(w.search_term)
),

aggregated AS (
    SELECT
        {{group_by_select_clause}},
        arbitrary(e.primary_intent_label) AS primary_intent_label,
        count(*) AS row_count,
        count(DISTINCT e.search_term) AS term_count,
        count(DISTINCT e.asin) AS asin_count,
        count(DISTINCT e.marketplace) AS marketplace_count,
        count(DISTINCT e.period_start) AS period_count,
        sum(e.volume_weight) AS volume_score,
        -- Volume-weighted shares (weight = 1/(1+SFR); popular keywords contribute more)
        sum(coalesce(e.click_share, 0.0) * e.volume_weight) / nullif(sum(e.volume_weight), 0)
            AS click_share_weighted,
        sum(coalesce(e.conversion_share, 0.0) * e.volume_weight) / nullif(sum(e.volume_weight), 0)
            AS conversion_share_weighted,
        avg(coalesce(e.click_share, 0.0)) AS click_share_avg,
        avg(coalesce(e.conversion_share, 0.0)) AS conversion_share_avg,
        avg(CAST(coalesce(e.search_frequency_rank, 0) AS double)) AS search_frequency_rank_avg,
        min(e.search_frequency_rank) AS search_frequency_rank_min,
        -- My presence (distinct terms where any my_asin appears in this bucket)
        count(DISTINCT IF(e.is_mine, e.search_term)) AS my_term_count,
        CAST(count(DISTINCT IF(e.is_mine, e.search_term)) AS double)
            / nullif(count(DISTINCT e.search_term), 0) AS my_term_coverage_rate,
        -- Competitor presence
        count(DISTINCT IF(e.is_competitor, e.search_term)) AS competitor_term_count
    FROM enriched AS e
    GROUP BY {{group_by_clause}}
)

SELECT *
FROM aggregated
ORDER BY volume_score DESC NULLS LAST
LIMIT {{limit_top_n}}
