-- Read one saved analytics watchlist (Athena).
--
-- watchlist_source_sql is the latest active version of the ba_analytics_watchlist
-- Iceberg state for (company_id, marketplace_id, lower(watchlist_name)).
--
-- Every state column is projected because bumping last_run_at re-appends the
-- whole row: the table is append-only, so any unprojected column would be lost
-- on the next write.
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
LIMIT 1
