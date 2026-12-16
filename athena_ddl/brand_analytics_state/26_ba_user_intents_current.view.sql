-- Current state of ba_user_intents: the latest version per business key, tombstones dropped
-- (what ClickHouse etl.<table>_current returned). The MCP renders the same SQL inline
-- (latestStateSql in _state.ts), so it does not depend on this view; it is for people and BI.
CREATE OR REPLACE VIEW brand_analytics_iceberg.ba_user_intents_current AS
SELECT id, company_id, intent_id, intent_name, customer_need, status, search_term_count, source, clustering_run_id, created_at, created_by, is_active, version
FROM (
  SELECT id, company_id, intent_id, intent_name, customer_need, status, search_term_count, source, clustering_run_id, created_at, created_by, is_active, version,
    row_number() OVER (PARTITION BY company_id, intent_id ORDER BY version DESC) AS state_rn
  FROM brand_analytics_iceberg.ba_user_intents
) AS versions
WHERE state_rn = 1 AND is_active
