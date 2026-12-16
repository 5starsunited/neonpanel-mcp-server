-- Current rows of dm_daily_signals: latest version per (company_id, asin, region_code, capture_date).
-- Same as ClickHouse etl.dm_daily_signals_current / analytics.dm_daily_signals FINAL.
CREATE OR REPLACE VIEW delivery_monitor_iceberg.dm_daily_signals_current AS
SELECT company_id, marketplace_id, asin, parent_asin, product_family, brand, priority, region_code, zip, capture_date, captured_at, tier, tier_rank, signal, days_to_delivery_fastest, days_to_delivery_standard, delivery_message, delivery_message_raw, fastest_delivery_message_raw, delivery_price, buybox_seller, is_expected_seller, buybox_price, offer_count, used_offer_count, prev_signal, prev_tier, signal_changed, trend, days_in_current_signal, best_tier_7d, worst_tier_7d, snapshot_task_id, run_id, check_url, parse_confidence, cost_usd, built_at, version
FROM (
  SELECT *, row_number() OVER (PARTITION BY company_id, asin, region_code, capture_date ORDER BY version DESC) AS state_rn
  FROM delivery_monitor_iceberg.dm_daily_signals
) AS versions
WHERE state_rn = 1
