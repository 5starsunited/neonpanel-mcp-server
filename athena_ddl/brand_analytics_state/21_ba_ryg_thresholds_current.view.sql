-- Current state of ba_ryg_thresholds: the latest version per business key, tombstones dropped
-- (what ClickHouse etl.<table>_current returned). The MCP renders the same SQL inline
-- (latestStateSql in _state.ts), so it does not depend on this view; it is for people and BI.
CREATE OR REPLACE VIEW brand_analytics_iceberg.ba_ryg_thresholds_current AS
SELECT company_id, user_id, tool, signal_group, metric, color, threshold_value, signal_code, signal_description, is_active, version, updated_at
FROM (
  SELECT company_id, user_id, tool, signal_group, metric, color, threshold_value, signal_code, signal_description, is_active, version, updated_at,
    row_number() OVER (PARTITION BY coalesce(company_id, 0), tool, signal_group, metric, color ORDER BY version DESC) AS state_rn
  FROM brand_analytics_iceberg.ba_ryg_thresholds
) AS versions
WHERE state_rn = 1 AND is_active
