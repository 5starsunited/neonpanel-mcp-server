-- Delivery Monitor: dm_regions (formerly ClickHouse analytics.dm_regions). Written by: MCP, worker (location_code cache).
-- Append-only: a write INSERTs a row with a newer `version`. The current row of a business key
-- (company_id, region_code) is the one with the highest version. See dm_regions_current.
-- 0/1 flags stay bigint, as in ClickHouse.
CREATE TABLE IF NOT EXISTS delivery_monitor_iceberg.dm_regions (
  company_id           bigint,
  region_code          string,
  marketplace_id       string,
  zip                  string,
  location_code        bigint,
  location_coordinate  string,
  language_code        string,
  timezone             string,
  capture_time         string,
  is_active            bigint,
  speed                string,
  updated_at           timestamp,
  updated_by           string,
  reason               string,
  version              timestamp
)
LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/dm_regions/'
TBLPROPERTIES (
  'table_type' = 'ICEBERG',
  'format' = 'parquet',
  'write_compression' = 'zstd'
)
