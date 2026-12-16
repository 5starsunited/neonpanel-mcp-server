-- Tool query (GROUPED variant) for brand_analytics_analyze_search_query_performance (Athena, lakehouse).
-- Reads lh_marts.ba_search_query_performance, lh_marts.ba_marketplaces,
-- lh_marts.asin_revenue_class_daily and lh_aurora.app_companies; intents are MCP state read from
-- the Brand Analytics Iceberg state tables (term_intents).
-- Produces weighted aggregations over the chosen group_by dimensions.
-- Skips per-row signals/thresholds — those only make sense at row level.
--
-- Like the row-level query, this rebuilds the child and parent rows the
-- snapshot table used to materialize. Only the columns the aggregation needs are
-- carried. See query.sql for the parent-grain and filter-ordering notes.
-- Every ratio of two counts casts to double (Athena divides integers as integers).

WITH {{asin_class_cte_sql}},

{{term_intents_cte_sql}},

base_child AS (
    SELECT
        coalesce(companies.name, 'unknown') AS company,
        lower(coalesce(marketplace.marketplace_name, 'unknown')) AS marketplace,
        lower(coalesce(marketplace.country_code, 'unknown')) AS marketplace_country_code,
        IF(lower(trim(coalesce(sqp.parent_asin, ''))) IN ('', 'undefined', 'null', 'none'), sqp.asin, sqp.parent_asin) AS parent_asin,
        coalesce(cls.revenue_abcd_class, 'D') AS revenue_abcd_class,
        coalesce(cls.pareto_abc_class, 'C') AS pareto_abc_class,
        coalesce(nullif(sqp.brand, ''), 'unknown') AS brand,
        sqp.asin AS asin,
        sqp.search_query AS searchquerydata_searchquery,
        sqp.search_query_score AS searchquerydata_searchqueryscore,
        sqp.search_query_volume AS searchquerydata_searchqueryvolume,
        sqp.total_query_impression_count AS impressiondata_totalqueryimpressioncount,
        sqp.asin_impression_count AS impressiondata_asinimpressioncount,
        sqp.total_click_count AS clickdata_totalclickcount,
        sqp.asin_click_count AS clickdata_asinclickcount,
        try_cast(json_extract_scalar(sqp.raw_payload, '$.clickdata_asinmedianclickprice_amount') AS double) AS clickdata_asinmedianclickprice_amount,
        sqp.total_cart_add_count AS cartadddata_totalcartaddcount,
        sqp.asin_cart_add_count AS cartadddata_asincartaddcount,
        sqp.total_purchase_count AS purchasedata_totalpurchasecount,
        sqp.asin_purchase_count AS purchasedata_asinpurchasecount,
        try_cast(json_extract_scalar(sqp.raw_payload, '$.purchasedata_asinmedianpurchaseprice_amount') AS double) AS purchasedata_asinmedianpurchaseprice_amount,
        IF(coalesce(sqp.asin_impression_share, 0) = 0, NULL, sqp.asin_click_share / sqp.asin_impression_share) AS kpi_ctr_advantage,
        sqp.company_id AS company_id,
        sqp.week_start AS week_start,
        'child' AS row_type,
        coalesce(nullif(sqp.product_family, ''), 'unknown') AS product_family
    FROM lh_marts.ba_search_query_performance AS sqp
    {{asin_class_join_sql}}
    LEFT JOIN lh_marts.ba_marketplaces AS marketplace
        ON sqp.marketplace_id = marketplace.marketplace_id
    LEFT JOIN lh_aurora.app_companies AS companies
        ON companies.id = sqp.company_id
    WHERE
        sqp.company_id IN ({{company_ids_list}})
        AND (
            cardinality({{search_terms_array}}) = 0
            OR any_match({{search_terms_array}}, t -> lower(t) = lower(sqp.search_query))
        )
        AND ({{intent_terms_filter_sql}})
        AND (
            cardinality({{marketplaces_array}}) = 0
            OR any_match(
                {{marketplaces_array}},
                m -> lower(m) IN (
                    lower(coalesce(marketplace.country_code, '')),
                    lower(coalesce(marketplace.marketplace_name, ''))
                )
            )
        )
        AND (
            cardinality({{parent_asins_array}}) = 0
            OR any_match({{parent_asins_array}}, a -> lower(a) = lower(IF(lower(trim(coalesce(sqp.parent_asin, ''))) IN ('', 'undefined', 'null', 'none'), sqp.asin, sqp.parent_asin)))
        )
        AND (cardinality({{asins_array}}) = 0 OR any_match({{asins_array}}, a -> lower(a) = lower(sqp.asin)))
        AND (
            cardinality({{product_families_array}}) = 0
            OR any_match({{product_families_array}}, f -> lower(f) = lower(coalesce(sqp.product_family, '')))
        )
),

-- Derived from base_child BEFORE the revenue/pareto class filters are applied
-- (those live in `windowed`). If the window were derived from the classified
-- subset, a week in which none of the caller's classes happen to have traffic
-- would push max(week_start) backwards and the tool would silently answer
-- "latest week" with a months-old week.
date_bounds AS (
    SELECT
        coalesce({{start_date_sql}}, date_add('week', -1 * ({{periods_back}} - 1), max(week_start))) AS start_date,
        coalesce({{end_date_sql}}, max(week_start)) AS end_date
    FROM base_child
),

