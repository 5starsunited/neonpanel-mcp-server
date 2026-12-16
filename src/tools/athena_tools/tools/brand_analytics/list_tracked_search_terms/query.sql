-- List tracked search terms for the given company scope (Athena).
--
-- Source: the ba_tracked_search_terms Iceberg state table, reduced to the
-- latest version per (company_id, marketplace_id, keyword, asin, parent_asin,
-- product_family) by tracked_source_sql. Inactive keys are kept there so
-- include_inactive can still surface deactivated rows.
--
-- marketplace_id holds the canonical Amazon marketplace id; `marketplace` is
-- republished as the country code the tool contract has always returned.
-- Flags, timestamps and the empty intent defaults keep the shape the ClickHouse
-- implementation published.
WITH {{term_intents_cte_sql}}
SELECT
  r.company_id AS company_id,
  coalesce(nullif(mk.country_code, ''), r.marketplace_id) AS marketplace,
  r.marketplace_id AS marketplace_id,
  r.asin AS asin,
  r.parent_asin AS parent_asin,
  r.product_family AS product_family,
  r.keyword AS keyword,
  r.priority AS priority,
  r.intent AS intent,
  r.added_by AS added_by,
  format_datetime(r.added_at, 'yyyy-MM-dd HH:mm:ss.SSS') AS added_at,
  CAST(r.is_active AS integer) AS is_active,
  r.notes AS notes,
  CAST(coalesce(ti.intent_ids, CAST(ARRAY[] AS ARRAY(varchar))) AS JSON) AS intent_ids,
  coalesce(ti.primary_intent_id, '') AS primary_intent_id,
  coalesce(ti.primary_intent_label, '') AS primary_intent_label
FROM {{tracked_source_sql}} AS r
LEFT JOIN term_intents AS ti
  ON ti.company_id = r.company_id
 AND ti.term_norm = lower(r.keyword)
LEFT JOIN lh_marts.ba_marketplaces AS mk
  ON mk.marketplace_id = r.marketplace_id
WHERE ({{marketplace_filter_sql}})
  AND ({{asin_filter_sql}})
  AND ({{parent_asin_filter_sql}})
  AND ({{product_family_filter_sql}})
  AND ({{keyword_filter_sql}})
  AND ({{intent_filter_sql}})
  AND ({{intent_terms_filter_sql}})
  AND ({{active_filter_sql}})
ORDER BY
  r.company_id,
  r.marketplace_id,
  -- priority 0 means "unset" (the write tools store 0, not NULL); sort it last.
  r.priority = 0,
  r.priority,
  r.keyword
LIMIT {{limit_top_n}}
