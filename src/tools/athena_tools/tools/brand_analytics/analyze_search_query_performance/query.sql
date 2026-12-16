-- Tool query for brand_analytics_analyze_search_query_performance (Athena, lakehouse)
-- Reads lh_marts.ba_search_query_performance, lh_marts.ba_marketplaces, lh_marts.ba_brand_aliases,
-- lh_marts.asin_revenue_class_daily and lh_aurora.app_companies; RYG thresholds and intents are MCP
-- state read from the Brand Analytics Iceberg state tables (thresholds / term_intents, see _state.ts).
--
-- Source: lh_marts.ba_search_query_performance — the weekly Search Query
-- Performance report already enriched with parent_asin, brand, product_family
-- and title, so no asin_attributes / listings enrichment joins are needed.
--
-- The original Athena tool read a PRE-MATERIALIZED snapshot table that already
-- held both child and parent rows plus the kpi_* columns. This query rebuilds
-- both from the report rows. The kpi_* definitions:
--   kpi_impression_share = asin_impression_share (as reported by Amazon)
--   kpi_click_share      = asin_click_share      (as reported by Amazon)
--   kpi_cart_add_rate    = total_cart_add_rate   (MARKET rate, not ASIN-level)
--   kpi_purchase_rate    = total_purchase_rate   (MARKET rate, not ASIN-level)
--   kpi_ctr_advantage    = click_share / impression_share  (a RATIO, not a delta)
-- Amazon reports every *_share / *_rate column as a PERCENTAGE (2.63 = 2.63%).
-- They are divided by 100 on read so child rows use the same fractional unit
-- as the parent rows (computed from counts) and as the RYG thresholds
-- (e.g. 0.05 = 5% impression share).
--
-- parent_asin: the ingest stores the literal string 'undefined' for children
-- with no known parent. It is treated like an empty value (the child falls back
-- to its own ASIN); otherwise every orphan child was rolled into one bogus
-- 'undefined' parent row.
--
-- Fields absent from the typed report columns are recovered from raw_payload,
-- whose keys are the report's own flattened names: the delivery-speed breakdown
-- that drives the opportunity signal, the median price columns, the report date
-- range, and rspec_marketplaceids. Counts are stored there as JSON floats (6.0),
-- so they are read as double and cast to bigint.
--
-- BEHAVIOUR NOTE 1 — parent grain. Parent rows are grouped by
-- (company, marketplace, marketplace_country_code, parent_asin, week_start) and
-- NOT by search query, exactly as the snapshot ETL did. A parent row therefore
-- aggregates across EVERY search query for that parent ASIN, and its
-- searchquerydata_searchquery is an arbitrary max() pick. Preserved deliberately
-- so the output contract is unchanged; see README for the case to revisit it.
--
-- BEHAVIOUR NOTE 2 — filter ordering. The snapshot ETL aggregated parents over
-- all child rows and only then applied query filters. Here the parents are built
-- at query time from rows that are already filtered, so the child-level filters
-- (asins, search_terms, intent_ids) also narrow what a parent row sums.
-- Parent-level filters (marketplaces, parent_asins, product_family, the revenue
-- and pareto classes) are unaffected because every child of a parent shares them.
--
-- NOTE: revenue_abcd_class / pareto_abc_class / revenue_share come from
-- asin_revenue_class (lh_marts.asin_revenue_class_daily), NOT from the class
-- denormalised onto ba_search_query_performance. They are as-of ASIN attributes
-- rather than the class in effect during a past week, but they are stable
-- between runs. `classification_as_of` on every row carries the classification date.
--
-- Division: every ratio of two counts casts the numerator to double, so it is a
-- real division rather than Athena's integer division.

WITH {{asin_class_cte_sql}},

{{term_intents_cte_sql}},

-- ─── RYG threshold values (one row) ─────────────────────────────────────────
-- Pivoted from the MCP state in Athena (company override first, system
-- default otherwise). A missing threshold stays NULL, so the comparison is NULL
-- and the signal falls through to its ELSE branch.
thresholds AS (
    SELECT * FROM {{thresholds_values_sql}}
),

-- Lowercased brand aliases of the RYG company, for the branded-term test.
brand_aliases AS (
    SELECT max_by(ba.brand_aliases, cardinality(ba.brand_aliases)) AS brand_aliases
    FROM lh_marts.ba_brand_aliases AS ba
    WHERE ba.company_id = {{ryg_company_id}}
),

