-- ASIN rollup across regions (one row per company, marketplace, asin, capture_date).
-- Port of ClickHouse etl.dm_asin_daily_rollup (migration 0109).
-- severity = min(100, max tier weight + 10 * (n_red - 1)+ + 2 * min(days_in_red, 10)).
CREATE OR REPLACE VIEW delivery_monitor_iceberg.dm_asin_daily_rollup AS
WITH s AS (
  SELECT *,
    CASE tier WHEN 'ONE_DAY' THEN 5 WHEN 'TWO_DAY' THEN 20 WHEN 'STANDARD' THEN 35 WHEN 'SLOW' THEN 55
              WHEN 'BACKORDER' THEN 65 WHEN 'NO_BUYBOX' THEN 70 WHEN 'OUT_OF_STOCK' THEN 80 ELSE 0 END AS tier_weight
  FROM delivery_monitor_iceberg.dm_daily_signals_current
),
g AS (
  SELECT company_id, marketplace_id, asin,
    arbitrary(parent_asin) AS parent_asin, arbitrary(product_family) AS product_family,
    arbitrary(brand) AS brand, arbitrary(priority) AS priority, capture_date,
    max(captured_at) AS last_captured_at,
    count(*) AS regions_captured,
    count_if(signal = 'green') AS regions_green,
    count_if(signal = 'yellow') AS regions_yellow,
    count_if(signal = 'red') AS regions_red,
    count_if(signal = 'grey') AS regions_grey,
    count_if(tier IN ('OUT_OF_STOCK', 'BACKORDER')) AS regions_stockout,
    max(tier_rank) AS worst_tier_rank,
    max_by(tier, tier_rank) AS worst_tier,
    coalesce(max(CASE WHEN signal = 'red' THEN days_in_current_signal END), 0) AS days_in_red,
    max(signal_changed) AS any_signal_changed,
    filter(array_agg(CASE WHEN signal = 'red' THEN region_code END), x -> x IS NOT NULL) AS red_regions,
    max(tier_weight) AS max_tier_weight
  FROM s
  GROUP BY company_id, marketplace_id, asin, capture_date
)
SELECT company_id, marketplace_id, asin, parent_asin, product_family, brand, priority, capture_date,
  last_captured_at, regions_captured, regions_green, regions_yellow, regions_red, regions_grey,
  CASE WHEN regions_red > 0 THEN 'red' WHEN regions_yellow > 0 THEN 'yellow'
       WHEN regions_green > 0 THEN 'green' ELSE 'grey' END AS overall_signal,
  worst_tier_rank, worst_tier,
  CASE WHEN regions_captured > 0 AND regions_stockout = regions_captured THEN 'STOCKOUT'
       WHEN regions_green > 0 AND regions_red > 0 THEN 'REGIONAL_GAP'
       WHEN regions_green > 0 AND regions_green = regions_captured THEN 'NATIONWIDE_FAST'
       WHEN regions_green = 0 AND (regions_red + regions_yellow) > 0 THEN 'NATIONWIDE_SLOW'
       ELSE 'MIXED' END AS pattern,
  days_in_red, any_signal_changed, red_regions,
  least(100, max_tier_weight + 10 * greatest(regions_red - 1, 0) + 2 * least(days_in_red, 10)) AS severity_score
FROM g
