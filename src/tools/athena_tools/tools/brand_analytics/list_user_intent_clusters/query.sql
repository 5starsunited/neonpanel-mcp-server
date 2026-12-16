-- List intents for a company with rolled-up search-term metrics (Athena).
--
-- intents_source_sql / mappings_source_sql are the latest active versions of
-- the ba_user_intents and ba_search_term_to_intent Iceberg state tables for the
-- company (see latestStateSql in _state.ts).
WITH mapping_stats AS (
  SELECT
    m.intent_id AS intent_id,
    count(*) AS mapped_term_count,
    avg(m.confidence) AS avg_confidence
  FROM {{mappings_source_sql}} AS m
  GROUP BY m.intent_id
),
joined AS (
  SELECT
    li.id AS id,
    li.company_id AS company_id,
    li.intent_id AS intent_id,
    li.intent_name AS intent_name,
    li.customer_need AS customer_need,
    li.status AS status,
    li.source AS source,
    li.clustering_run_id AS clustering_run_id,
    coalesce(nullif(ms.mapped_term_count, 0), li.search_term_count) AS search_term_count,
    ms.avg_confidence AS avg_confidence,
    li.created_at AS created_at,
    li.created_by AS created_by
  FROM {{intents_source_sql}} AS li
  LEFT JOIN mapping_stats AS ms ON ms.intent_id = li.intent_id
  WHERE ({{status_filter_sql}})
    AND ({{intent_ids_filter_sql}})
)
SELECT
  id,
  company_id,
  intent_id,
  intent_name,
  customer_need,
  status,
  source,
  clustering_run_id,
  search_term_count,
  avg_confidence,
  format_datetime(created_at, 'yyyy-MM-dd HH:mm:ss.SSS') AS created_at,
  created_by,
  count(*) OVER () AS total_count
FROM joined
ORDER BY joined.created_at DESC, intent_id ASC
OFFSET {{offset}}
LIMIT {{limit_top_n}}
