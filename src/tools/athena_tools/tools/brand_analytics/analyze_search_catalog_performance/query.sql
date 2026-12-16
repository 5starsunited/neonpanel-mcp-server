-- Tool query for search_catalog_performance (Athena, lakehouse)
--
-- Reads lh_marts.ba_search_catalog_performance, lh_marts.ba_marketplaces and
-- lh_aurora.app_companies. The RYG thresholds are MCP state in the Brand Analytics
-- Iceberg state tables; register.ts pivots them into one row (the thresholds CTE).
--
-- Source: lh_marts.ba_search_catalog_performance — the weekly Search Catalog
-- Performance report, already joined to the ASIN attributes for parent_asin,
-- brand, product_family and title.
--
-- Two groups of fields are recovered from raw_payload because the table types
-- only the eight headline metrics. The producer serializes every exploded
-- report column into raw_payload, so these keys are the report's own flattened
-- names (verified against the live payload):
--   * the same/one/two-day delivery breakdown, which drives the opportunity signal
--   * the report's own date/startdate/enddate range
--
-- purchasedata_conversionrate is NOT published by Amazon in this report — it is
-- absent from raw_payload, so the typed conversion_rate column is empty.
-- kpi_purchase_rate is therefore derived as purchases / clicks, for child and
-- parent rows alike. kpi_click_rate is derived as clicks / impressions for the
-- same reason.
--
-- Every ratio casts its numerator to double: the counts are bigint, and Athena
-- would otherwise do integer division.
--
-- NOTE: revenue_abcd_class / pareto_abc_class / revenue_share come from the
-- inventory-planning snapshot (see asin_revenue_class), so they are stable
-- between runs but remain as-of ASIN attributes, not the class in effect during
-- a past week. `classification_as_of` carries the snapshot load date.

WITH {{asin_class_cte_sql}},

-- ─── RYG threshold values (one row) ────────────────────────────────────────
-- Pivoted from the ba_ryg_thresholds state (company overrides win over system
-- defaults, see rygThresholdPivotSql in _state.ts). A missing threshold is NULL, so
-- its comparison is NULL and the signal falls through to its ELSE branch.
thresholds AS (
    SELECT * FROM {{thresholds_relation_sql}}
),

