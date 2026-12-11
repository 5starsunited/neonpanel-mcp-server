-- brand_analytics_growth_machine_diagnosis - GROUPED (Athena)
-- Generated from query.sql: everything up to focus_filtered is identical, then
-- the detail projection is replaced by intent enrichment + group-level rollup.
-- Keep the two in sync; the CTE prefix is intentionally byte-identical.
-- brand_analytics_growth_machine_diagnosis (Athena). Reads lh_marts.ba_asin_attributes,
-- lh_marts.ba_search_query_performance_current, lh_marts.ba_search_catalog_performance and
-- amazon_ads.ads_dataset (via ppc_athena.sql); MCP state is read in ClickHouse and inlined.
-- Fuses SQP + SCP + PPC at (normalized_keyword × child_asin × period) with
-- screenshot enrichment. Emits one locked prescription per row.
--
-- MCP state (analytics.ba_* in ClickHouse) arrives as inline relations built by state.ts:
--   tracked_keywords_sql     <- analytics.ba_tracked_search_terms (active rows)
--   intent_keywords_sql      <- etl.ba_search_term_to_intent_current (terms of intent_ids)
--   competitor_registry_sql  <- analytics.ba_competitor_asins (active rows)
--   screenshots_sql          <- analytics.ba_sqp_query_details_uploads (latest upload per keyword)
--   thresholds_sql           <- etl.ba_ryg_thresholds_current (one row of resolved thresholds)
--
-- KPI derivations are kept byte-for-byte consistent with the
-- analyze_search_query_performance / analyze_search_catalog_performance tools so
-- the three tools cannot disagree about the same underlying number:
--   sqp_impression_share      = asin_impression_share (as reported by Amazon)
--   sqp_click_share           = asin_click_share      (as reported by Amazon)
--   sqp_cart_add_rate         = total_cart_add_rate   (MARKET rate, not ASIN-level)
--   sqp_brand_purchase_share  = asin_purchase_share   (ASIN share of the query's
--                               purchases, as reported by Amazon). Until 2026-11-13 this
--                               column held total_purchase_rate -- the MARKET conversion
--                               rate -- so "organic share" signals compared the market's
--                               CVR, not ours, against share thresholds.
--   sqp_market_purchase_rate  = total_purchase_rate   (MARKET rate, not ASIN-level;
--                               the value sqp_brand_purchase_share used to carry)
--   sqp_ctr_advantage         = click_share / impression_share (a RATIO, not a delta)
--   scp_click_rate / scp_cart_add_rate = clicks|cart_adds / impressions
--   scp_purchase_rate         = purchases / clicks
--   scp_sales_per_click       = search_traffic_sales / clicks
--
-- Two behavioural notes:
--  * PPC is the ppc_rows_sql token: ppc_athena.sql (amazon_ads.ads_dataset) as a subquery,
--    capped to the same top rows register.ts reports on, or an empty relation when the PPC
--    leg failed. Only Sponsored Products EXACT-match keyword targets are included -- the only
--    targets whose keyword is also the shopper's search term, so the only ones that can join
--    SQP's search_query. Rows are aggregated to (kw_norm × child_asin) over the SQP weeks in
--    the period and converted to USD; ppc_campaign_count is a true COUNT(DISTINCT campaign).
--    A row with no EXACT target (ppc_evaluated = false) has NULL ppc_* metrics AND NULL
--    PPC-driven signals (cart_leak, bleeder, proven_winner, cannibalization): it may still
--    be advertised through BROAD / PHRASE / auto / ASIN targets, which cannot be attributed
--    to a search term. Callers must read NULL as "not evaluated", never as "no spend".
--  * screenshots collapse to the LATEST upload per keyword (done in state.ts), so two
--    uploads for one keyword cannot duplicate the prescription rows for that keyword.