-- ─── Child rows: one report row per ASIN × search query × week ──────────────
base_child AS (
    SELECT
        coalesce(companies.name, 'unknown') AS company,
        lower(coalesce(marketplace.marketplace_name, 'unknown')) AS marketplace,
        lower(coalesce(marketplace.country_code, 'unknown')) AS marketplace_country_code,
        IF(lower(trim(coalesce(sqp.parent_asin, ''))) IN ('', 'undefined', 'null', 'none'), sqp.asin, sqp.parent_asin) AS parent_asin,
        coalesce(cls.revenue_abcd_class, 'D') AS revenue_abcd_class,
        coalesce(cls.pareto_abc_class, 'C') AS pareto_abc_class,
        coalesce(nullif(sqp.brand, ''), 'unknown') AS brand,
        cls.revenue_share AS revenue_share,
        nullif(sqp.title, '') AS title,
        try_cast(json_extract_scalar(sqp.raw_payload, '$.date') AS date) AS "date",
        CAST(coalesce(try_cast(json_extract(sqp.raw_payload, '$.rspec_marketplaceids') AS array(varchar)), CAST(ARRAY[] AS array(varchar))) AS json) AS rspec_marketplaceids,
        sqp.asin AS asin,
        sqp.asin_cart_add_count AS cartadddata_asincartaddcount,
        sqp.asin_cart_add_share / 100 AS cartadddata_asincartaddshare,
        try_cast(json_extract_scalar(sqp.raw_payload, '$.cartadddata_asinmediancartaddprice_amount') AS double) AS cartadddata_asinmediancartaddprice_amount,
        json_extract_scalar(sqp.raw_payload, '$.cartadddata_asinmediancartaddprice_currencycode') AS cartadddata_asinmediancartaddprice_currencycode,
        sqp.total_cart_add_count AS cartadddata_totalcartaddcount,
        sqp.total_cart_add_rate / 100 AS cartadddata_totalcartaddrate,
        try_cast(json_extract_scalar(sqp.raw_payload, '$.cartadddata_totalmediancartaddprice_amount') AS double) AS cartadddata_totalmediancartaddprice_amount,
        json_extract_scalar(sqp.raw_payload, '$.cartadddata_totalmediancartaddprice_currencycode') AS cartadddata_totalmediancartaddprice_currencycode,
        CAST(try_cast(json_extract_scalar(sqp.raw_payload, '$.cartadddata_totalonedayshippingcartaddcount') AS double) AS bigint) AS cartadddata_totalonedayshippingcartaddcount,
        CAST(try_cast(json_extract_scalar(sqp.raw_payload, '$.cartadddata_totalsamedayshippingcartaddcount') AS double) AS bigint) AS cartadddata_totalsamedayshippingcartaddcount,
        CAST(try_cast(json_extract_scalar(sqp.raw_payload, '$.cartadddata_totaltwodayshippingcartaddcount') AS double) AS bigint) AS cartadddata_totaltwodayshippingcartaddcount,
        sqp.asin_click_count AS clickdata_asinclickcount,
        sqp.asin_click_share / 100 AS clickdata_asinclickshare,
        try_cast(json_extract_scalar(sqp.raw_payload, '$.clickdata_asinmedianclickprice_amount') AS double) AS clickdata_asinmedianclickprice_amount,
        json_extract_scalar(sqp.raw_payload, '$.clickdata_asinmedianclickprice_currencycode') AS clickdata_asinmedianclickprice_currencycode,
        sqp.total_click_count AS clickdata_totalclickcount,
        sqp.total_click_rate / 100 AS clickdata_totalclickrate,
        try_cast(json_extract_scalar(sqp.raw_payload, '$.clickdata_totalmedianclickprice_amount') AS double) AS clickdata_totalmedianclickprice_amount,
        json_extract_scalar(sqp.raw_payload, '$.clickdata_totalmedianclickprice_currencycode') AS clickdata_totalmedianclickprice_currencycode,
        CAST(try_cast(json_extract_scalar(sqp.raw_payload, '$.clickdata_totalonedayshippingclickcount') AS double) AS bigint) AS clickdata_totalonedayshippingclickcount,
        CAST(try_cast(json_extract_scalar(sqp.raw_payload, '$.clickdata_totalsamedayshippingclickcount') AS double) AS bigint) AS clickdata_totalsamedayshippingclickcount,
        CAST(try_cast(json_extract_scalar(sqp.raw_payload, '$.clickdata_totaltwodayshippingclickcount') AS double) AS bigint) AS clickdata_totaltwodayshippingclickcount,
        -- The report dates are ISO-8601 UTC instants ('2026-12-05T00:00:00.000Z').
        CAST(try(from_iso8601_timestamp(json_extract_scalar(sqp.raw_payload, '$.enddate'))) AT TIME ZONE 'UTC' AS timestamp(3)) AS enddate,
        sqp.asin_impression_count AS impressiondata_asinimpressioncount,
        sqp.asin_impression_share / 100 AS impressiondata_asinimpressionshare,
        sqp.total_query_impression_count AS impressiondata_totalqueryimpressioncount,
        try_cast(json_extract_scalar(sqp.raw_payload, '$.purchasedata_asinmedianpurchaseprice_amount') AS double) AS purchasedata_asinmedianpurchaseprice_amount,
        json_extract_scalar(sqp.raw_payload, '$.purchasedata_asinmedianpurchaseprice_currencycode') AS purchasedata_asinmedianpurchaseprice_currencycode,
        sqp.asin_purchase_count AS purchasedata_asinpurchasecount,
        sqp.asin_purchase_share / 100 AS purchasedata_asinpurchaseshare,
        try_cast(json_extract_scalar(sqp.raw_payload, '$.purchasedata_totalmedianpurchaseprice_amount') AS double) AS purchasedata_totalmedianpurchaseprice_amount,
        json_extract_scalar(sqp.raw_payload, '$.purchasedata_totalmedianpurchaseprice_currencycode') AS purchasedata_totalmedianpurchaseprice_currencycode,
        CAST(try_cast(json_extract_scalar(sqp.raw_payload, '$.purchasedata_totalonedayshippingpurchasecount') AS double) AS bigint) AS purchasedata_totalonedayshippingpurchasecount,
        sqp.total_purchase_count AS purchasedata_totalpurchasecount,
        sqp.total_purchase_rate / 100 AS purchasedata_totalpurchaserate,
        CAST(try_cast(json_extract_scalar(sqp.raw_payload, '$.purchasedata_totalsamedayshippingpurchasecount') AS double) AS bigint) AS purchasedata_totalsamedayshippingpurchasecount,
        CAST(try_cast(json_extract_scalar(sqp.raw_payload, '$.purchasedata_totaltwodayshippingpurchasecount') AS double) AS bigint) AS purchasedata_totaltwodayshippingpurchasecount,
        sqp.search_query AS searchquerydata_searchquery,
        sqp.search_query_score AS searchquerydata_searchqueryscore,
        sqp.search_query_volume AS searchquerydata_searchqueryvolume,
        CAST(try(from_iso8601_timestamp(json_extract_scalar(sqp.raw_payload, '$.startdate'))) AT TIME ZONE 'UTC' AS timestamp(3)) AS startdate,
        CAST(sqp.ingested_at AS timestamp(3)) AS ingest_ts_utc,
        sqp.company_id AS company_id,
        sqp.amazon_seller_id AS amazon_seller_id,
        sqp.week_start AS week_start,
        -- KPI base calculations (see header)
        sqp.asin_impression_share / 100 AS kpi_impression_share,
        sqp.asin_click_share / 100 AS kpi_click_share,
        sqp.total_cart_add_rate / 100 AS kpi_cart_add_rate,
        sqp.total_purchase_rate / 100 AS kpi_purchase_rate,
        IF(coalesce(sqp.asin_impression_share, 0) = 0, NULL, sqp.asin_click_share / sqp.asin_impression_share) AS kpi_ctr_advantage,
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
        -- Bound the scan before the ~30 raw_payload JSON extractions above run:
        -- the requested window + the 12-week baseline lookback + 8 weeks of slack,
        -- anchored on the company's latest week from a week_start-only scan. The
        -- slack keeps date_bounds' "latest week" right when a filtered marketplace
        -- or term lags the company's newest data by a few weeks.
        AND sqp.week_start >= (
            SELECT date_add(
                'week', -20,
                coalesce({{start_date_sql}}, date_add('week', -1 * ({{periods_back}} - 1), max(b.week_start)))
            )
            FROM lh_marts.ba_search_query_performance AS b
            WHERE b.company_id IN ({{company_ids_list}})
        )
        AND ({{end_date_sql}} IS NULL OR sqp.week_start <= {{end_date_sql}})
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

-- ─── Date window ────────────────────────────────────────────────────────────
-- 12 extra weeks are read before start_date so the rolling baselines below have
-- history; the final SELECT trims back to the requested range.
--
-- Derived from base_child BEFORE the revenue/pareto class filters are applied
-- (those live in `windowed`). If the window were derived from the classified
-- subset, a week in which none of the caller's classes happen to have traffic
-- would push max(week_start) backwards and the tool would silently answer
-- "latest week" with a months-old week. The window must reflect what data
-- exists, not how much of it survives a presentation filter.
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
        sum(revenue_share) AS revenue_share,
        max("date") AS "date",
        sum(cartadddata_asincartaddcount) AS cartadddata_asincartaddcount,
        sum(cartadddata_totalcartaddcount) AS cartadddata_totalcartaddcount,
        sum(cartadddata_totalonedayshippingcartaddcount) AS cartadddata_totalonedayshippingcartaddcount,
        sum(cartadddata_totalsamedayshippingcartaddcount) AS cartadddata_totalsamedayshippingcartaddcount,
        sum(cartadddata_totaltwodayshippingcartaddcount) AS cartadddata_totaltwodayshippingcartaddcount,
        sum(clickdata_asinclickcount) AS clickdata_asinclickcount,
        sum(clickdata_totalclickcount) AS clickdata_totalclickcount,
        sum(clickdata_totalonedayshippingclickcount) AS clickdata_totalonedayshippingclickcount,
        sum(clickdata_totalsamedayshippingclickcount) AS clickdata_totalsamedayshippingclickcount,
        sum(clickdata_totaltwodayshippingclickcount) AS clickdata_totaltwodayshippingclickcount,
        max(enddate) AS enddate,
        sum(impressiondata_asinimpressioncount) AS impressiondata_asinimpressioncount,
        sum(impressiondata_totalqueryimpressioncount) AS impressiondata_totalqueryimpressioncount,
        sum(purchasedata_asinpurchasecount) AS purchasedata_asinpurchasecount,
        sum(purchasedata_totalonedayshippingpurchasecount) AS purchasedata_totalonedayshippingpurchasecount,
        sum(purchasedata_totalpurchasecount) AS purchasedata_totalpurchasecount,
        sum(purchasedata_totalsamedayshippingpurchasecount) AS purchasedata_totalsamedayshippingpurchasecount,
        sum(purchasedata_totaltwodayshippingpurchasecount) AS purchasedata_totaltwodayshippingpurchasecount,
        max(searchquerydata_searchquery) AS searchquerydata_searchquery,
        max(searchquerydata_searchqueryscore) AS searchquerydata_searchqueryscore,
        max(searchquerydata_searchqueryvolume) AS searchquerydata_searchqueryvolume,
        max(startdate) AS startdate,
        max(ingest_ts_utc) AS ingest_ts_utc,
        max(company_id) AS company_id,
        max(amazon_seller_id) AS amazon_seller_id,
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
        revenue_share AS revenue_share,
        CAST(NULL AS varchar) AS title,
        "date" AS "date",
        -- A parent row carries an empty marketplace-id list.
        CAST(CAST(ARRAY[] AS array(varchar)) AS json) AS rspec_marketplaceids,
        parent_asin AS asin,
        cartadddata_asincartaddcount AS cartadddata_asincartaddcount,
        IF(coalesce(cartadddata_totalcartaddcount, 0) = 0, NULL,
           CAST(cartadddata_asincartaddcount AS double) / cartadddata_totalcartaddcount) AS cartadddata_asincartaddshare,
        CAST(NULL AS double) AS cartadddata_asinmediancartaddprice_amount,
        CAST(NULL AS varchar) AS cartadddata_asinmediancartaddprice_currencycode,
        cartadddata_totalcartaddcount AS cartadddata_totalcartaddcount,
        IF(coalesce(impressiondata_totalqueryimpressioncount, 0) = 0, NULL,
           CAST(cartadddata_totalcartaddcount AS double) / impressiondata_totalqueryimpressioncount) AS cartadddata_totalcartaddrate,
        CAST(NULL AS double) AS cartadddata_totalmediancartaddprice_amount,
        CAST(NULL AS varchar) AS cartadddata_totalmediancartaddprice_currencycode,
        cartadddata_totalonedayshippingcartaddcount AS cartadddata_totalonedayshippingcartaddcount,
        cartadddata_totalsamedayshippingcartaddcount AS cartadddata_totalsamedayshippingcartaddcount,
        cartadddata_totaltwodayshippingcartaddcount AS cartadddata_totaltwodayshippingcartaddcount,
        clickdata_asinclickcount AS clickdata_asinclickcount,
        IF(coalesce(clickdata_totalclickcount, 0) = 0, NULL,
           CAST(clickdata_asinclickcount AS double) / clickdata_totalclickcount) AS clickdata_asinclickshare,
        CAST(NULL AS double) AS clickdata_asinmedianclickprice_amount,
        CAST(NULL AS varchar) AS clickdata_asinmedianclickprice_currencycode,
        clickdata_totalclickcount AS clickdata_totalclickcount,
        IF(coalesce(impressiondata_totalqueryimpressioncount, 0) = 0, NULL,
           CAST(clickdata_totalclickcount AS double) / impressiondata_totalqueryimpressioncount) AS clickdata_totalclickrate,
        CAST(NULL AS double) AS clickdata_totalmedianclickprice_amount,
        CAST(NULL AS varchar) AS clickdata_totalmedianclickprice_currencycode,
        clickdata_totalonedayshippingclickcount AS clickdata_totalonedayshippingclickcount,
        clickdata_totalsamedayshippingclickcount AS clickdata_totalsamedayshippingclickcount,
        clickdata_totaltwodayshippingclickcount AS clickdata_totaltwodayshippingclickcount,
        enddate AS enddate,
        impressiondata_asinimpressioncount AS impressiondata_asinimpressioncount,
        IF(coalesce(impressiondata_totalqueryimpressioncount, 0) = 0, NULL,
           CAST(impressiondata_asinimpressioncount AS double) / impressiondata_totalqueryimpressioncount) AS impressiondata_asinimpressionshare,
        impressiondata_totalqueryimpressioncount AS impressiondata_totalqueryimpressioncount,
        CAST(NULL AS double) AS purchasedata_asinmedianpurchaseprice_amount,
        CAST(NULL AS varchar) AS purchasedata_asinmedianpurchaseprice_currencycode,
        purchasedata_asinpurchasecount AS purchasedata_asinpurchasecount,
        IF(coalesce(purchasedata_totalpurchasecount, 0) = 0, NULL,
           CAST(purchasedata_asinpurchasecount AS double) / purchasedata_totalpurchasecount) AS purchasedata_asinpurchaseshare,
        CAST(NULL AS double) AS purchasedata_totalmedianpurchaseprice_amount,
        CAST(NULL AS varchar) AS purchasedata_totalmedianpurchaseprice_currencycode,
        purchasedata_totalonedayshippingpurchasecount AS purchasedata_totalonedayshippingpurchasecount,
        purchasedata_totalpurchasecount AS purchasedata_totalpurchasecount,
        IF(coalesce(impressiondata_totalqueryimpressioncount, 0) = 0, NULL,
           CAST(purchasedata_totalpurchasecount AS double) / impressiondata_totalqueryimpressioncount) AS purchasedata_totalpurchaserate,
        purchasedata_totalsamedayshippingpurchasecount AS purchasedata_totalsamedayshippingpurchasecount,
        purchasedata_totaltwodayshippingpurchasecount AS purchasedata_totaltwodayshippingpurchasecount,
        searchquerydata_searchquery AS searchquerydata_searchquery,
        searchquerydata_searchqueryscore AS searchquerydata_searchqueryscore,
        searchquerydata_searchqueryvolume AS searchquerydata_searchqueryvolume,
        startdate AS startdate,
        ingest_ts_utc AS ingest_ts_utc,
        company_id AS company_id,
        amazon_seller_id AS amazon_seller_id,
        week_start AS week_start,
        -- KPI base calculations (recomputed from the parent sums)
        IF(coalesce(impressiondata_totalqueryimpressioncount, 0) = 0, NULL,
           CAST(impressiondata_asinimpressioncount AS double) / impressiondata_totalqueryimpressioncount) AS kpi_impression_share,
        IF(coalesce(clickdata_totalclickcount, 0) = 0, NULL,
           CAST(clickdata_asinclickcount AS double) / clickdata_totalclickcount) AS kpi_click_share,
        IF(coalesce(impressiondata_totalqueryimpressioncount, 0) = 0, NULL,
           CAST(cartadddata_totalcartaddcount AS double) / impressiondata_totalqueryimpressioncount) AS kpi_cart_add_rate,
        IF(coalesce(impressiondata_totalqueryimpressioncount, 0) = 0, NULL,
           CAST(purchasedata_totalpurchasecount AS double) / impressiondata_totalqueryimpressioncount) AS kpi_purchase_rate,
        IF(
            coalesce(impressiondata_totalqueryimpressioncount, 0) = 0
            OR coalesce(impressiondata_asinimpressioncount, 0) = 0
            OR coalesce(clickdata_totalclickcount, 0) = 0,
            NULL,
            (CAST(clickdata_asinclickcount AS double) / clickdata_totalclickcount)
            / (CAST(impressiondata_asinimpressioncount AS double) / impressiondata_totalqueryimpressioncount)
        ) AS kpi_ctr_advantage,
        'parent' AS row_type,
        product_family AS product_family
    FROM parent_sums
),

