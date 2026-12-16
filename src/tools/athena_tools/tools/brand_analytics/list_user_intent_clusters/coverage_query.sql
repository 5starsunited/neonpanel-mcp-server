-- For a list of (already lower-cased + de-duplicated) search terms, return
-- the (term, intent_id) pairs mapped for this company. Caller diffs against the
-- input to compute uncovered terms. mappings_source_sql is the latest active
-- version of the ba_search_term_to_intent state for the company.
SELECT
  lower(m.search_term) AS search_term,
  m.intent_id AS intent_id,
  max(m.confidence) AS confidence
FROM {{mappings_source_sql}} AS m
WHERE lower(m.search_term) IN ({{terms_in_list_sql}})
GROUP BY lower(m.search_term), m.intent_id