WITH
{{term_intents_cte_sql}},
-- ─── Catalog (hero / siblings) ──────────────────────────────────────────────
-- ba_asin_attributes holds one row per (company, marketplace, ASIN).
catalog_enriched AS (
    SELECT
        c.asin AS child_asin,
        c.parent_asin,
        c.product_family,
        c.brand,
        count(*) OVER (PARTITION BY c.parent_asin) AS sibling_count,
        -- revenue_share is nullable, so the equality can be NULL: ASINs with no revenue
        -- share are not the hero.
        coalesce(
            c.parent_asin <> ''
            AND c.revenue_share = max(c.revenue_share) OVER (PARTITION BY c.parent_asin),
            false
        ) AS is_hero
    FROM (
        -- Shares compared at four decimals (the precision the revenue class is published at),
        -- so ASINs whose shares agree to four digits are all heroes.
        SELECT asin, parent_asin, product_family, brand,
            truncate(revenue_share * 10000) / 10000 AS revenue_share
        FROM lh_marts.ba_asin_attributes
        WHERE company_id = {{company_id}}
          AND marketplace_id = {{marketplace_id_literal}}
    ) AS c
),

-- Entity filter: resolves grain + entity_ids -> set of child ASINs in scope.
entity_asins AS (
    SELECT
        child_asin,
        parent_asin,
        product_family,
        brand,
        is_hero,
        sibling_count
    FROM catalog_enriched
    WHERE cardinality({{entity_ids_array_sql}}) = 0
       OR ({{grain_literal}} = 'child_asin' AND contains({{entity_ids_array_sql}}, child_asin))
       OR ({{grain_literal}} = 'parent_asin' AND contains({{entity_ids_array_sql}}, parent_asin))
       OR ({{grain_literal}} = 'product_family' AND contains({{entity_ids_array_sql}}, product_family))
       OR ({{grain_literal}} = 'brand' AND contains({{entity_ids_array_sql}}, coalesce(brand, '')))
),

-- ─── Keyword scope ──────────────────────────────────────────────────────────
-- Tracked search terms (empty unless use_tracked_search_terms and no explicit keywords).
tracked_keywords AS (
    SELECT DISTINCT kw_norm FROM {{tracked_keywords_sql}}
),

keyword_override AS (
    SELECT DISTINCT lower(trim(k)) AS kw_norm
    FROM UNNEST({{keywords_array_sql}}) AS t (k)
),

-- When intent_ids is provided, restrict scope to search terms mapped to any of
-- those user-intent clusters. Combined with the base scope (override/tracked)
-- as AND (intersection): if both supplied, results must satisfy both filters.
intent_keywords AS (
    SELECT DISTINCT kw_norm FROM {{intent_keywords_sql}}
),

base_scope AS (
    SELECT kw_norm FROM keyword_override
    UNION
    SELECT kw_norm FROM tracked_keywords
),

keyword_scope AS (
    -- Case A: no intent_ids -> original base scope (override u tracked)
    SELECT kw_norm
    FROM base_scope
    WHERE NOT {{intent_filter_active}}

    UNION

    -- Case B: intent_ids AND base_scope both non-empty -> INTERSECT
    SELECT b.kw_norm AS kw_norm
    FROM base_scope AS b
    INNER JOIN intent_keywords AS i ON b.kw_norm = i.kw_norm
    WHERE {{intent_filter_active}}

    UNION

    -- Case C: intent_ids non-empty but base_scope empty -> use intent terms
    SELECT kw_norm
    FROM intent_keywords
    WHERE {{intent_filter_active}}
      AND (SELECT count(*) FROM base_scope) = 0
),

-- ─── Competitor ASIN registry (optional) ────────────────────────────────────
-- Note: competitor_asins has no keyword column; scope is per (against_my_asin).
-- An empty against_my_asin means the competitor applies company-wide.
competitor_registry AS (
    SELECT asin, against_my_asin FROM {{competitor_registry_sql}}
),

competitor_registry_global AS (
    SELECT coalesce(
        filter(array_agg(DISTINCT asin), x -> x <> ''),
        CAST(ARRAY[] AS ARRAY(varchar))
    ) AS asins
    FROM competitor_registry
    WHERE against_my_asin = ''
),

