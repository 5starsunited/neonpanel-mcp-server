-- Current state of ba_search_term_to_intent: the latest version per business key, tombstones dropped
-- (what ClickHouse etl.<table>_current returned). The MCP renders the same SQL inline
-- (latestStateSql in _state.ts), so it does not depend on this view; it is for people and BI.
CREATE OR REPLACE VIEW brand_analytics_iceberg.ba_search_term_to_intent_current AS
SELECT id, company_id, search_term, intent_id, confidence, contribution_pct, source, created_at, created_by, is_active, version
FROM (
  SELECT id, company_id, search_term, intent_id, confidence, contribution_pct, source, created_at, created_by, is_active, version,
    row_number() OVER (PARTITION BY company_id, lower(search_term), intent_id ORDER BY version DESC) AS state_rn
  FROM brand_analytics_iceberg.ba_search_term_to_intent
) AS versions
WHERE state_rn = 1 AND is_active
