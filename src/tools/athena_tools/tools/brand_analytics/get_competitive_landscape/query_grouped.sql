-- Tool query for brand_analytics_get_competitive_landscape (ClickHouse, GROUPED variant)
--
-- Portfolio rollup across search_term / marketplace / intent. Returns one row
-- per bucket in `aggregations` instead of per-term `items`.
--
-- Volume weighting uses 1/(1+search_frequency_rank) so popular keywords dominate.
-- my_term_coverage_rate = distinct terms where any my_asin appears / distinct
-- terms in the bucket.
--
-- The `category` dimension of the Athena version is gone: departmentname came
-- from the raw Amazon payload, which ClickHouse does not retain.

WITH {{term_intents_cte_sql}},

base_filtered AS MATERIALIZED (
    SELECT
        lower(ifNull(nullIf(marketplace.country_code, ''), st.marketplace_id)) AS marketplace,
        st.week_start AS week_start,
        st.search_term AS search_term,
        st.search_frequency_rank AS search_frequency_rank,
        ifNull(st.clicked_asin, '') AS asin,
        st.click_share AS click_share,
        st.conversion_share AS conversion_share
    -- Reads staging.ba_search_terms directly instead of etl.ba_search_terms_current.
    -- That view dedups with a QUALIFY window partitioned by (report_scope_key, row_key)
    -- and no company_id, so the company / term filters below could not be pushed under
    -- it: every call windowed the latest week for ALL companies (incl. raw_payload) and
    -- hit the 4 GiB ClickHouse memory limit, even for a single search term.
    --
    -- Top Search Terms is MARKETPLACE-WIDE (identical for every seller) and each marketplace
    -- is stored once, under whichever company loaded it, so rows are chosen per marketplace
    -- by searchTermsSourceScopeSql (in _clickhouse.ts), never by the caller's
    -- company_id. Same rule as the view otherwise:
    --   * only the globally latest week (the view's rule; the table has a short TTL),
    --   * tombstones removed, then per row the newest (export_ts, ingested_at, source_version).
    -- The dedup is an argMax GROUP BY on the table's sort-key prefix rather than a
    -- window: even one company's week (4.2M rows for a large seller) exceeds 4 GiB in a
    -- window sort, while the in-order aggregation streams. A report scope belongs to
    -- exactly one marketplace and the week is fixed, so grouping by them is lossless.
    -- Filtering on search_term before the dedup is safe: row_key =
    -- cityHash64(search_term, clicked_asin, click_share_rank).
    FROM (
        SELECT
            src.company_id AS company_id, src.marketplace_id AS marketplace_id, src.week_start AS week_start,
            argMax(src.search_term, (src.export_ts, src.ingested_at, src.source_version)) AS search_term,
            argMax(src.search_frequency_rank, (src.export_ts, src.ingested_at, src.source_version)) AS search_frequency_rank,
            argMax(src.clicked_asin, (src.export_ts, src.ingested_at, src.source_version)) AS clicked_asin,
            argMax(src.click_share_rank, (src.export_ts, src.ingested_at, src.source_version)) AS click_share_rank,
            argMax(src.click_share, (src.export_ts, src.ingested_at, src.source_version)) AS click_share,
            argMax(src.conversion_share, (src.export_ts, src.ingested_at, src.source_version)) AS conversion_share
        -- Qualified src.* references: the argMax aliases above reuse the column
        -- names, and an unqualified name in WHERE would resolve to the aggregate.
        FROM staging.ba_search_terms AS src
        WHERE {{st_source_scope_sql}}
          AND src.is_deleted = 0
          AND src.week_start = (SELECT max(week_start) FROM staging.ba_search_terms)
          AND (
              length({{search_terms_array}}) = 0
              OR arrayExists(term -> lower(term) = lower(src.search_term), {{search_terms_array}})
          )
          -- Unnarrowed rollups only: applied before the dedup so it does not stream every
          -- row of every scoped marketplace (see grouped_rank_cap_sql in register.ts).
          AND ({{grouped_rank_cap_sql}})
        GROUP BY src.company_id, src.marketplace_id, src.week_start, src.report_scope_key, src.row_key
        SETTINGS optimize_aggregation_in_order = 1
    ) AS st
    LEFT JOIN etl.ba_marketplaces AS marketplace
        ON st.marketplace_id = marketplace.marketplace_id
    WHERE
        1
        AND st.week_start >= addYears(today(), -7)

        AND (
            length({{search_terms_array}}) = 0
            OR arrayExists(term -> lower(term) = lower(st.search_term), {{search_terms_array}})
        )

        AND ({{intent_terms_filter_sql}})

        AND (
            length({{marketplaces_array}}) = 0
            OR arrayExists(
                m -> lower(m) IN (
                    lower(ifNull(marketplace.country, '')),
                    lower(ifNull(marketplace.country_code, '')),
                    lower(ifNull(marketplace.marketplace_name, '')),
                    lower(st.marketplace_id)
                ),
                {{marketplaces_array}}
            )
        )

        AND (
            (length({{my_asins_array}}) = 0 AND length({{competitor_asins_array}}) = 0)
            OR arrayExists(a -> lower(a) = lower(ifNull(st.clicked_asin, '')), {{my_asins_array}})
            OR arrayExists(a -> lower(a) = lower(ifNull(st.clicked_asin, '')), {{competitor_asins_array}})
        )
),

date_bounds AS (
    SELECT
        ifNull(
            {{start_date_sql}},
            {{period_add_sql}}(
                {{period_trunc_sql}}(max(toNullable(week_start))),
                -1 * ({{periods_back}} - 1)
            )
        ) AS start_date,
        ifNull(
            {{end_date_sql}},
            addDays({{period_add_sql}}({{period_trunc_sql}}(max(toNullable(week_start))), 1), -1)
        ) AS end_date
    FROM base_filtered
),

windowed AS (
    SELECT
        *,
        {{period_trunc_sql}}(week_start) AS period_start
    FROM base_filtered
    WHERE week_start >= (SELECT start_date FROM date_bounds)
      AND week_start <= (SELECT end_date FROM date_bounds)
),

term_intents_flat AS (
    SELECT
        term_norm AS term_norm,
        any(primary_intent_id) AS primary_intent_id,
        any(primary_intent_label) AS primary_intent_label
    FROM term_intents
    GROUP BY term_norm
),

enriched AS (
    SELECT
        w.marketplace AS marketplace,
        w.period_start AS period_start,
        w.search_term AS search_term,
        w.search_frequency_rank AS search_frequency_rank,
        w.asin AS asin,
        w.click_share AS click_share,
        w.conversion_share AS conversion_share,
        ifNull(ti.primary_intent_id, '__UNCLASSIFIED__') AS primary_intent_id,
        ti.primary_intent_label AS primary_intent_label
    FROM windowed AS w
    LEFT JOIN term_intents_flat AS ti
        ON ti.term_norm = lower(w.search_term)
),

aggregated AS (
    SELECT
        {{group_by_select_clause}},
        any(e.primary_intent_label) AS primary_intent_label,
        count() AS row_count,
        uniqExact(e.search_term) AS term_count,
        uniqExact(e.asin) AS asin_count,
        uniqExact(e.marketplace) AS marketplace_count,
        uniqExact(e.period_start) AS period_count,
        sum(1.0 / (1.0 + toFloat64(ifNull(e.search_frequency_rank, 0)))) AS volume_score,
        -- Volume-weighted shares (weight = 1/(1+SFR); popular keywords contribute more)
        sum(ifNull(e.click_share, 0.0) * (1.0 / (1.0 + toFloat64(ifNull(e.search_frequency_rank, 0)))))
            / nullIf(sum(1.0 / (1.0 + toFloat64(ifNull(e.search_frequency_rank, 0)))), 0)
            AS click_share_weighted,
        sum(ifNull(e.conversion_share, 0.0) * (1.0 / (1.0 + toFloat64(ifNull(e.search_frequency_rank, 0)))))
            / nullIf(sum(1.0 / (1.0 + toFloat64(ifNull(e.search_frequency_rank, 0)))), 0)
            AS conversion_share_weighted,
        avg(ifNull(e.click_share, 0.0)) AS click_share_avg,
        avg(ifNull(e.conversion_share, 0.0)) AS conversion_share_avg,
        avg(toFloat64(ifNull(e.search_frequency_rank, 0))) AS search_frequency_rank_avg,
        min(e.search_frequency_rank) AS search_frequency_rank_min,
        -- My presence (distinct terms where any my_asin appears in this bucket)
        uniqExactIf(e.search_term, arrayExists(a -> lower(a) = lower(e.asin), {{my_asins_array}}))
            AS my_term_count,
        uniqExactIf(e.search_term, arrayExists(a -> lower(a) = lower(e.asin), {{my_asins_array}})) * 1.0
            / nullIf(uniqExact(e.search_term), 0) AS my_term_coverage_rate,
        -- Competitor presence
        uniqExactIf(e.search_term, arrayExists(a -> lower(a) = lower(e.asin), {{competitor_asins_array}}))
            AS competitor_term_count
    FROM enriched AS e
    GROUP BY {{group_by_clause}}
)

SELECT *
FROM aggregated
ORDER BY volume_score DESC NULLS LAST
LIMIT {{limit_top_n}}