final_base AS (
    SELECT * FROM windowed
    UNION ALL
    SELECT * FROM parent_agg
),

-- ─── Per-term intent enrichment ─────────────────────────────────────────────
-- Joined after the UNION so parent rows inherit the intent of their (arbitrary)
-- max() search query, matching the snapshot behaviour. A term with no intent
-- gets an empty list and empty strings (the ClickHouse tool's output).
with_intents AS (
    SELECT
        fb.*,
        CAST(coalesce(ti.intent_ids, CAST(ARRAY[] AS array(varchar))) AS json) AS intent_ids,
        coalesce(ti.primary_intent_id, '') AS primary_intent_id,
        coalesce(ti.primary_intent_label, '') AS primary_intent_label
    FROM final_base AS fb
    LEFT JOIN term_intents AS ti
        ON ti.company_id = fb.company_id
       AND ti.term_norm = lower(fb.searchquerydata_searchquery)
),

-- ─── Week-over-week and rolling-baseline deltas ─────────────────────────────
-- lag() is NULL when there is no prior week, and avg() over an empty frame is
-- NULL, so a missing baseline stays NULL rather than a fabricated zero delta.
with_deltas AS (
    SELECT
        w.*,
        w.kpi_impression_share - lag(w.kpi_impression_share, 1) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
        ) AS kpi_impression_share_wow,
        w.kpi_impression_share - avg(w.kpi_impression_share) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING
        ) AS kpi_impression_share_wolast4,
        w.kpi_impression_share - avg(w.kpi_impression_share) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 12 PRECEDING AND 1 PRECEDING
        ) AS kpi_impression_share_wolast12,
        w.kpi_click_share - lag(w.kpi_click_share, 1) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
        ) AS kpi_click_share_wow,
        w.kpi_click_share - avg(w.kpi_click_share) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING
        ) AS kpi_click_share_wolast4,
        w.kpi_click_share - avg(w.kpi_click_share) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 12 PRECEDING AND 1 PRECEDING
        ) AS kpi_click_share_wolast12,
        w.kpi_cart_add_rate - lag(w.kpi_cart_add_rate, 1) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
        ) AS kpi_cart_add_rate_wow,
        w.kpi_cart_add_rate - avg(w.kpi_cart_add_rate) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING
        ) AS kpi_cart_add_rate_wolast4,
        w.kpi_cart_add_rate - avg(w.kpi_cart_add_rate) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 12 PRECEDING AND 1 PRECEDING
        ) AS kpi_cart_add_rate_wolast12,
        w.kpi_purchase_rate - lag(w.kpi_purchase_rate, 1) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
        ) AS kpi_purchase_rate_wow,
        w.kpi_purchase_rate - avg(w.kpi_purchase_rate) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING
        ) AS kpi_purchase_rate_wolast4,
        w.kpi_purchase_rate - avg(w.kpi_purchase_rate) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 12 PRECEDING AND 1 PRECEDING
        ) AS kpi_purchase_rate_wolast12,
        w.kpi_ctr_advantage - lag(w.kpi_ctr_advantage, 1) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
        ) AS kpi_ctr_advantage_wow,
        w.kpi_ctr_advantage - avg(w.kpi_ctr_advantage) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING
        ) AS kpi_ctr_advantage_wolast4,
        w.kpi_ctr_advantage - avg(w.kpi_ctr_advantage) OVER (
            PARTITION BY w.company_id, w.marketplace_country_code, w.searchquerydata_searchquery, w.row_type, w.parent_asin, w.asin
            ORDER BY w.week_start
            ROWS BETWEEN 12 PRECEDING AND 1 PRECEDING
        ) AS kpi_ctr_advantage_wolast12
    FROM with_intents AS w
),

