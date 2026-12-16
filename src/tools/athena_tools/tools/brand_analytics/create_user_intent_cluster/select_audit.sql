-- Read the pending audit row for a clustering run so it can be re-appended as
-- 'completed'. ba_intent_cluster_audit is append-only and versioned, so
-- finalizing is an INSERT of a newer version rather than an UPDATE.
-- audit_source_sql is the latest active version for (company_id, id).
SELECT
  a.id AS id,
  a.company_id AS company_id,
  a.operation_type AS operation_type,
  a.status AS status,
  a.input_search_terms_count AS input_search_terms_count,
  a.output_intents_count AS output_intents_count,
  a.output_mapping AS output_mapping,
  a.llm_model AS llm_model,
  a.llm_input_tokens AS llm_input_tokens,
  a.llm_output_tokens AS llm_output_tokens,
  format_datetime(a.created_at, 'yyyy-MM-dd HH:mm:ss.SSS') AS created_at,
  a.created_by AS created_by
FROM {{audit_source_sql}} AS a
