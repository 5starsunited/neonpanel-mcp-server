-- Delivery Monitor: dm_offers (formerly ClickHouse analytics.dm_offers). Written by: worker, MCP (ad-hoc checks).
-- Append-only: a write INSERTs a row with a newer `inserted_at`. The current row of a business key
-- (capture_date, location_code, asin, task_id, offer_rank) is the one with the highest inserted_at. See dm_offers_current.
-- 0/1 flags stay bigint, as in ClickHouse.
CREATE TABLE IF NOT EXISTS delivery_monitor_iceberg.dm_offers (
  task_id                       string,
  marketplace_id                string,
  asin                          string,
  location_code                 bigint,
  capture_date                  date,
  offer_rank                    bigint,
  is_main_offer                 bigint,
  seller_name                   string,
  condition                     string,
  price                         double,
  currency                      string,
  delivery_date                 date,
  fastest_date_from             timestamp,
  fastest_date_to               timestamp,
  delivery_message              string,
  delivery_message_raw          string,
  fastest_delivery_message_raw  string,
  delivery_price                double,
  is_prime_eligible             bigint,
  inserted_at                   timestamp
)
LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/dm_offers/'
TBLPROPERTIES (
  'table_type' = 'ICEBERG',
  'format' = 'parquet',
  'write_compression' = 'zstd'
)