-- ─── Delivery-speed CVR, efficiency ratios, term type ───────────────────────
-- The `= 0` guard on the two-day purchase count is the ratio's denominator; it
-- keeps a zero from scoring as a false 'green' shipping_alpha opportunity.
cvr_base AS (
    SELECT
        w.*,
        IF(coalesce(w.clickdata_totalsamedayshippingclickcount, 0) = 0, NULL,
           CAST(w.purchasedata_totalsamedayshippingpurchasecount AS double) / w.clickdata_totalsamedayshippingclickcount) AS cvr_same_day,
        IF(coalesce(w.clickdata_totalonedayshippingclickcount, 0) = 0, NULL,
           CAST(w.purchasedata_totalonedayshippingpurchasecount AS double) / w.clickdata_totalonedayshippingclickcount) AS cvr_one_day,
        IF(coalesce(w.clickdata_totaltwodayshippingclickcount, 0) = 0, NULL,
           CAST(w.purchasedata_totaltwodayshippingpurchasecount AS double) / w.clickdata_totaltwodayshippingclickcount) AS cvr_two_day,
        IF(
            coalesce(w.clickdata_totalsamedayshippingclickcount, 0) = 0
            OR coalesce(w.clickdata_totaltwodayshippingclickcount, 0) = 0
            OR w.purchasedata_totaltwodayshippingpurchasecount IS NULL
            OR w.purchasedata_totalsamedayshippingpurchasecount IS NULL
            OR w.purchasedata_totaltwodayshippingpurchasecount = 0,
            NULL,
            (CAST(w.purchasedata_totalsamedayshippingpurchasecount AS double) / w.clickdata_totalsamedayshippingclickcount)
            / (CAST(w.purchasedata_totaltwodayshippingpurchasecount AS double) / w.clickdata_totaltwodayshippingclickcount)
        ) AS cvr_same_vs_two_ratio,
        IF(
            coalesce(w.clickdata_totalonedayshippingclickcount, 0) = 0
            OR coalesce(w.clickdata_totaltwodayshippingclickcount, 0) = 0
            OR w.purchasedata_totaltwodayshippingpurchasecount IS NULL
            OR w.purchasedata_totalonedayshippingpurchasecount IS NULL
            OR w.purchasedata_totaltwodayshippingpurchasecount = 0,
            NULL,
            (CAST(w.purchasedata_totalonedayshippingpurchasecount AS double) / w.clickdata_totalonedayshippingclickcount)
            / (CAST(w.purchasedata_totaltwodayshippingpurchasecount AS double) / w.clickdata_totaltwodayshippingclickcount)
        ) AS cvr_one_vs_two_ratio,
        -- Click-through efficiency (BCS ÷ BIS): >1.0 means outperforming market avg
        IF(coalesce(w.kpi_impression_share, 0) = 0, NULL, w.kpi_click_share / w.kpi_impression_share) AS click_through_efficiency,
        -- Conversion efficiency (BCVS ÷ BCS): >1.0 means outperforming market avg
        IF(coalesce(w.kpi_click_share, 0) = 0, NULL, w.purchasedata_asinpurchaseshare / w.kpi_click_share) AS conversion_efficiency,
        -- Term type: branded when the query contains one of the company's brand
        -- aliases (ba_brand_aliases, already lowercased) or the row's own brand.
        CASE
            WHEN any_match(
                bal.brand_aliases,
                alias -> length(alias) > 0 AND strpos(lower(w.searchquerydata_searchquery), alias) > 0
            ) THEN 'branded'
            WHEN length(coalesce(w.brand, '')) > 0
             AND strpos(lower(w.searchquerydata_searchquery), lower(w.brand)) > 0 THEN 'branded'
            WHEN cardinality(split(w.searchquerydata_searchquery, ' ')) >= 4 THEN 'long_tail'
            ELSE 'generic'
        END AS term_type
    FROM with_deltas AS w
    LEFT JOIN brand_aliases AS bal ON TRUE
),

