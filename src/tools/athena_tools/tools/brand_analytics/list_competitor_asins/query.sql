-- List competitor ASINs for the given company scope (Athena).
--
-- Source: the ba_competitor_asins Iceberg state table, reduced to the latest
-- version per (company_id, marketplace_id, competitor_asin, against_my_asin,
-- against_my_product_family) by competitors_source_sql. Inactive keys are kept
-- there so include_inactive can still surface deactivated rows.
--
-- marketplace_id holds the canonical Amazon marketplace id; `marketplace` is
-- republished as the country code the tool contract has always returned.
-- Flags and timestamps keep the shape the ClickHouse implementation published.
SELECT
  competitors.company_id AS company_id,
  coalesce(nullif(marketplace.country_code, ''), competitors.marketplace_id) AS marketplace,
  competitors.marketplace_id AS marketplace_id,
  competitors.competitor_asin AS competitor_asin,
  competitors.competitor_brand AS competitor_brand,
  competitors.competitor_label AS competitor_label,
  competitors.against_my_asin AS against_my_asin,
  competitors.against_my_product_family AS against_my_product_family,
  competitors.priority AS priority,
  competitors.added_by AS added_by,
  format_datetime(competitors.added_at, 'yyyy-MM-dd HH:mm:ss.SSS') AS added_at,
  CAST(competitors.is_active AS integer) AS is_active
FROM {{competitors_source_sql}} AS competitors
LEFT JOIN lh_marts.ba_marketplaces AS marketplace
  ON marketplace.marketplace_id = competitors.marketplace_id
WHERE ({{marketplace_filter_sql}})
  AND ({{against_my_asin_filter_sql}})
  AND ({{against_my_product_family_filter_sql}})
  AND ({{competitor_asin_filter_sql}})
  AND ({{active_filter_sql}})
ORDER BY
  competitors.company_id,
  competitors.marketplace_id,
  -- priority 0 means "unset" (the write tools store 0, not NULL); sort it last.
  competitors.priority = 0,
  competitors.priority,
  competitors.competitor_asin
LIMIT {{limit_top_n}}
