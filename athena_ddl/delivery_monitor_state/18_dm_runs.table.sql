-- Delivery Monitor: dm_runs (formerly ClickHouse analytics.dm_runs). Written by: worker.
-- Append-only: a write INSERTs a row with a newer `version`. The current row of a business key
-- (capture_date, region_code, location_code, run_id) is the one with the highest version. See dm_runs_current.
-- 0/1 flags stay bigint, as in ClickHouse.
CREATE TABLE IF NOT EXISTS delivery_monitor_iceberg.dm_runs (
  run_id              string,
  region_code         string,
  marketplace_id      string,
  location_code       bigint,
  zip                 string,
  timezone            string,
  capture_date        date,
  scheduled_for       timestamp,
  started_at          timestamp,
  finished_at         timestamp,
  status              string,
  company_ids         array<bigint>,
  tasks_posted        bigint,
  tasks_completed     bigint,
  tasks_failed        bigint,
  tasks_unknown       bigint,
  median_latency_sec  double,
  cost_usd            double,
  notes               string,
  version             timestamp
)
LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/dm_runs/'
TBLPROPERTIES (
  'table_type' = 'ICEBERG',
  'format' = 'parquet',
  'write_compression' = 'zstd'
)
