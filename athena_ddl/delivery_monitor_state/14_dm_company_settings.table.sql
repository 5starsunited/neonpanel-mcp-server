-- Delivery Monitor: dm_company_settings (formerly ClickHouse analytics.dm_company_settings). Written by: MCP.
-- Append-only: a write INSERTs a row with a newer `version`. The current row of a business key
-- (company_id) is the one with the highest version. See dm_company_settings_current.
-- 0/1 flags stay bigint, as in ClickHouse.
CREATE TABLE IF NOT EXISTS delivery_monitor_iceberg.dm_company_settings (
  company_id         bigint,
  max_tracked_asins  bigint,
  is_active          bigint,
  updated_at         timestamp,
  updated_by         string,
  reason             string,
  version            timestamp
)
LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/dm_company_settings/'
TBLPROPERTIES (
  'table_type' = 'ICEBERG',
  'format' = 'parquet',
  'write_compression' = 'zstd'
)