-- Registry ASINs per child_asin (its own entries plus the company-wide ones), sorted.
competitor_registry_grouped AS (
    SELECT
        ea.child_asin AS crg_child_asin,
        array_sort(array_distinct(concat(
            filter(array_agg(DISTINCT cr.asin), x -> x <> ''),
            (SELECT asins FROM competitor_registry_global)
        ))) AS asins
    FROM entity_asins AS ea
    LEFT JOIN competitor_registry AS cr
        ON cr.against_my_asin = ea.child_asin
    GROUP BY ea.child_asin
),

-- ─── SQP: aggregate to (keyword_norm × child_asin) for the period ───────────
-- ba_search_query_performance_current holds the latest report generation per row.
sqp_raw AS (
    SELECT
        lower(trim(search_query)) AS kw_norm,
        arbitrary(search_query) AS keyword_original,
        asin AS child_asin,
        sum(coalesce(asin_impression_count, 0)) AS sqp_asin_impressions,
        sum(coalesce(asin_click_count, 0)) AS sqp_asin_clicks,
        avg(asin_impression_share) AS sqp_impression_share,
        avg(asin_click_share) AS sqp_click_share,
        avg(total_cart_add_rate) AS sqp_cart_add_rate,
        avg(asin_purchase_share) AS sqp_brand_purchase_share,
        avg(total_purchase_rate) AS sqp_market_purchase_rate,
        avg(CASE WHEN coalesce(asin_impression_share, 0) = 0 THEN NULL
                 ELSE asin_click_share / asin_impression_share END)
            AS sqp_ctr_advantage,
        avg(search_query_score) AS sqp_search_query_score
    FROM lh_marts.ba_search_query_performance_current
    WHERE company_id = {{company_id}}
      AND marketplace_id = {{marketplace_id_literal}}
      AND week_start BETWEEN {{period_start_literal}} AND {{period_end_literal}}
    GROUP BY lower(trim(search_query)), asin
),

sqp AS (
    SELECT *
    FROM sqp_raw
    WHERE child_asin IN (SELECT child_asin FROM entity_asins)
      AND (
          (SELECT count(*) FROM keyword_scope) = 0
          OR kw_norm IN (SELECT kw_norm FROM keyword_scope)
      )
),

-- ─── SCP: per-ASIN catalog performance (not keyword-specific) for the period
scp AS (
    SELECT
        asin AS child_asin,
        sum(coalesce(impression_count, 0)) AS scp_impressions,
        sum(coalesce(click_count, 0)) AS scp_clicks,
        sum(coalesce(cart_add_count, 0)) AS scp_cart_adds,
        sum(coalesce(purchase_count, 0)) AS scp_purchases,
        avg(CASE WHEN coalesce(impression_count, 0) = 0 THEN NULL
                 ELSE CAST(click_count AS double) / impression_count END) AS scp_click_rate,
        avg(CASE WHEN coalesce(impression_count, 0) = 0 THEN NULL
                 ELSE CAST(cart_add_count AS double) / impression_count END) AS scp_cart_add_rate,
        avg(CASE WHEN coalesce(click_count, 0) = 0 THEN NULL
                 ELSE CAST(purchase_count AS double) / click_count END) AS scp_purchase_rate,
        avg(CASE WHEN coalesce(click_count, 0) = 0 THEN NULL
                 ELSE CAST(search_traffic_sales AS double) / click_count END) AS scp_sales_per_click,
        sum(coalesce(CAST(search_traffic_sales AS double), 0)) AS scp_search_traffic_sales
    FROM lh_marts.ba_search_catalog_performance
    WHERE company_id = {{company_id}}
      AND marketplace_id = {{marketplace_id_literal}}
      AND week_start BETWEEN {{period_start_literal}} AND {{period_end_literal}}
      AND asin IN (SELECT child_asin FROM entity_asins)
    GROUP BY asin
),

