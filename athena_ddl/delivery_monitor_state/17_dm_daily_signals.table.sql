-- Delivery Monitor: dm_daily_signals (formerly ClickHouse analytics.dm_daily_signals). Written by: worker.
-- Append-only: a write INSERTs a row with a newer `version`. The current row of a business key
-- (company_id, asin, region_code, capture_date) is the one with the highest version. See dm_daily_signals_current.
-- 0/1 flags stay bigint, as in ClickHouse.
CREATE TABLE IF NOT EXISTS delivery_monitor_iceberg.dm_daily_signals (
  company_id                    bigint,
  marketplace_id                string,
  asin                          string,
  parent_asin                   string,
  product_family                string,
  brand                         string,
  priority                      bigint,
  region_code                   string,
  zip                           string,
  capture_date                  date,
  captured_at                   timestamp,
  tier                          string,
  tier_rank                     bigint,
  signal                        string,
  days_to_delivery_fastest      bigint,
  days_to_delivery_standard     bigint,
  delivery_message              string,
  delivery_message_raw          string,
  fastest_delivery_message_raw  string,
  delivery_price                double,
  buybox_seller                 string,
  is_expected_seller            bigint,
  buybox_price                  double,
  offer_count                   bigint,
  used_offer_count              bigint,
  prev_signal                   string,
  prev_tier                     string,
  signal_changed                bigint,
  trend                         string,
  days_in_current_signal        bigint,
  best_tier_7d                  string,
  worst_tier_7d                 string,
  snapshot_task_id              string,
  run_id                        string,
  check_url                     string,
  parse_confidence              double,
  cost_usd                      double,
  built_at                      timestamp,
  version                       timestamp
)
LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/dm_daily_signals/'
TBLPROPERTIES (
  'table_type' = 'ICEBERG',
  'format' = 'parquet',
  'write_compression' = 'zstd'
)
