-- Current state of ba_competitor_asins: the latest version per business key, tombstones dropped
-- (what ClickHouse etl.<table>_current returned). The MCP renders the same SQL inline
-- (latestStateSql in _state.ts), so it does not depend on this view; it is for people and BI.
CREATE OR REPLACE VIEW brand_analytics_iceberg.ba_competitor_asins_current AS
SELECT company_id, marketplace_id, competitor_asin, competitor_brand, competitor_label, against_my_asin, against_my_product_family, priority, added_by, added_at, is_active, version
FROM (
  SELECT company_id, marketplace_id, competitor_asin, competitor_brand, competitor_label, against_my_asin, against_my_product_family, priority, added_by, added_at, is_active, version,
    row_number() OVER (PARTITION BY company_id, marketplace_id, competitor_asin, against_my_asin, against_my_product_family ORDER BY version DESC) AS state_rn
  FROM brand_analytics_iceberg.ba_competitor_asins
) AS versions
WHERE state_rn = 1 AND is_active