-- ─── PPC: SP EXACT targets (ppc_athena.sql, see the header) ─────────────────
-- Columns kw_norm, child_asin, ppc_impressions, ppc_clicks, ppc_spend, ppc_sales,
-- ppc_purchases, ppc_campaign_count, already scoped to the company, marketplace and
-- period; the GROUP BY only guards against duplicate keys after re-normalising the
-- keyword the same way SQP is normalised.
ppc_raw AS (
    SELECT
        lower(trim(kw_norm)) AS kw_norm,
        child_asin,
        sum(ppc_impressions) AS ppc_impressions,
        sum(ppc_clicks) AS ppc_clicks,
        sum(ppc_spend) AS ppc_spend,
        sum(ppc_sales) AS ppc_sales,
        sum(ppc_purchases) AS ppc_purchases,
        'EXACT' AS ppc_match_type_sample,
        max(ppc_campaign_count) AS ppc_campaign_count
    FROM ({{ppc_rows_sql}}) AS ppc_src
    GROUP BY lower(trim(kw_norm)), child_asin
),

ppc AS (
    SELECT *
    FROM ppc_raw
    WHERE child_asin IN (SELECT child_asin FROM entity_asins)
      AND (
          (SELECT count(*) FROM keyword_scope) = 0
          OR kw_norm IN (SELECT kw_norm FROM keyword_scope)
      )
),

-- Share of in-scope EXACT keywords that also appear in SQP for the same ASIN scope
-- (header.normalization_match_rate). Low values mean PPC and SQP keyword spellings drift.
ppc_match_stats AS (
    SELECT
        count(DISTINCT p.kw_norm) AS ppc_exact_keywords,
        count(DISTINCT s.kw_norm) AS ppc_exact_keywords_in_sqp
    FROM ppc AS p
    LEFT JOIN (SELECT DISTINCT kw_norm FROM sqp) AS s ON s.kw_norm = p.kw_norm
),

-- ─── Screenshot uploads (Seller Central Search Query Details) ───────────────
-- Latest upload per keyword; ss_competitors is the competitors JSON string.
screenshots AS (
    SELECT * FROM {{screenshots_sql}}
),

-- ─── RYG / Growth Machine thresholds ────────────────────────────────────────
-- One row; company-specific rows already won over the global defaults, and a
-- threshold nobody set is NULL so the COALESCE defaults below apply.
thresholds AS (
    SELECT * FROM {{thresholds_sql}}
),

-- ─── Fuse: SQP u PPC on (kw_norm, child_asin), then LEFT JOIN SCP + screenshots
-- sqp and ppc are unique per (kw_norm, child_asin), so the FULL JOIN yields one row per key.
sqp_ppc AS (
    SELECT
        coalesce(sqp.kw_norm, ppc.kw_norm) AS k_kw_norm,
        coalesce(sqp.child_asin, ppc.child_asin) AS k_child_asin,
        sqp.kw_norm AS sqp_kw_norm,
        sqp.keyword_original,
        sqp.sqp_asin_impressions,
        sqp.sqp_asin_clicks,
        sqp.sqp_impression_share,
        sqp.sqp_click_share,
        sqp.sqp_cart_add_rate,
        sqp.sqp_brand_purchase_share,
        sqp.sqp_market_purchase_rate,
        sqp.sqp_ctr_advantage,
        sqp.sqp_search_query_score,
        ppc.kw_norm AS ppc_kw_norm,
        ppc.ppc_impressions,
        ppc.ppc_clicks,
        ppc.ppc_spend,
        ppc.ppc_sales,
        ppc.ppc_purchases,
        ppc.ppc_match_type_sample,
        ppc.ppc_campaign_count
    FROM sqp
    FULL JOIN ppc ON ppc.kw_norm = sqp.kw_norm AND ppc.child_asin = sqp.child_asin
),

