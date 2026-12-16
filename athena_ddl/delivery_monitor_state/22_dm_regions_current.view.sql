-- Current rows of dm_regions: latest version per (company_id, region_code).
-- Same as ClickHouse etl.dm_regions_current / analytics.dm_regions FINAL.
CREATE OR REPLACE VIEW delivery_monitor_iceberg.dm_regions_current AS
SELECT company_id, region_code, marketplace_id, zip, location_code, location_coordinate, language_code, timezone, capture_time, is_active, speed, updated_at, updated_by, reason, version
FROM (
  SELECT *, row_number() OVER (PARTITION BY company_id, region_code ORDER BY version DESC) AS state_rn
  FROM delivery_monitor_iceberg.dm_regions
) AS versions
WHERE state_rn = 1
