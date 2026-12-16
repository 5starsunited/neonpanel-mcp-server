-- List saved analytics watchlists (Athena).
--
-- Source: the ba_analytics_watchlist Iceberg state table, reduced to the latest
-- version per (company_id, marketplace_id, lower(watchlist_name)) by
-- watchlist_source_sql. Inactive keys are kept there so include_inactive can
-- still surface deactivated rows; active_filter_sql drops them otherwise.
--
-- marketplace_id holds the canonical Amazon marketplace id; `marketplace` is
-- republished as the country code the tool contract has always returned.
-- Flags and timestamps keep the shape the ClickHouse implementation published.
SELECT
  w.company_id AS company_id,
  coalesce(nullif(mk.country_code, ''), w.marketplace_id) AS marketplace,
  w.marketplace_id AS marketplace_id,
  w.watchlist_name AS watchlist_name,
  w.grain AS grain,
  CAST(w.entity_ids AS JSON) AS entity_ids,
  w.cadence AS cadence,
  w.focus AS focus,
  w.owner AS owner,
  format_datetime(w.last_run_at, 'yyyy-MM-dd HH:mm:ss.SSS') AS last_run_at,
  CAST(w.is_active AS integer) AS is_active,
  format_datetime(w.created_at, 'yyyy-MM-dd HH:mm:ss.SSS') AS created_at,
  format_datetime(w.updated_at, 'yyyy-MM-dd HH:mm:ss.SSS') AS updated_at,
  w.created_by AS created_by,
  w.updated_by AS updated_by,
  w.notes AS notes
FROM {{watchlist_source_sql}} AS w
LEFT JOIN lh_marts.ba_marketplaces AS mk
  ON mk.marketplace_id = w.marketplace_id
WHERE ({{marketplace_filter_sql}})
  AND ({{watchlist_name_filter_sql}})
  AND ({{grain_filter_sql}})
  AND ({{cadence_filter_sql}})
  AND ({{focus_filter_sql}})
  AND ({{owner_filter_sql}})
  AND ({{active_filter_sql}})
ORDER BY w.company_id, w.marketplace_id, w.watchlist_name
LIMIT {{limit_top_n}}
