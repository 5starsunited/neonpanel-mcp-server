-- Current state of ba_intent_cluster_audit: the latest version per business key, tombstones dropped
-- (what ClickHouse etl.<table>_current returned). The MCP renders the same SQL inline
-- (latestStateSql in _state.ts), so it does not depend on this view; it is for people and BI.
CREATE OR REPLACE VIEW brand_analytics_iceberg.ba_intent_cluster_audit_current AS
SELECT id, company_id, operation_type, status, input_search_terms_count, output_intents_count, output_mapping, llm_model, llm_input_tokens, llm_output_tokens, created_at, created_by, is_active, version
FROM (
  SELECT id, company_id, operation_type, status, input_search_terms_count, output_intents_count, output_mapping, llm_model, llm_input_tokens, llm_output_tokens, created_at, created_by, is_active, version,
    row_number() OVER (PARTITION BY company_id, id ORDER BY version DESC) AS state_rn
  FROM brand_analytics_iceberg.ba_intent_cluster_audit
) AS versions
WHERE state_rn = 1 AND is_active