-- ─── Child rows: one report row per ASIN week ───────────────────────────────
base_child AS (
    SELECT
        coalesce(companies.name, 'unknown') AS company,
        lower(coalesce(marketplace.marketplace_name, 'unknown')) AS marketplace,
        lower(coalesce(marketplace.country_code, 'unknown')) AS marketplace_country_code,
        IF(lower(trim(coalesce(scp.parent_asin, ''))) IN ('', 'undefined', 'null', 'none'), scp.asin, scp.parent_asin) AS parent_asin,
        coalesce(cls.revenue_abcd_class, 'D') AS revenue_abcd_class,
        coalesce(cls.pareto_abc_class, 'C') AS pareto_abc_class,
        coalesce(nullif(scp.brand, ''), 'unknown') AS brand,
        coalesce(nullif(scp.product_family, ''), 'unknown') AS product_family,
        cls.revenue_share AS revenue_share,
        nullif(scp.title, '') AS title,
        scp.asin AS asin,
        scp.week_start AS week_start,
        -- The report's own range, ISO-8601 strings in raw_payload ('2026-04-19',
        -- '2026-04-19T00:00:00.000Z'); unparseable values become NULL.
        CAST(try(from_iso8601_timestamp(json_extract_scalar(scp.raw_payload, '$.date'))) AS date) AS report_date,
        CAST(try(from_iso8601_timestamp(json_extract_scalar(scp.raw_payload, '$.startdate'))) AS timestamp(3)) AS startdate,
        CAST(try(from_iso8601_timestamp(json_extract_scalar(scp.raw_payload, '$.enddate'))) AS timestamp(3)) AS enddate,
        CAST(scp.impression_count AS double) AS impressiondata_impressioncount,
        CAST(scp.click_count AS double) AS clickdata_clickcount,
        CAST(scp.cart_add_count AS double) AS cartadddata_cartaddcount,
        CAST(scp.purchase_count AS double) AS purchasedata_purchasecount,
        CAST(scp.click_rate AS double) AS clickdata_clickrate,
        IF(coalesce(scp.click_count, 0) = 0, NULL, CAST(scp.purchase_count AS double) / scp.click_count) AS purchasedata_conversionrate,
        CAST(scp.search_traffic_sales AS double) AS purchasedata_searchtrafficsales_amount,
        nullif(scp.currency_code, '') AS purchasedata_searchtrafficsales_currencycode,
        -- Delivery-speed breakdown from raw_payload; NULL when the key is absent.
        try_cast(json_extract_scalar(scp.raw_payload, '$.cartadddata_onedayshippingcartaddcount') AS double) AS cartadddata_onedayshippingcartaddcount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.cartadddata_samedayshippingcartaddcount') AS double) AS cartadddata_samedayshippingcartaddcount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.cartadddata_twodayshippingcartaddcount') AS double) AS cartadddata_twodayshippingcartaddcount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.clickdata_onedayshippingclickcount') AS double) AS clickdata_onedayshippingclickcount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.clickdata_samedayshippingclickcount') AS double) AS clickdata_samedayshippingclickcount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.clickdata_twodayshippingclickcount') AS double) AS clickdata_twodayshippingclickcount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.purchasedata_onedayshippingpurchasecount') AS double) AS purchasedata_onedayshippingpurchasecount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.purchasedata_samedayshippingpurchasecount') AS double) AS purchasedata_samedayshippingpurchasecount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.purchasedata_twodayshippingpurchasecount') AS double) AS purchasedata_twodayshippingpurchasecount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.impressiondata_onedayshippingimpressioncount') AS double) AS impressiondata_onedayshippingimpressioncount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.impressiondata_samedayshippingimpressioncount') AS double) AS impressiondata_samedayshippingimpressioncount,
        try_cast(json_extract_scalar(scp.raw_payload, '$.impressiondata_twodayshippingimpressioncount') AS double) AS impressiondata_twodayshippingimpressioncount,
        scp.company_id AS company_id,
        scp.amazon_seller_id AS amazon_seller_id,
        -- KPI base calculations (see header: both rates are derived, not reported)
        IF(coalesce(scp.impression_count, 0) = 0, NULL, CAST(scp.click_count AS double) / scp.impression_count) AS kpi_click_rate,
        IF(coalesce(scp.impression_count, 0) = 0, NULL, CAST(scp.cart_add_count AS double) / scp.impression_count) AS kpi_cart_add_rate,
        IF(coalesce(scp.click_count, 0) = 0, NULL, CAST(scp.purchase_count AS double) / scp.click_count) AS kpi_purchase_rate,
        IF(coalesce(scp.click_count, 0) = 0, NULL, CAST(scp.search_traffic_sales AS double) / scp.click_count) AS kpi_sales_per_click,
        IF(coalesce(scp.impression_count, 0) = 0, NULL, CAST(scp.search_traffic_sales AS double) / scp.impression_count) AS kpi_sales_per_impression,
        'child' AS row_type
    FROM lh_marts.ba_search_catalog_performance AS scp
    {{asin_class_join_sql}}
    LEFT JOIN lh_marts.ba_marketplaces AS marketplace
        ON scp.marketplace_id = marketplace.marketplace_id
    LEFT JOIN lh_aurora.app_companies AS companies
        ON companies.id = scp.company_id
    WHERE
        contains({{company_ids_array}}, scp.company_id)
        AND (
            cardinality({{marketplaces_array}}) = 0
            OR any_match(
                {{marketplaces_array}},
                input -> lower(input) IN (
                    lower(coalesce(marketplace.country_code, '')),
                    lower(coalesce(marketplace.marketplace_name, ''))
                )
            )
        )
        AND (cardinality({{asins_array}}) = 0 OR any_match({{asins_array}}, a -> lower(a) = lower(scp.asin)))
        AND (
            cardinality({{parent_asins_array}}) = 0
            OR any_match({{parent_asins_array}}, a -> lower(a) = lower(IF(lower(trim(coalesce(scp.parent_asin, ''))) IN ('', 'undefined', 'null', 'none'), scp.asin, scp.parent_asin)))
        )
        AND (
            cardinality({{product_families_array}}) = 0
            OR any_match({{product_families_array}}, pf -> lower(pf) = lower(coalesce(scp.product_family, '')))
        )
),

