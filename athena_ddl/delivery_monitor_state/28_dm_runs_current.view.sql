-- Current rows of dm_runs: latest version per (capture_date, region_code, location_code, run_id).
-- Same as ClickHouse etl.dm_runs_current / analytics.dm_runs FINAL.
CREATE OR REPLACE VIEW delivery_monitor_iceberg.dm_runs_current AS
SELECT run_id, region_code, marketplace_id, location_code, zip, timezone, capture_date, scheduled_for, started_at, finished_at, status, company_ids, tasks_posted, tasks_completed, tasks_failed, tasks_unknown, median_latency_sec, cost_usd, notes, version
FROM (
  SELECT *, row_number() OVER (PARTITION BY capture_date, region_code, location_code, run_id ORDER BY version DESC) AS state_rn
  FROM delivery_monitor_iceberg.dm_runs
) AS versions
WHERE state_rn = 1
