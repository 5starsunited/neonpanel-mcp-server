-- Current state of ba_analytics_watchlist: the latest version per business key, tombstones dropped
-- (what ClickHouse etl.<table>_current returned). The MCP renders the same SQL inline
-- (latestStateSql in _state.ts), so it does not depend on this view; it is for people and BI.
CREATE OR REPLACE VIEW brand_analytics_iceberg.ba_analytics_watchlist_current AS
SELECT company_id, marketplace_id, watchlist_name, grain, entity_ids, cadence, focus, owner, last_run_at, is_active, created_at, updated_at, created_by, updated_by, notes, version
FROM (
  SELECT company_id, marketplace_id, watchlist_name, grain, entity_ids, cadence, focus, owner, last_run_at, is_active, created_at, updated_at, created_by, updated_by, notes, version,
    row_number() OVER (PARTITION BY company_id, marketplace_id, lower(watchlist_name) ORDER BY version DESC) AS state_rn
  FROM brand_analytics_iceberg.ba_analytics_watchlist
) AS versions
WHERE state_rn = 1 AND is_active
