-- Current state of ba_sqp_query_details_uploads: the latest version per business key, tombstones dropped
-- (what ClickHouse etl.<table>_current returned). The MCP renders the same SQL inline
-- (latestStateSql in _state.ts), so it does not depend on this view; it is for people and BI.
CREATE OR REPLACE VIEW brand_analytics_iceberg.ba_sqp_query_details_uploads_current AS
SELECT company_id, marketplace_id, keyword, period_start, period_end, total_impressions, total_clicks, total_click_rate, competitors_json, uploaded_by, uploaded_at, source_screenshot_s3_uri, raw_extracted_json, is_active, version
FROM (
  SELECT company_id, marketplace_id, keyword, period_start, period_end, total_impressions, total_clicks, total_click_rate, competitors_json, uploaded_by, uploaded_at, source_screenshot_s3_uri, raw_extracted_json, is_active, version,
    row_number() OVER (PARTITION BY company_id, marketplace_id, lower(keyword), period_start ORDER BY version DESC) AS state_rn
  FROM brand_analytics_iceberg.ba_sqp_query_details_uploads
) AS versions
WHERE state_rn = 1 AND is_active