fused AS (
    SELECT
        k.k_kw_norm AS kw_norm,
        k.k_child_asin AS child_asin,
        coalesce(nullif(k.keyword_original, ''), k.k_kw_norm) AS keyword,
        ea.parent_asin AS parent_asin,
        ea.product_family AS product_family,
        ea.brand AS brand,
        ea.is_hero AS is_hero,
        ea.sibling_count AS sibling_count,
        -- SQP metrics
        k.sqp_asin_impressions,
        k.sqp_asin_clicks,
        k.sqp_impression_share,
        k.sqp_click_share,
        k.sqp_cart_add_rate,
        k.sqp_brand_purchase_share,
        k.sqp_market_purchase_rate,
        -- FALSE when Amazon reported no SQP row for this keyword × ASIN (PPC-only
        -- keyword): organic share is then unknown, not zero.
        k.sqp_kw_norm IS NOT NULL AS sqp_data_available,
        k.sqp_ctr_advantage,
        k.sqp_search_query_score,
        -- SCP metrics
        scp.scp_impressions AS scp_impressions,
        scp.scp_clicks AS scp_clicks,
        scp.scp_cart_adds AS scp_cart_adds,
        scp.scp_purchases AS scp_purchases,
        scp.scp_click_rate AS scp_click_rate,
        scp.scp_cart_add_rate AS scp_cart_add_rate,
        scp.scp_purchase_rate AS scp_purchase_rate,
        scp.scp_sales_per_click AS scp_sales_per_click,
        scp.scp_search_traffic_sales AS scp_search_traffic_sales,
        -- PPC metrics
        k.ppc_impressions,
        k.ppc_clicks,
        k.ppc_spend,
        k.ppc_sales,
        k.ppc_purchases,
        k.ppc_match_type_sample,
        k.ppc_campaign_count,
        -- TRUE only when an SP EXACT target exists for this keyword × ASIN.
        k.ppc_kw_norm IS NOT NULL AS ppc_evaluated,
        CASE WHEN coalesce(k.ppc_clicks, 0) = 0 THEN NULL
             ELSE CAST(k.ppc_purchases AS double) / k.ppc_clicks END AS ppc_cvr,
        CASE WHEN coalesce(k.ppc_spend, 0) = 0 THEN NULL ELSE k.ppc_sales / k.ppc_spend END AS ppc_roas,
        CASE WHEN coalesce(k.ppc_sales, 0) = 0 THEN NULL ELSE k.ppc_spend / k.ppc_sales END AS ppc_acos,
        -- Cart-to-purchase (SCP) - prefer SCP-based; falls back NULL otherwise.
        CASE WHEN coalesce(scp.scp_cart_adds, 0) = 0 THEN NULL
             ELSE CAST(scp.scp_purchases AS double) / scp.scp_cart_adds END
            AS cart_to_purchase_rate,
        -- Screenshot enrichment; a missed LEFT JOIN leaves ss.kw_norm NULL.
        ss.kw_norm IS NOT NULL AS screenshot_data_available,
        ss.ss_uploaded_at AS screenshot_uploaded_at,
        ss.ss_total_impressions AS screenshot_total_impressions,
        ss.ss_total_clicks AS screenshot_total_clicks,
        ss.ss_total_click_rate AS screenshot_total_click_rate,
        ss.ss_leader_click_rate AS screenshot_leader_click_rate,
        ss.ss_competitors AS screenshot_competitors
    FROM sqp_ppc AS k
    INNER JOIN entity_asins AS ea ON ea.child_asin = k.k_child_asin
    LEFT JOIN scp ON scp.child_asin = k.k_child_asin
    LEFT JOIN screenshots AS ss ON ss.kw_norm = k.k_kw_norm
),