-- ─── Strength / weakness / opportunity / diagnostic signals ─────────────────
-- The numbers in the scenario texts keep the format this tool has always
-- returned (ClickHouse round + toString): rounded half-to-even on the scaled
-- value, and a whole number printed without a trailing '.0'.
signal_base AS (
    SELECT
        w.*,
        CASE
            WHEN w.kpi_click_share IS NULL OR w.kpi_purchase_rate IS NULL THEN NULL
            WHEN w.kpi_click_share >= t.str_click_share_g AND w.kpi_purchase_rate >= t.str_purchase_rate_g THEN 'green'
            WHEN w.kpi_click_share >= t.str_click_share_y AND w.kpi_purchase_rate >= t.str_purchase_rate_y THEN 'yellow'
            ELSE 'red'
        END AS strength_color,
        CASE
            WHEN w.kpi_click_share IS NULL OR w.kpi_purchase_rate IS NULL THEN 'insufficient_data'
            WHEN w.kpi_click_share >= t.str_click_share_g AND w.kpi_purchase_rate >= t.str_purchase_rate_g THEN 'market_leader'
            WHEN w.kpi_click_share >= t.str_click_share_y AND w.kpi_purchase_rate >= t.str_purchase_rate_y THEN 'competitive'
            ELSE 'weak_click_or_conversion'
        END AS strength_code,
        CASE
            WHEN w.kpi_click_share IS NULL OR w.kpi_purchase_rate IS NULL THEN 'Not enough data to evaluate strength.'
            WHEN w.kpi_click_share >= t.str_click_share_g AND w.kpi_purchase_rate >= t.str_purchase_rate_g THEN 'Top-tier click share and conversion; listing is highly relevant.'
            WHEN w.kpi_click_share >= t.str_click_share_y AND w.kpi_purchase_rate >= t.str_purchase_rate_y THEN 'Moderate click share; visible but not dominant.'
            ELSE 'Underperforming click or purchase rates.'
        END AS strength_description,

        CASE
            WHEN w.kpi_click_share < t.wk_click_share_r THEN 'red'
            WHEN w.kpi_purchase_rate < t.wk_purchase_rate_r THEN 'red'
            ELSE 'green'
        END AS weakness_color,
        CASE
            WHEN w.kpi_click_share < t.wk_click_share_r THEN 'visibility_void'
            WHEN w.kpi_purchase_rate < t.wk_purchase_rate_r THEN 'pdp_friction'
            ELSE 'no_major_weakness'
        END AS weakness_code,
        CASE
            WHEN w.kpi_click_share < t.wk_click_share_r THEN 'Poor click share; main image or price likely failing.'
            WHEN w.kpi_purchase_rate < t.wk_purchase_rate_r THEN 'Critical conversion leak; check reviews or UX.'
            ELSE 'No critical weakness detected.'
        END AS weakness_description,

        CASE
            WHEN coalesce(w.cvr_same_vs_two_ratio, 0) >= t.opp_cvr_ratio_g
              OR coalesce(w.cvr_one_vs_two_ratio, 0) >= t.opp_cvr_ratio_g THEN 'green'
            WHEN w.kpi_impression_share < t.opp_impression_share_g THEN 'green'
            ELSE 'red'
        END AS opportunity_color,
        CASE
            WHEN coalesce(w.cvr_same_vs_two_ratio, 0) >= t.opp_cvr_ratio_g
              OR coalesce(w.cvr_one_vs_two_ratio, 0) >= t.opp_cvr_ratio_g THEN 'shipping_alpha'
            WHEN w.kpi_impression_share < t.opp_impression_share_g THEN 'untapped_volume'
            ELSE 'no_clear_opportunity'
        END AS opportunity_code,
        CASE
            WHEN coalesce(w.cvr_same_vs_two_ratio, 0) >= t.opp_cvr_ratio_g
              OR coalesce(w.cvr_one_vs_two_ratio, 0) >= t.opp_cvr_ratio_g THEN '1-Day delivery provides >30% CVR lift. Scale FBA.'
            WHEN w.kpi_impression_share < t.opp_impression_share_g THEN 'High CVR but low Imp Share. Aggressively raise bids.'
            ELSE 'No clear opportunity.'
        END AS opportunity_description,

        -- Threshold / ceiling signal (no sqp ceiling rows are evaluated → green)
        'green' AS threshold_color,
        'no_ceiling' AS threshold_code,
        'No ceiling detected.' AS threshold_description,

        -- ─── Diagnostic scenario classification ─────────────────────────────
        CASE
            WHEN w.kpi_impression_share IS NULL THEN 'insufficient_data'
            WHEN w.kpi_impression_share < coalesce(t.diag_low_bis_r, 0.05) THEN 'A_visibility'
            WHEN w.click_through_efficiency < coalesce(t.diag_efficiency_ratio_r, 0.6)
             AND w.kpi_impression_share >= coalesce(t.diag_low_bis_r, 0.05) THEN 'B_creative'
            WHEN w.conversion_efficiency IS NOT NULL
             AND w.conversion_efficiency < coalesce(t.diag_efficiency_ratio_r, 0.6) THEN 'C_conversion'
            ELSE 'D_protect'
        END AS diagnostic_scenario,
        CASE
            WHEN w.kpi_impression_share IS NULL THEN
                'Not enough data to classify scenario.'
            WHEN w.kpi_impression_share < coalesce(t.diag_low_bis_r, 0.05) THEN
                'Scenario A — Low Visibility: BIS is ' || regexp_replace(CAST((CASE WHEN (w.kpi_impression_share * 100) * 1e1 - floor((w.kpi_impression_share * 100) * 1e1) = 0.5 THEN floor((w.kpi_impression_share * 100) * 1e1) + floor((w.kpi_impression_share * 100) * 1e1) % 2 ELSE round((w.kpi_impression_share * 100) * 1e1) END) / 1e1 AS varchar), '\.0$', '') || '%, below ' || regexp_replace(CAST((CASE WHEN (coalesce(t.diag_low_bis_r, 0.05) * 100) * 1e0 - floor((coalesce(t.diag_low_bis_r, 0.05) * 100) * 1e0) = 0.5 THEN floor((coalesce(t.diag_low_bis_r, 0.05) * 100) * 1e0) + floor((coalesce(t.diag_low_bis_r, 0.05) * 100) * 1e0) % 2 ELSE round((coalesce(t.diag_low_bis_r, 0.05) * 100) * 1e0) END) / 1e0 AS varchar), '\.0$', '') || '% threshold. Shoppers cannot click what they cannot see. Root causes: poor organic rank, no sponsored coverage, or listing not indexed for this term. Do NOT change listing creative — this is a visibility/advertising problem.'
            WHEN w.click_through_efficiency < coalesce(t.diag_efficiency_ratio_r, 0.6)
             AND w.kpi_impression_share >= coalesce(t.diag_low_bis_r, 0.05) THEN
                'Scenario B — Visual Competition Problem: BIS=' || regexp_replace(CAST((CASE WHEN (w.kpi_impression_share * 100) * 1e1 - floor((w.kpi_impression_share * 100) * 1e1) = 0.5 THEN floor((w.kpi_impression_share * 100) * 1e1) + floor((w.kpi_impression_share * 100) * 1e1) % 2 ELSE round((w.kpi_impression_share * 100) * 1e1) END) / 1e1 AS varchar), '\.0$', '') || '% but click-through efficiency=' || regexp_replace(CAST((CASE WHEN (w.click_through_efficiency) * 1e2 - floor((w.click_through_efficiency) * 1e2) = 0.5 THEN floor((w.click_through_efficiency) * 1e2) + floor((w.click_through_efficiency) * 1e2) % 2 ELSE round((w.click_through_efficiency) * 1e2) END) / 1e2 AS varchar), '\.0$', '') || ' (below 0.6). Shoppers see you but click competitors. Root causes: weak main image vs top results, uncompetitive title in first 80 chars, lower star rating, lower review count, or higher price visible in search.'
            WHEN w.conversion_efficiency IS NOT NULL
             AND w.conversion_efficiency < coalesce(t.diag_efficiency_ratio_r, 0.6) THEN
                'Scenario C — Listing Conversion Problem: BCS=' || regexp_replace(CAST((CASE WHEN (w.kpi_click_share * 100) * 1e1 - floor((w.kpi_click_share * 100) * 1e1) = 0.5 THEN floor((w.kpi_click_share * 100) * 1e1) + floor((w.kpi_click_share * 100) * 1e1) % 2 ELSE round((w.kpi_click_share * 100) * 1e1) END) / 1e1 AS varchar), '\.0$', '') || '% but conversion efficiency=' || regexp_replace(CAST((CASE WHEN (w.conversion_efficiency) * 1e2 - floor((w.conversion_efficiency) * 1e2) = 0.5 THEN floor((w.conversion_efficiency) * 1e2) + floor((w.conversion_efficiency) * 1e2) % 2 ELSE round((w.conversion_efficiency) * 1e2) END) / 1e2 AS varchar), '\.0$', '') || ' (below 0.6). Shoppers click you but leave without buying. Root causes: price too high on detail page, secondary images missing key info, bullets not addressing objections, unresolved 3-star review concerns, missing A+ content or video.'
            ELSE
                'Scenario D — Protect & Scale: Funnel is healthy (BIS=' || regexp_replace(CAST((CASE WHEN (w.kpi_impression_share * 100) * 1e1 - floor((w.kpi_impression_share * 100) * 1e1) = 0.5 THEN floor((w.kpi_impression_share * 100) * 1e1) + floor((w.kpi_impression_share * 100) * 1e1) % 2 ELSE round((w.kpi_impression_share * 100) * 1e1) END) / 1e1 AS varchar), '\.0$', '') || '%, CTE=' || regexp_replace(CAST((CASE WHEN (coalesce(w.click_through_efficiency, 0)) * 1e2 - floor((coalesce(w.click_through_efficiency, 0)) * 1e2) = 0.5 THEN floor((coalesce(w.click_through_efficiency, 0)) * 1e2) + floor((coalesce(w.click_through_efficiency, 0)) * 1e2) % 2 ELSE round((coalesce(w.click_through_efficiency, 0)) * 1e2) END) / 1e2 AS varchar), '\.0$', '') || ', CVE=' || regexp_replace(CAST((CASE WHEN (coalesce(w.conversion_efficiency, 0)) * 1e2 - floor((coalesce(w.conversion_efficiency, 0)) * 1e2) = 0.5 THEN floor((coalesce(w.conversion_efficiency, 0)) * 1e2) + floor((coalesce(w.conversion_efficiency, 0)) * 1e2) % 2 ELSE round((coalesce(w.conversion_efficiency, 0)) * 1e2) END) / 1e2 AS varchar), '\.0$', '') || '). Defend position: push BIS toward 30%+, add Sponsored Brands/Display, monitor for share erosion weekly.'
        END AS diagnostic_scenario_description,
        CASE
            WHEN w.kpi_impression_share IS NULL THEN
                'Gather more data before taking action.'
            WHEN w.kpi_impression_share < coalesce(t.diag_low_bis_r, 0.05) THEN
                'Add exact-match Sponsored Products campaign with aggressive bids. Verify organic rank — if page 3+, run a ranking push. Ensure term is in title, bullets, and backend keywords for indexation.'
            WHEN w.click_through_efficiency < coalesce(t.diag_efficiency_ratio_r, 0.6)
             AND w.kpi_impression_share >= coalesce(t.diag_low_bis_r, 0.05) THEN
                'Search this exact term on Amazon and compare your main image to top 5 results. Compare star rating and review count vs top 3. Test main image variant via Manage Experiments A/B testing. Consider 10% pricing experiment for 2 weeks.'
            WHEN w.conversion_efficiency IS NOT NULL
             AND w.conversion_efficiency < coalesce(t.diag_efficiency_ratio_r, 0.6) THEN
                'Read every 3-star review — address the most common objection in bullet 1 or 2. Audit secondary images: sizing, lifestyle-in-use, comparison chart, objection callout. Check Buy Box consistency. Add video if absent. Compare competitor A+ content.'
            ELSE
                'Increase bid/budget to push BIS toward 30%+. Add Sponsored Brands headline ads and Sponsored Display for this term. Pull SQP comparison every 4 weeks — any BIS/BCS decline without your changes means a competitor is gaining.'
        END AS diagnostic_scenario_action
    FROM cvr_base AS w
    CROSS JOIN thresholds AS t
),

