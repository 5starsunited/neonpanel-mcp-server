-- Current state of ba_tracked_search_terms: the latest version per business key, tombstones dropped
-- (what ClickHouse etl.<table>_current returned). The MCP renders the same SQL inline
-- (latestStateSql in _state.ts), so it does not depend on this view; it is for people and BI.
CREATE OR REPLACE VIEW brand_analytics_iceberg.ba_tracked_search_terms_current AS
SELECT company_id, marketplace_id, asin, parent_asin, product_family, keyword, priority, intent, added_by, added_at, is_active, notes, version
FROM (
  SELECT company_id, marketplace_id, asin, parent_asin, product_family, keyword, priority, intent, added_by, added_at, is_active, notes, version,
    row_number() OVER (PARTITION BY company_id, marketplace_id, keyword, asin, parent_asin, product_family ORDER BY version DESC) AS state_rn
  FROM brand_analytics_iceberg.ba_tracked_search_terms
) AS versions
WHERE state_rn = 1 AND is_active