-- ─── Prescription (locked enum cascade) ─────────────────────────────────────
-- SCALE WARNING: Amazon reports the SQP share/rate columns on a 0-100 scale
-- (verified: asin_impression_share and asin_click_share top out at exactly 100),
-- but every ryg threshold is stored as a fraction (0.15, 0.3, 0.05, ...).
-- Comparing them directly makes `coalesce(sqp_brand_purchase_share, 0) >= 0.15`
-- true for essentially every row, which collapsed the whole prescription
-- cascade onto DEFEND_ORGANIC. The comparisons below therefore divide by 100,
-- while the projected columns stay on Amazon's reported scale so this tool keeps
-- agreeing with analyze_search_query_performance.
--
-- PPC-driven signals are NULL (not false) when the row has no EXACT target
-- (ppc_evaluated = false): "not tested" must not read as "tested and negative".
-- Likewise every signal that reads organic share (proven_winner, cannibalization,
-- defend) is NULL when that share is unknown -- no SQP row, or Amazon left it blank.
-- Treating unknown share as 0 made every PPC-only keyword look "invisible
-- organically" and fired INJECT_INTO_SEO on no evidence.
-- CASE and WHERE treat a NULL condition as false, so the cascade is unchanged.
scored AS (
    SELECT
        f.*,
        CASE WHEN f.ppc_evaluated THEN
            f.cart_to_purchase_rate IS NOT NULL
            AND f.cart_to_purchase_rate < coalesce(t.gm_leak_c2p_r, 0.30)
            AND coalesce(f.ppc_spend, 0) >= coalesce(t.gm_leak_spend_min, 100)
        END AS sig_cart_leak,
        CASE WHEN f.ppc_evaluated THEN
            coalesce(f.ppc_clicks, 0) >= coalesce(t.gm_bleed_clicks_min, 10)
            AND coalesce(f.ppc_sales, 0) <= coalesce(t.gm_bleed_sales_max, 0)
        END AS sig_bleeder,
        CASE WHEN f.ppc_evaluated AND f.sqp_brand_purchase_share IS NOT NULL THEN
            f.ppc_cvr IS NOT NULL
            AND f.ppc_cvr >= coalesce(t.gm_proven_ppc_cvr_g, 0.10)
            AND f.sqp_brand_purchase_share / 100 < coalesce(t.gm_proven_brand_share_r, 0.05)
        END AS sig_proven_winner,
        CASE WHEN f.ppc_evaluated AND f.sqp_brand_purchase_share IS NOT NULL THEN
            f.sqp_brand_purchase_share / 100 >= coalesce(t.gm_cannib_brand_share_g, 0.15)
            AND coalesce(f.ppc_spend, 0) >= coalesce(t.gm_cannib_spend_min, 50)
        END AS sig_cannibalization,
        coalesce(
            f.screenshot_data_available
            AND f.screenshot_leader_click_rate IS NOT NULL
            AND f.screenshot_leader_click_rate < coalesce(t.gm_weak_leader_r, 0.30),
            false
        ) AS sig_weak_leader,
        CASE WHEN f.sqp_brand_purchase_share IS NOT NULL THEN
            f.sqp_brand_purchase_share / 100 >= coalesce(t.gm_defend_share_g, 0.15)
        END AS sig_defend
    FROM fused AS f
    CROSS JOIN thresholds AS t
),

prescribed AS (
    SELECT
        s.*,
        CASE
            WHEN s.sig_cart_leak       THEN 'FIX_CART_LEAK_CUT_PPC'
            WHEN s.sig_bleeder         THEN 'NEGATIVE_EXACT'
            WHEN s.sig_proven_winner   THEN 'INJECT_INTO_SEO'
            WHEN s.sig_cannibalization THEN 'DEFEND_ORGANIC'
            WHEN s.sig_weak_leader     THEN 'DISPLACE_WEAK_LEADER'
            WHEN s.sig_defend          THEN 'DEFEND_ORGANIC'
            ELSE 'EVALUATE_OR_SKIP'
        END AS prescription,
        -- Seller Central deep link for manual screenshot upload
        concat(
            'https://sellercentral.amazon.com/brand-analytics/dashboard/query-detail?view-id=query-detail-asin-view',
            '&asin=', coalesce(s.child_asin, ''),
            '&search-term-freeform=', coalesce(s.kw_norm, ''),
            '&reporting-range=weekly',
            '&country-id=', {{marketplace_code_upper_literal}}
        ) AS seller_central_query_detail_url,
        crg.asins AS competitor_registry_asins
    FROM scored AS s
    LEFT JOIN competitor_registry_grouped AS crg ON crg.crg_child_asin = s.child_asin
),

focus_filtered AS (
    SELECT *
    FROM prescribed
    WHERE CASE
        WHEN {{focus_literal}} = 'cart_leak'       THEN prescription = 'FIX_CART_LEAK_CUT_PPC'
        WHEN {{focus_literal}} = 'cannibalization' THEN prescription = 'DEFEND_ORGANIC' AND sig_cannibalization
        WHEN {{focus_literal}} = 'weak_leader'     THEN prescription = 'DISPLACE_WEAK_LEADER'
        WHEN {{focus_literal}} = 'defend'          THEN prescription = 'DEFEND_ORGANIC' AND sig_defend
        ELSE true
    END
),