-- The *_signal columns are JSON object strings with keys in a fixed order and
-- '/' escaped as '\/' (the toJSONString format this tool has always returned):
-- each value is quoted with '\', '"' and '/' backslash-escaped.
with_tier_prep AS (
    SELECT
        sb.*,
        -- Trend signals (thresholds from the RYG state)
        CASE
            WHEN sb.kpi_impression_share_wow > t.trend_delta_g
             AND sb.kpi_impression_share_wolast4 > t.trend_delta_g
             AND sb.kpi_impression_share_wolast12 > t.trend_delta_g THEN 'green'
            WHEN sb.kpi_impression_share_wow < t.trend_delta_r
             AND sb.kpi_impression_share_wolast4 < t.trend_delta_r
             AND sb.kpi_impression_share_wolast12 < t.trend_delta_r THEN 'red'
            ELSE 'yellow'
        END AS kpi_impression_share_trend_signal,
        CASE
            WHEN sb.kpi_click_share_wow > t.trend_delta_g
             AND sb.kpi_click_share_wolast4 > t.trend_delta_g
             AND sb.kpi_click_share_wolast12 > t.trend_delta_g THEN 'green'
            WHEN sb.kpi_click_share_wow < t.trend_delta_r
             AND sb.kpi_click_share_wolast4 < t.trend_delta_r
             AND sb.kpi_click_share_wolast12 < t.trend_delta_r THEN 'red'
            ELSE 'yellow'
        END AS kpi_click_share_trend_signal,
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
        CASE
            WHEN sb.kpi_ctr_advantage_wow > t.trend_delta_g
             AND sb.kpi_ctr_advantage_wolast4 > t.trend_delta_g
             AND sb.kpi_ctr_advantage_wolast12 > t.trend_delta_g THEN 'green'
            WHEN sb.kpi_ctr_advantage_wow < t.trend_delta_r
             AND sb.kpi_ctr_advantage_wolast4 < t.trend_delta_r
             AND sb.kpi_ctr_advantage_wolast12 < t.trend_delta_r THEN 'red'
            ELSE 'yellow'
        END AS kpi_ctr_advantage_trend_signal,
        '{"color":' || '"' || replace(replace(replace(coalesce(sb.strength_color, ''), '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"code":' || '"' || replace(replace(replace(sb.strength_code, '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"description":' || '"' || replace(replace(replace(sb.strength_description, '\', '\\'), '"', '\"'), '/', '\/') || '"' || '}' AS strength_signal,
        '{"color":' || '"' || replace(replace(replace(sb.weakness_color, '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"code":' || '"' || replace(replace(replace(sb.weakness_code, '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"description":' || '"' || replace(replace(replace(sb.weakness_description, '\', '\\'), '"', '\"'), '/', '\/') || '"' || '}' AS weakness_signal,
        '{"color":' || '"' || replace(replace(replace(sb.opportunity_color, '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"code":' || '"' || replace(replace(replace(sb.opportunity_code, '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"description":' || '"' || replace(replace(replace(sb.opportunity_description, '\', '\\'), '"', '\"'), '/', '\/') || '"' || '}' AS opportunity_signal,
        '{"color":' || '"' || replace(replace(replace(sb.threshold_color, '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"code":' || '"' || replace(replace(replace(sb.threshold_code, '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"description":' || '"' || replace(replace(replace(sb.threshold_description, '\', '\\'), '"', '\"'), '/', '\/') || '"' || '}' AS threshold_signal,
        '{"scenario":' || '"' || replace(replace(replace(sb.diagnostic_scenario, '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"description":' || '"' || replace(replace(replace(coalesce(sb.diagnostic_scenario_description, ''), '\', '\\'), '"', '\"'), '/', '\/') || '"'
            || ',"action":' || '"' || replace(replace(replace(sb.diagnostic_scenario_action, '\', '\\'), '"', '\"'), '/', '\/') || '"' || '}' AS diagnostic_scenario_signal,
        -- Volume group for priority tiering (1 = top half by volume, 2 = bottom),
        -- over every row in the lookback window. Rows of equal volume on the
        -- boundary are split on the row key, so the split is the same on every run.
        ntile(2) OVER (
            ORDER BY sb.searchquerydata_searchqueryvolume DESC NULLS LAST,
                sb.week_start DESC, sb.company_id, sb.marketplace_country_code, sb.row_type,
                sb.parent_asin, sb.asin, sb.searchquerydata_searchquery
        ) AS volume_ntile
    FROM signal_base AS sb
    CROSS JOIN thresholds AS t
),

final AS (
    SELECT
        d.*,
        -- ─── Priority tier (volume × performance matrix) ────────────────────
        CASE
            WHEN d.volume_ntile = 1 AND coalesce(d.conversion_efficiency, 0) >= 0.8 THEN 1
            WHEN d.volume_ntile = 1 THEN 2
            WHEN coalesce(d.conversion_efficiency, 0) >= 0.8 THEN 3
            ELSE 4
        END AS priority_tier,
        CASE
            WHEN d.volume_ntile = 1 AND coalesce(d.conversion_efficiency, 0) >= 0.8 THEN
                'Tier 1: Protect — High volume + strong conversion. Defend at all cost, dominate, scale aggressively.'
            WHEN d.volume_ntile = 1 THEN
                'Tier 2: Fix — High volume + underperforming. Highest ROI opportunity — diagnose and fix the funnel.'
            WHEN coalesce(d.conversion_efficiency, 0) >= 0.8 THEN
                'Tier 3: Harvest — Lower volume + strong efficiency. Profit-dense terms — maintain and harvest efficiently.'
            ELSE
                'Tier 4: Deprioritize — Low volume + weak performance. Ignore until higher tiers are resolved.'
        END AS priority_tier_description
    FROM with_tier_prep AS d
)

SELECT
    f.*,
    -- Constant for the whole result: the date the classes above were computed
    -- on. Scalar subquery rather than a carried column so it does not have to be
    -- threaded through the parent rollups, whose column lists are order-coupled
    -- to `windowed`.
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
    AND (cardinality({{impression_trend_colors_array}}) = 0 OR any_match({{impression_trend_colors_array}}, c -> lower(c) = lower(f.kpi_impression_share_trend_signal)))
    AND (cardinality({{click_trend_colors_array}}) = 0 OR any_match({{click_trend_colors_array}}, c -> lower(c) = lower(f.kpi_click_share_trend_signal)))
    AND (cardinality({{cart_add_trend_colors_array}}) = 0 OR any_match({{cart_add_trend_colors_array}}, c -> lower(c) = lower(f.kpi_cart_add_rate_trend_signal)))
    AND (cardinality({{purchase_trend_colors_array}}) = 0 OR any_match({{purchase_trend_colors_array}}, c -> lower(c) = lower(f.kpi_purchase_rate_trend_signal)))
    AND (cardinality({{ctr_advantage_trend_colors_array}}) = 0 OR any_match({{ctr_advantage_trend_colors_array}}, c -> lower(c) = lower(f.kpi_ctr_advantage_trend_signal)))
    AND (cardinality({{diagnostic_scenarios_array}}) = 0 OR any_match({{diagnostic_scenarios_array}}, s -> lower(s) = lower(f.diagnostic_scenario)))
    AND (cardinality({{term_types_array}}) = 0 OR any_match({{term_types_array}}, tt -> lower(tt) = lower(f.term_type)))
    AND (cardinality({{priority_tiers_array}}) = 0 OR any_match({{priority_tiers_array}}, pt -> try_cast(pt AS integer) = f.priority_tier))
-- Ties within a week are broken on the row key so a LIMIT returns the same rows
-- on every run.
ORDER BY f.week_start DESC, f.company_id, f.marketplace_country_code, f.row_type, f.parent_asin, f.asin, f.searchquerydata_searchquery
LIMIT {{limit_top_n}};