-- ─── Date window ────────────────────────────────────────────────────────────
-- 12 extra weeks are read before start_date so the rolling baselines below have
-- history; the final SELECT trims back to the requested range.
--
-- Derived from base_child BEFORE the revenue/pareto class filters are applied
-- (those live in `windowed`). If the window were derived from the classified
-- subset, a week in which none of the caller's classes happen to have traffic
-- would push max(week_start) backwards and the tool would silently answer
-- "latest week" with a months-old week.
date_bounds AS (
    SELECT
        coalesce({{start_date_sql}}, date_add('week', -1 * ({{periods_back}} - 1), max(week_start))) AS start_date,
        coalesce({{end_date_sql}}, max(week_start)) AS end_date,
        date_add('week', -12, coalesce({{start_date_sql}}, date_add('week', -1 * ({{periods_back}} - 1), max(week_start)))) AS lookback_start
    FROM base_child
),

windowed AS (
    SELECT *
    FROM base_child
    WHERE week_start >= (SELECT lookback_start FROM date_bounds)
      AND week_start <= (SELECT end_date FROM date_bounds)
      -- An empty revenue_abcd_class filter means NO filter, matching every
      -- other Brand Analytics tool. It used to default to A+B (an Athena
      -- params artifact), which silently deleted most rows: classification
      -- coverage is partial, and an unclassified ASIN falls back to 'D'.
      AND (
          cardinality({{revenue_abcd_class_array}}) = 0
          OR any_match({{revenue_abcd_class_array}}, c -> upper(c) = upper(revenue_abcd_class))
      )
      AND (
          cardinality({{pareto_abc_class_array}}) = 0
          OR any_match({{pareto_abc_class_array}}, pc -> upper(pc) = upper(pareto_abc_class))
      )
),

-- ─── Parent rows: roll child ASINs up to parent_asin ────────────────────────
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
        max(product_family) AS product_family,
        sum(revenue_share) AS revenue_share,
        max(report_date) AS report_date,
        max(startdate) AS startdate,
        max(enddate) AS enddate,
        sum(impressiondata_impressioncount) AS impressiondata_impressioncount,
        sum(clickdata_clickcount) AS clickdata_clickcount,
        sum(cartadddata_cartaddcount) AS cartadddata_cartaddcount,
        sum(purchasedata_purchasecount) AS purchasedata_purchasecount,
        sum(purchasedata_searchtrafficsales_amount) AS purchasedata_searchtrafficsales_amount,
        max(purchasedata_searchtrafficsales_currencycode) AS purchasedata_searchtrafficsales_currencycode,
        sum(cartadddata_onedayshippingcartaddcount) AS cartadddata_onedayshippingcartaddcount,
        sum(cartadddata_samedayshippingcartaddcount) AS cartadddata_samedayshippingcartaddcount,
        sum(cartadddata_twodayshippingcartaddcount) AS cartadddata_twodayshippingcartaddcount,
        sum(clickdata_onedayshippingclickcount) AS clickdata_onedayshippingclickcount,
        sum(clickdata_samedayshippingclickcount) AS clickdata_samedayshippingclickcount,
        sum(clickdata_twodayshippingclickcount) AS clickdata_twodayshippingclickcount,
        sum(purchasedata_onedayshippingpurchasecount) AS purchasedata_onedayshippingpurchasecount,
        sum(purchasedata_samedayshippingpurchasecount) AS purchasedata_samedayshippingpurchasecount,
        sum(purchasedata_twodayshippingpurchasecount) AS purchasedata_twodayshippingpurchasecount,
        sum(impressiondata_onedayshippingimpressioncount) AS impressiondata_onedayshippingimpressioncount,
        sum(impressiondata_samedayshippingimpressioncount) AS impressiondata_samedayshippingimpressioncount,
        sum(impressiondata_twodayshippingimpressioncount) AS impressiondata_twodayshippingimpressioncount,
        max(company_id) AS company_id,
        max(amazon_seller_id) AS amazon_seller_id
    FROM windowed
    GROUP BY
        company,
        marketplace,
        marketplace_country_code,
        parent_asin,
        week_start
),