windowed AS (
    SELECT *
    FROM base_child
    WHERE week_start >= (SELECT start_date FROM date_bounds)
      AND week_start <= (SELECT end_date FROM date_bounds)
      -- An empty revenue_abcd_class filter means NO filter, matching every
      -- other Brand Analytics tool. It used to default to A+B (a params
      -- artifact), which silently deleted most rows: classification
      -- coverage is partial, and an unclassified ASIN falls back to 'D'.
      AND (
          cardinality({{revenue_abcd_class_array}}) = 0
          OR any_match({{revenue_abcd_class_array}}, c -> upper(c) = upper(revenue_abcd_class))
      )
      AND (
          cardinality({{pareto_abc_class_array}}) = 0
          OR any_match({{pareto_abc_class_array}}, c -> upper(c) = upper(pareto_abc_class))
      )
),

-- parent_sums does the pure aggregation and parent_agg derives the ratios.
parent_sums AS (
    SELECT
        company AS company,
        marketplace AS marketplace,
        marketplace_country_code AS marketplace_country_code,
        parent_asin AS parent_asin,
        week_start AS week_start,
        max(revenue_abcd_class) AS revenue_abcd_class,
        max(pareto_abc_class) AS pareto_abc_class,
        max(brand) AS brand,
        max(searchquerydata_searchquery) AS searchquerydata_searchquery,
        max(searchquerydata_searchqueryscore) AS searchquerydata_searchqueryscore,
        max(searchquerydata_searchqueryvolume) AS searchquerydata_searchqueryvolume,
        sum(impressiondata_totalqueryimpressioncount) AS impressiondata_totalqueryimpressioncount,
        sum(impressiondata_asinimpressioncount) AS impressiondata_asinimpressioncount,
        sum(clickdata_totalclickcount) AS clickdata_totalclickcount,
        sum(clickdata_asinclickcount) AS clickdata_asinclickcount,
        sum(cartadddata_totalcartaddcount) AS cartadddata_totalcartaddcount,
        sum(cartadddata_asincartaddcount) AS cartadddata_asincartaddcount,
        sum(purchasedata_totalpurchasecount) AS purchasedata_totalpurchasecount,
        sum(purchasedata_asinpurchasecount) AS purchasedata_asinpurchasecount,
        max(company_id) AS company_id,
        max(product_family) AS product_family
    FROM windowed
    GROUP BY
        company,
        marketplace,
        marketplace_country_code,
        parent_asin,
        week_start
),

-- Column list, order and types must match `windowed` exactly for the UNION ALL below.
parent_agg AS (
    SELECT
        company AS company,
        marketplace AS marketplace,
        marketplace_country_code AS marketplace_country_code,
        parent_asin AS parent_asin,
        revenue_abcd_class AS revenue_abcd_class,
        pareto_abc_class AS pareto_abc_class,
        brand AS brand,
        parent_asin AS asin,
        searchquerydata_searchquery AS searchquerydata_searchquery,
        searchquerydata_searchqueryscore AS searchquerydata_searchqueryscore,
        searchquerydata_searchqueryvolume AS searchquerydata_searchqueryvolume,
        impressiondata_totalqueryimpressioncount AS impressiondata_totalqueryimpressioncount,
        impressiondata_asinimpressioncount AS impressiondata_asinimpressioncount,
        clickdata_totalclickcount AS clickdata_totalclickcount,
        clickdata_asinclickcount AS clickdata_asinclickcount,
        CAST(NULL AS double) AS clickdata_asinmedianclickprice_amount,
        cartadddata_totalcartaddcount AS cartadddata_totalcartaddcount,
        cartadddata_asincartaddcount AS cartadddata_asincartaddcount,
        purchasedata_totalpurchasecount AS purchasedata_totalpurchasecount,
        purchasedata_asinpurchasecount AS purchasedata_asinpurchasecount,
        CAST(NULL AS double) AS purchasedata_asinmedianpurchaseprice_amount,
        IF(
            coalesce(impressiondata_totalqueryimpressioncount, 0) = 0
            OR coalesce(impressiondata_asinimpressioncount, 0) = 0
            OR coalesce(clickdata_totalclickcount, 0) = 0,
            NULL,
            (CAST(clickdata_asinclickcount AS double) / clickdata_totalclickcount)
            / (CAST(impressiondata_asinimpressioncount AS double) / impressiondata_totalqueryimpressioncount)
        ) AS kpi_ctr_advantage,
        company_id AS company_id,
        week_start AS week_start,
        'parent' AS row_type,
        product_family AS product_family
    FROM parent_sums
),

final_base AS (
    SELECT * FROM windowed
    UNION ALL
    SELECT * FROM parent_agg
),