-- ─── Intent enrichment for group_by: intent ──────────────────────────────────
intent_enriched AS (
    SELECT
        f.*,
        coalesce(ti.primary_intent_id, '__UNCLASSIFIED__') AS intent_id,
        ti.primary_intent_label AS intent_label
    FROM focus_filtered AS f
    LEFT JOIN term_intents AS ti
        ON ti.company_id = {{company_id}}
       AND ti.term_norm = f.kw_norm
),

-- ─── Group-level aggregation ─────────────────────────────────────────────────
aggregated AS (
    SELECT
        {{group_by_select_clause}},
        count(*) AS row_count,
        count(DISTINCT e.kw_norm) AS keyword_count,
        count(DISTINCT e.child_asin) AS asin_count,
        -- Prescription distribution
        count_if(e.prescription = 'FIX_CART_LEAK_CUT_PPC') AS n_fix_cart_leak,
        count_if(e.prescription = 'NEGATIVE_EXACT') AS n_negative_exact,
        count_if(e.prescription = 'INJECT_INTO_SEO') AS n_inject_into_seo,
        count_if(e.prescription = 'DEFEND_ORGANIC') AS n_defend_organic,
        count_if(e.prescription = 'DISPLACE_WEAK_LEADER') AS n_displace_weak_leader,
        count_if(e.prescription = 'EVALUATE_OR_SKIP') AS n_evaluate_or_skip,
        -- Signal counts (a NULL signal is not counted)
        count_if(e.sig_cart_leak) AS n_sig_cart_leak,
        count_if(e.sig_bleeder) AS n_sig_bleeder,
        count_if(e.sig_proven_winner) AS n_sig_proven_winner,
        count_if(e.sig_cannibalization) AS n_sig_cannibalization,
        count_if(e.sig_weak_leader) AS n_sig_weak_leader,
        count_if(e.sig_defend) AS n_sig_defend,
        -- Averaged KPIs (mean over detail rows in each bucket). avg() skips
        -- NULLs, so a bucket with no PPC attribution yields NULL, not 0.
        avg(e.sqp_impression_share) AS avg_sqp_impression_share,
        avg(e.sqp_click_share) AS avg_sqp_click_share,
        avg(e.sqp_brand_purchase_share) AS avg_sqp_brand_purchase_share,
        avg(e.sqp_market_purchase_rate) AS avg_sqp_market_purchase_rate,
        avg(e.ppc_cvr) AS avg_ppc_cvr,
        avg(e.ppc_roas) AS avg_ppc_roas,
        avg(e.cart_to_purchase_rate) AS avg_cart_to_purchase_rate,
        -- Summed spend / volume over rows with an EXACT target. sum() skips NULLs and
        -- returns NULL when every row is NULL, so a bucket with no PPC-evaluated row
        -- reports NULL ("not evaluated"), not 0.
        sum(e.ppc_spend) AS total_ppc_spend,
        sum(e.ppc_sales) AS total_ppc_sales,
        sum(e.ppc_clicks) AS total_ppc_clicks,
        count_if(e.ppc_evaluated) AS n_ppc_evaluated
    FROM intent_enriched AS e
    GROUP BY {{group_by_clause}}
)

SELECT
    *,
    -- Run-level PPC match stats; register.ts lifts them into the header.
    (SELECT ppc_exact_keywords FROM ppc_match_stats) AS _ppc_exact_keywords,
    (SELECT ppc_exact_keywords_in_sqp FROM ppc_match_stats) AS _ppc_exact_keywords_in_sqp
FROM aggregated
-- row_count is an explicit tiebreaker for buckets with no PPC-evaluated rows
-- (total_ppc_spend NULL); the group keys make the order of full ties stable.
ORDER BY coalesce(total_ppc_spend, 0) DESC, row_count DESC, {{group_by_order_clause}}
LIMIT {{limit_top_n}}