-- Column list and order must match `windowed` exactly for the UNION ALL below.
parent_agg AS (
    SELECT
        company AS company,
        marketplace AS marketplace,
        marketplace_country_code AS marketplace_country_code,
        parent_asin AS parent_asin,
        revenue_abcd_class AS revenue_abcd_class,
        pareto_abc_class AS pareto_abc_class,
        brand AS brand,
        product_family AS product_family,
        revenue_share AS revenue_share,
        CAST(NULL AS varchar) AS title,
        parent_asin AS asin,
        week_start AS week_start,
        report_date AS report_date,
        startdate AS startdate,
        enddate AS enddate,
        impressiondata_impressioncount AS impressiondata_impressioncount,
        clickdata_clickcount AS clickdata_clickcount,
        cartadddata_cartaddcount AS cartadddata_cartaddcount,
        purchasedata_purchasecount AS purchasedata_purchasecount,
        IF(coalesce(impressiondata_impressioncount, 0) = 0, NULL, CAST(clickdata_clickcount AS double) / impressiondata_impressioncount) AS clickdata_clickrate,
        IF(coalesce(clickdata_clickcount, 0) = 0, NULL, CAST(purchasedata_purchasecount AS double) / clickdata_clickcount) AS purchasedata_conversionrate,
        purchasedata_searchtrafficsales_amount AS purchasedata_searchtrafficsales_amount,
        purchasedata_searchtrafficsales_currencycode AS purchasedata_searchtrafficsales_currencycode,
        cartadddata_onedayshippingcartaddcount AS cartadddata_onedayshippingcartaddcount,
        cartadddata_samedayshippingcartaddcount AS cartadddata_samedayshippingcartaddcount,
        cartadddata_twodayshippingcartaddcount AS cartadddata_twodayshippingcartaddcount,
        clickdata_onedayshippingclickcount AS clickdata_onedayshippingclickcount,
        clickdata_samedayshippingclickcount AS clickdata_samedayshippingclickcount,
        clickdata_twodayshippingclickcount AS clickdata_twodayshippingclickcount,
        purchasedata_onedayshippingpurchasecount AS purchasedata_onedayshippingpurchasecount,
        purchasedata_samedayshippingpurchasecount AS purchasedata_samedayshippingpurchasecount,
        purchasedata_twodayshippingpurchasecount AS purchasedata_twodayshippingpurchasecount,
        impressiondata_onedayshippingimpressioncount AS impressiondata_onedayshippingimpressioncount,
        impressiondata_samedayshippingimpressioncount AS impressiondata_samedayshippingimpressioncount,
        impressiondata_twodayshippingimpressioncount AS impressiondata_twodayshippingimpressioncount,
        company_id AS company_id,
        amazon_seller_id AS amazon_seller_id,
        IF(coalesce(impressiondata_impressioncount, 0) = 0, NULL, CAST(clickdata_clickcount AS double) / impressiondata_impressioncount) AS kpi_click_rate,
        IF(coalesce(impressiondata_impressioncount, 0) = 0, NULL, CAST(cartadddata_cartaddcount AS double) / impressiondata_impressioncount) AS kpi_cart_add_rate,
        IF(coalesce(clickdata_clickcount, 0) = 0, NULL, CAST(purchasedata_purchasecount AS double) / clickdata_clickcount) AS kpi_purchase_rate,
        IF(coalesce(clickdata_clickcount, 0) = 0, NULL, CAST(purchasedata_searchtrafficsales_amount AS double) / clickdata_clickcount) AS kpi_sales_per_click,
        IF(coalesce(impressiondata_impressioncount, 0) = 0, NULL, CAST(purchasedata_searchtrafficsales_amount AS double) / impressiondata_impressioncount) AS kpi_sales_per_impression,
        'parent' AS row_type
    FROM parent_sums
),

final_base AS (
    SELECT * FROM windowed
    UNION ALL
    SELECT * FROM parent_agg
),

