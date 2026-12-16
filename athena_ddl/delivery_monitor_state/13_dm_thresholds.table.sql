-- Delivery Monitor: dm_thresholds (formerly ClickHouse analytics.dm_thresholds). Written by: MCP.
-- Append-only: a write INSERTs a row with a newer `version`. The current row of a business key
-- (company_id, threshold_key) is the one with the highest version. See dm_thresholds_current.
-- 0/1 flags stay bigint, as in ClickHouse.
CREATE TABLE IF NOT EXISTS delivery_monitor_iceberg.dm_thresholds (
  company_id     bigint,
  threshold_key  string,
  signal         string,
  value          double,
  is_active      bigint,
  updated_at     timestamp,
  updated_by     string,
  reason         string,
  version        timestamp
)
LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/dm_thresholds/'
TBLPROPERTIES (
  'table_type' = 'ICEBERG',
  'format' = 'parquet',
  'write_compression' = 'zstd'
)
