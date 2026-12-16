-- Uniqueness pre-check: does (company_id, intent_id) already exist (and is not archived)?
-- intents_source_sql is the latest active version of ba_user_intents for the company and intent.
SELECT count(*) AS existing_count
FROM {{intents_source_sql}} AS ui
WHERE ui.status <> 'archived'