-- ─── Week-over-week and rolling-baseline deltas ─────────────────────────────
-- lag() is NULL when there is no prior week, and avg() over an empty frame is
-- NULL, so a missing baseline stays NULL rather than a fabricated zero delta.
with_deltas AS (
    SELECT
        fb.*,
        fb.kpi_click_rate - lag(fb.kpi_click_rate, 1) OVER (
            PARTITION BY fb.company_id, fb.marketplace_country_code, fb.row_type, fb.parent_asin, fb.asin
            ORDER BY fb.week_start
        ) AS kpi_click_rate_wow,
        fb.kpi_click_rate - avg(fb.kpi_click_rate) OVER (
            PARTITION BY fb.company_id, fb.marketplace_country_code, fb.row_type, fb.parent_asin, fb.asin
            ORDER BY fb.week_start
            ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING
        ) AS kpi_click_rate_wolast4,
        fb.kpi_click_rate - avg(fb.kpi_click_rate) OVER (
            PARTITION BY fb.company_id, fb.marketplace_country_code, fb.row_type, fb.parent_asin, fb.asin
            ORDER BY fb.week_start
            ROWS BETWEEN 12 PRECEDING AND 1 PRECEDING
        ) AS kpi_click_rate_wolast12,
        fb.kpi_cart_add_rate - lag(fb.kpi_cart_add_rate, 1) OVER (
            PARTITION BY fb.company_id, fb.marketplace_country_code, fb.row_type, fb.parent_asin, fb.asin
            ORDER BY fb.week_start
        ) AS kpi_cart_add_rate_wow,
        fb.kpi_cart_add_rate - avg(fb.kpi_cart_add_rate) OVER (
            PARTITION BY fb.company_id, fb.marketplace_country_code, fb.row_type, fb.parent_asin, fb.asin
            ORDER BY fb.week_start
            ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING
        ) AS kpi_cart_add_rate_wolast4,
        fb.kpi_cart_add_rate - avg(fb.kpi_cart_add_rate) OVER (
            PARTITION BY fb.company_id, fb.marketplace_country_code, fb.row_type, fb.parent_asin, fb.asin
            ORDER BY fb.week_start
            ROWS BETWEEN 12 PRECEDING AND 1 PRECEDING
        ) AS kpi_cart_add_rate_wolast12,
        fb.kpi_purchase_rate - lag(fb.kpi_purchase_rate, 1) OVER (
            PARTITION BY fb.company_id, fb.marketplace_country_code, fb.row_type, fb.parent_asin, fb.asin
            ORDER BY fb.week_start
        ) AS kpi_purchase_rate_wow,
        fb.kpi_purchase_rate - avg(fb.kpi_purchase_rate) OVER (
            PARTITION BY fb.company_id, fb.marketplace_country_code, fb.row_type, fb.parent_asin, fb.asin
            ORDER BY fb.week_start
            ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING
        ) AS kpi_purchase_rate_wolast4,
        fb.kpi_purchase_rate - avg(fb.kpi_purchase_rate) OVER (
            PARTITION BY fb.company_id, fb.marketplace_country_code, fb.row_type, fb.parent_asin, fb.asin
            ORDER BY fb.week_start
            ROWS BETWEEN 12 PRECEDING AND 1 PRECEDING
        ) AS kpi_purchase_rate_wolast12
    FROM final_base AS fb
),

-- ─── Delivery-speed conversion rates ────────────────────────────────────────
-- The `= 0` guard on the two-day purchase count keeps a zero denominator from
-- scoring as a false 'green' shipping_alpha opportunity.
cvr_base AS (
    SELECT
        w.*,
        IF(coalesce(w.clickdata_samedayshippingclickcount, 0) = 0, NULL,
           w.purchasedata_samedayshippingpurchasecount / w.clickdata_samedayshippingclickcount) AS cvr_same_day,
        IF(coalesce(w.clickdata_onedayshippingclickcount, 0) = 0, NULL,
           w.purchasedata_onedayshippingpurchasecount / w.clickdata_onedayshippingclickcount) AS cvr_one_day,
        IF(coalesce(w.clickdata_twodayshippingclickcount, 0) = 0, NULL,
           w.purchasedata_twodayshippingpurchasecount / w.clickdata_twodayshippingclickcount) AS cvr_two_day,
        IF(
            coalesce(w.clickdata_samedayshippingclickcount, 0) = 0
            OR coalesce(w.clickdata_twodayshippingclickcount, 0) = 0
            OR w.purchasedata_twodayshippingpurchasecount IS NULL
            OR w.purchasedata_samedayshippingpurchasecount IS NULL
            OR w.purchasedata_twodayshippingpurchasecount = 0,
            NULL,
            (w.purchasedata_samedayshippingpurchasecount / w.clickdata_samedayshippingclickcount)
            / (w.purchasedata_twodayshippingpurchasecount / w.clickdata_twodayshippingclickcount)
        ) AS cvr_same_vs_two_ratio,
        IF(
            coalesce(w.clickdata_onedayshippingclickcount, 0) = 0
            OR coalesce(w.clickdata_twodayshippingclickcount, 0) = 0
            OR w.purchasedata_twodayshippingpurchasecount IS NULL
            OR w.purchasedata_onedayshippingpurchasecount IS NULL
            OR w.purchasedata_twodayshippingpurchasecount = 0,
            NULL,
            (w.purchasedata_onedayshippingpurchasecount / w.clickdata_onedayshippingclickcount)
            / (w.purchasedata_twodayshippingpurchasecount / w.clickdata_twodayshippingclickcount)
        ) AS cvr_one_vs_two_ratio
    FROM with_deltas AS w
),

