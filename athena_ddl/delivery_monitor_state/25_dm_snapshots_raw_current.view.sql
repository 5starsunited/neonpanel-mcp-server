-- Current rows of dm_snapshots_raw: latest version per (capture_date, location_code, asin, task_id).
-- Same as ClickHouse etl.dm_snapshots_raw_current / analytics.dm_snapshots_raw FINAL.
CREATE OR REPLACE VIEW delivery_monitor_iceberg.dm_snapshots_raw_current AS
SELECT task_id, run_id, is_adhoc, requested_by_company_id, marketplace_id, asin, location_code, zip, capture_date, attempt, status, status_code, status_message, posted_at, completed_at, captured_at, cost_usd, speed, check_url, response_json, version
FROM (
  SELECT *, row_number() OVER (PARTITION BY capture_date, location_code, asin, task_id ORDER BY version DESC) AS state_rn
  FROM delivery_monitor_iceberg.dm_snapshots_raw
) AS versions
WHERE state_rn = 1