filtered AS (
    SELECT
        fb.*,
        ti.intent_ids AS intent_ids,
        -- A term with no intent groups under '' (the ClickHouse tool's output).
        coalesce(ti.primary_intent_id, '') AS primary_intent_id,
        coalesce(ti.primary_intent_label, '') AS primary_intent_label
    FROM final_base AS fb
    LEFT JOIN term_intents AS ti
        ON ti.company_id = fb.company_id
       AND ti.term_norm = lower(fb.searchquerydata_searchquery)
    WHERE cardinality({{row_types_array}}) = 0
       OR any_match({{row_types_array}}, rt -> lower(rt) = lower(fb.row_type))
),

aggregated AS (
    SELECT
        {{group_by_select_clause}},

        -- Sample-size counts
        count(*) AS row_count,
        count(DISTINCT w.searchquerydata_searchquery) AS term_count,
        count(DISTINCT w.asin) AS asin_count,
        count(DISTINCT w.week_start) AS week_count,
        count(DISTINCT w.company_id) AS company_count,
        count(DISTINCT w.marketplace_country_code) AS marketplace_count,

        -- Totals (market)
        sum(coalesce(w.impressiondata_totalqueryimpressioncount, 0)) AS total_impressions,
        sum(coalesce(w.clickdata_totalclickcount, 0)) AS total_clicks,
        sum(coalesce(w.cartadddata_totalcartaddcount, 0)) AS total_cart_adds,
        sum(coalesce(w.purchasedata_totalpurchasecount, 0)) AS total_purchases,
        sum(coalesce(w.searchquerydata_searchqueryvolume, 0)) AS total_search_volume,

        -- Brand (your)
        sum(coalesce(w.impressiondata_asinimpressioncount, 0)) AS brand_impressions,
        sum(coalesce(w.clickdata_asinclickcount, 0)) AS brand_clicks,
        sum(coalesce(w.cartadddata_asincartaddcount, 0)) AS brand_cart_adds,
        sum(coalesce(w.purchasedata_asinpurchasecount, 0)) AS brand_purchases,

        -- Weighted KPIs — shares (brand vs market)
        CAST(sum(coalesce(w.impressiondata_asinimpressioncount, 0)) AS double)
          / nullif(sum(coalesce(w.impressiondata_totalqueryimpressioncount, 0)), 0) AS impression_share,
        CAST(sum(coalesce(w.clickdata_asinclickcount, 0)) AS double)
          / nullif(sum(coalesce(w.clickdata_totalclickcount, 0)), 0) AS click_share,
        CAST(sum(coalesce(w.cartadddata_asincartaddcount, 0)) AS double)
          / nullif(sum(coalesce(w.cartadddata_totalcartaddcount, 0)), 0) AS cart_add_share,
        CAST(sum(coalesce(w.purchasedata_asinpurchasecount, 0)) AS double)
          / nullif(sum(coalesce(w.purchasedata_totalpurchasecount, 0)), 0) AS purchase_share,

        -- Weighted KPIs — funnel rates (within your brand)
        CAST(sum(coalesce(w.clickdata_asinclickcount, 0)) AS double)
          / nullif(sum(coalesce(w.impressiondata_asinimpressioncount, 0)), 0) AS click_rate,
        CAST(sum(coalesce(w.cartadddata_asincartaddcount, 0)) AS double)
          / nullif(sum(coalesce(w.clickdata_asinclickcount, 0)), 0) AS cart_add_rate,
        CAST(sum(coalesce(w.purchasedata_asinpurchasecount, 0)) AS double)
          / nullif(sum(coalesce(w.clickdata_asinclickcount, 0)), 0) AS purchase_rate,

        -- Weighted CTR advantage (weighted by market impressions)
        sum(coalesce(w.kpi_ctr_advantage, 0) * coalesce(w.impressiondata_totalqueryimpressioncount, 0))
          / nullif(sum(coalesce(w.impressiondata_totalqueryimpressioncount, 0)), 0) AS ctr_advantage,

        -- Weighted search query score (weighted by search volume)
        CAST(sum(coalesce(w.searchquerydata_searchqueryscore, 0) * coalesce(w.searchquerydata_searchqueryvolume, 0)) AS double)
          / nullif(sum(coalesce(w.searchquerydata_searchqueryvolume, 0)), 0) AS search_query_score,

        -- Weighted average prices (weighted by per-row count)
        sum(coalesce(w.purchasedata_asinmedianpurchaseprice_amount, 0) * coalesce(w.purchasedata_asinpurchasecount, 0))
          / nullif(sum(coalesce(w.purchasedata_asinpurchasecount, 0)), 0) AS weighted_avg_purchase_price,
        sum(coalesce(w.clickdata_asinmedianclickprice_amount, 0) * coalesce(w.clickdata_asinclickcount, 0))
          / nullif(sum(coalesce(w.clickdata_asinclickcount, 0)), 0) AS weighted_avg_click_price
    FROM filtered AS w
    GROUP BY {{group_by_clause}}
)

SELECT *
FROM aggregated
-- Ties are broken on the group keys so a LIMIT returns the same groups on every run.
ORDER BY total_search_volume DESC NULLS LAST, {{group_by_order_clause}}
LIMIT {{limit_top_n}};