-- ─── Strength / weakness / opportunity / ceiling signals ────────────────────
signal_base AS (
    SELECT
        w.*,
        -- Strength signal (green/yellow/red)
        CASE
            WHEN w.kpi_click_rate IS NULL OR w.kpi_purchase_rate IS NULL THEN NULL
            WHEN w.kpi_click_rate >= t.str_click_rate_g AND w.kpi_purchase_rate >= t.str_purchase_rate_g THEN 'green'
            WHEN w.kpi_click_rate >= t.str_click_rate_y OR w.kpi_purchase_rate >= t.str_purchase_rate_y THEN 'yellow'
            ELSE 'red'
        END AS strength_color,
        CASE
            WHEN w.kpi_click_rate IS NULL OR w.kpi_purchase_rate IS NULL THEN 'insufficient_data'
            WHEN w.kpi_click_rate >= t.str_click_rate_g AND w.kpi_purchase_rate >= t.str_purchase_rate_g THEN 'high_ctr'
            WHEN w.kpi_click_rate >= t.str_click_rate_y OR w.kpi_purchase_rate >= t.str_purchase_rate_y THEN 'decent_ctr'
            ELSE 'weak_click_or_conversion'
        END AS strength_code,
        CASE
            WHEN w.kpi_click_rate IS NULL OR w.kpi_purchase_rate IS NULL THEN 'Not enough data to evaluate strength.'
            WHEN w.kpi_click_rate >= t.str_click_rate_g AND w.kpi_purchase_rate >= t.str_purchase_rate_g THEN 'ASIN CTR and conversion are excellent for search results.'
            WHEN w.kpi_click_rate >= t.str_click_rate_y OR w.kpi_purchase_rate >= t.str_purchase_rate_y THEN 'Moderate CTR or conversion; above average but not leading.'
            ELSE 'Underperforming click or conversion rate.'
        END AS strength_description,

        -- Weakness signal (no scp weakness rows are evaluated → always green)
        'green' AS weakness_color,
        'no_major_weakness' AS weakness_code,
        'No critical weakness detected.' AS weakness_description,

        -- Opportunity signal (fast-delivery CVR uplift)
        CASE
            WHEN coalesce(w.cvr_same_vs_two_ratio, 0) >= t.opp_cvr_ratio_g
              OR coalesce(w.cvr_one_vs_two_ratio, 0) >= t.opp_cvr_ratio_g THEN 'green'
            ELSE 'red'
        END AS opportunity_color,
        CASE
            WHEN coalesce(w.cvr_same_vs_two_ratio, 0) >= t.opp_cvr_ratio_g
              OR coalesce(w.cvr_one_vs_two_ratio, 0) >= t.opp_cvr_ratio_g THEN 'shipping_alpha'
            ELSE 'no_clear_opportunity'
        END AS opportunity_code,
        CASE
            WHEN coalesce(w.cvr_same_vs_two_ratio, 0) >= t.opp_cvr_ratio_g
              OR coalesce(w.cvr_one_vs_two_ratio, 0) >= t.opp_cvr_ratio_g THEN '1-Day delivery provides >30% CVR lift. Scale FBA inventory.'
            ELSE 'No clear opportunity detected.'
        END AS opportunity_description,

        -- Threshold / ceiling signal (always green for now)
        'green' AS threshold_color,
        'no_ceiling' AS threshold_code,
        'No ceiling detected.' AS threshold_description
    FROM cvr_base AS w
    CROSS JOIN thresholds AS t
),

