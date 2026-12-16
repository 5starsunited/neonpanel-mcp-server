-- Current rows of dm_tracked_asins: latest version per (company_id, marketplace_id, asin) with is_active = 1.
-- Same as ClickHouse etl.dm_tracked_asins_current / analytics.dm_tracked_asins FINAL.
CREATE OR REPLACE VIEW delivery_monitor_iceberg.dm_tracked_asins_current AS
SELECT company_id, marketplace_id, asin, parent_asin, product_family, brand, priority, expected_seller, region_codes, tags, notes, is_active, created_at, updated_at, updated_by, reason, version
FROM (
  SELECT *, row_number() OVER (PARTITION BY company_id, marketplace_id, asin ORDER BY version DESC) AS state_rn
  FROM delivery_monitor_iceberg.dm_tracked_asins
) AS versions
WHERE state_rn = 1 AND is_active = 1
