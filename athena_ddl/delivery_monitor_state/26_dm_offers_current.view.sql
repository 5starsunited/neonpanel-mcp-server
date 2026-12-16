-- Current rows of dm_offers: latest inserted_at per (capture_date, location_code, asin, task_id, offer_rank).
-- Same as ClickHouse etl.dm_offers_current / analytics.dm_offers FINAL.
CREATE OR REPLACE VIEW delivery_monitor_iceberg.dm_offers_current AS
SELECT task_id, marketplace_id, asin, location_code, capture_date, offer_rank, is_main_offer, seller_name, condition, price, currency, delivery_date, fastest_date_from, fastest_date_to, delivery_message, delivery_message_raw, fastest_delivery_message_raw, delivery_price, is_prime_eligible, inserted_at
FROM (
  SELECT *, row_number() OVER (PARTITION BY capture_date, location_code, asin, task_id, offer_rank ORDER BY inserted_at DESC) AS state_rn
  FROM delivery_monitor_iceberg.dm_offers
) AS versions
WHERE state_rn = 1