final AS (
    SELECT
        sb.*,
        -- Trend signals (thresholds from analytics.ba_ryg_thresholds)
        CASE
            WHEN sb.kpi_click_rate_wow > t.trend_delta_g
             AND sb.kpi_click_rate_wolast4 > t.trend_delta_g
             AND sb.kpi_click_rate_wolast12 > t.trend_delta_g THEN 'green'
            WHEN sb.kpi_click_rate_wow < t.trend_delta_r
             AND sb.kpi_click_rate_wolast4 < t.trend_delta_r
             AND sb.kpi_click_rate_wolast12 < t.trend_delta_r THEN 'red'
            ELSE 'yellow'
        END AS kpi_click_rate_trend_signal,
        CASE
            WHEN sb.kpi_cart_add_rate_wow > t.trend_delta_g
             AND sb.kpi_cart_add_rate_wolast4 > t.trend_delta_g
             AND sb.kpi_cart_add_rate_wolast12 > t.trend_delta_g THEN 'green'
            WHEN sb.kpi_cart_add_rate_wow < t.trend_delta_r
             AND sb.kpi_cart_add_rate_wolast4 < t.trend_delta_r
             AND sb.kpi_cart_add_rate_wolast12 < t.trend_delta_r THEN 'red'
            ELSE 'yellow'
        END AS kpi_cart_add_rate_trend_signal,
        CASE
            WHEN sb.kpi_purchase_rate_wow > t.trend_delta_g
             AND sb.kpi_purchase_rate_wolast4 > t.trend_delta_g
             AND sb.kpi_purchase_rate_wolast12 > t.trend_delta_g THEN 'green'
            WHEN sb.kpi_purchase_rate_wow < t.trend_delta_r
             AND sb.kpi_purchase_rate_wolast4 < t.trend_delta_r
             AND sb.kpi_purchase_rate_wolast12 < t.trend_delta_r THEN 'red'
            ELSE 'yellow'
        END AS kpi_purchase_rate_trend_signal,
        -- {"color", "code", "description"} objects as JSON text, keys in this order.
        -- Built by hand because casting a MAP to JSON would sort the keys; the
        -- values are the fixed strings above, so json_format only adds quotes.
        '{"color":' || json_format(CAST(coalesce(sb.strength_color, '') AS JSON))
            || ',"code":' || json_format(CAST(sb.strength_code AS JSON))
            || ',"description":' || json_format(CAST(sb.strength_description AS JSON)) || '}' AS strength_signal,
        '{"color":' || json_format(CAST(sb.weakness_color AS JSON))
            || ',"code":' || json_format(CAST(sb.weakness_code AS JSON))
            || ',"description":' || json_format(CAST(sb.weakness_description AS JSON)) || '}' AS weakness_signal,
        '{"color":' || json_format(CAST(sb.opportunity_color AS JSON))
            || ',"code":' || json_format(CAST(sb.opportunity_code AS JSON))
            || ',"description":' || json_format(CAST(sb.opportunity_description AS JSON)) || '}' AS opportunity_signal,
        '{"color":' || json_format(CAST(sb.threshold_color AS JSON))
            || ',"code":' || json_format(CAST(sb.threshold_code AS JSON))
            || ',"description":' || json_format(CAST(sb.threshold_description AS JSON)) || '}' AS threshold_signal
    FROM signal_base AS sb
    CROSS JOIN thresholds AS t
)

SELECT
    f.*,
    (SELECT max(classification_as_of) FROM asin_revenue_class) AS classification_as_of
FROM final AS f
WHERE
    f.week_start >= (SELECT start_date FROM date_bounds)
    AND f.week_start <= (SELECT end_date FROM date_bounds)
    AND (cardinality({{row_types_array}}) = 0 OR any_match({{row_types_array}}, rt -> lower(rt) = lower(f.row_type)))
    AND (cardinality({{strength_colors_array}}) = 0 OR any_match({{strength_colors_array}}, c -> lower(c) = lower(coalesce(f.strength_color, ''))))
    AND (cardinality({{weakness_colors_array}}) = 0 OR any_match({{weakness_colors_array}}, c -> lower(c) = lower(f.weakness_color)))
    AND (cardinality({{opportunity_colors_array}}) = 0 OR any_match({{opportunity_colors_array}}, c -> lower(c) = lower(f.opportunity_color)))
    AND (cardinality({{threshold_colors_array}}) = 0 OR any_match({{threshold_colors_array}}, c -> lower(c) = lower(f.threshold_color)))
    AND (cardinality({{click_trend_colors_array}}) = 0 OR any_match({{click_trend_colors_array}}, c -> lower(c) = lower(f.kpi_click_rate_trend_signal)))
    AND (cardinality({{cart_add_trend_colors_array}}) = 0 OR any_match({{cart_add_trend_colors_array}}, c -> lower(c) = lower(f.kpi_cart_add_rate_trend_signal)))
    AND (cardinality({{purchase_trend_colors_array}}) = 0 OR any_match({{purchase_trend_colors_array}}, c -> lower(c) = lower(f.kpi_purchase_rate_trend_signal)))
ORDER BY f.week_start DESC
LIMIT {{limit_top_n}}
