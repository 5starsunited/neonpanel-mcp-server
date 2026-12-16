-- Delivery Monitor: dm_tracked_asins (formerly ClickHouse analytics.dm_tracked_asins). Written by: MCP.
-- Append-only: a write INSERTs a row with a newer `version`. The current row of a business key
-- (company_id, marketplace_id, asin) is the one with the highest version. See dm_tracked_asins_current.
-- 0/1 flags stay bigint, as in ClickHouse.
CREATE TABLE IF NOT EXISTS delivery_monitor_iceberg.dm_tracked_asins (
  company_id       bigint,
  marketplace_id   string,
  asin             string,
  parent_asin      string,
  product_family   string,
  brand            string,
  priority         bigint,
  expected_seller  string,
  region_codes     array<string>,
  tags             array<string>,
  notes            string,
  is_active        bigint,
  created_at       timestamp,
  updated_at       timestamp,
  updated_by       string,
  reason           string,
  version          timestamp
)
LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/dm_tracked_asins/'
TBLPROPERTIES (
  'table_type' = 'ICEBERG',
  'format' = 'parquet',
  'write_compression' = 'zstd'
)
