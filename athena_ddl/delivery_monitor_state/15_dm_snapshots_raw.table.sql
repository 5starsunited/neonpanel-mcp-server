-- Delivery Monitor: dm_snapshots_raw (formerly ClickHouse analytics.dm_snapshots_raw). Written by: worker, MCP (ad-hoc checks).
-- Append-only: a write INSERTs a row with a newer `version`. The current row of a business key
-- (capture_date, location_code, asin, task_id) is the one with the highest version. See dm_snapshots_raw_current.
-- 0/1 flags stay bigint, as in ClickHouse.
CREATE TABLE IF NOT EXISTS delivery_monitor_iceberg.dm_snapshots_raw (
  task_id                  string,
  run_id                   string,
  is_adhoc                 bigint,
  requested_by_company_id  bigint,
  marketplace_id           string,
  asin                     string,
  location_code            bigint,
  zip                      string,
  capture_date             date,
  attempt                  bigint,
  status                   string,
  status_code              bigint,
  status_message           string,
  posted_at                timestamp,
  completed_at             timestamp,
  captured_at              timestamp,
  cost_usd                 double,
  speed                    string,
  check_url                string,
  response_json            string,
  version                  timestamp
)
LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/dm_snapshots_raw/'
TBLPROPERTIES (
  'table_type' = 'ICEBERG',
  'format' = 'parquet',
  'write_compression' = 'zstd'
)
