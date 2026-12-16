-- Current rows of dm_company_settings: latest version per (company_id) with is_active = 1.
-- Same as ClickHouse etl.dm_company_settings_current / analytics.dm_company_settings FINAL.
CREATE OR REPLACE VIEW delivery_monitor_iceberg.dm_company_settings_current AS
SELECT company_id, max_tracked_asins, is_active, updated_at, updated_by, reason, version
FROM (
  SELECT *, row_number() OVER (PARTITION BY company_id ORDER BY version DESC) AS state_rn
  FROM delivery_monitor_iceberg.dm_company_settings
) AS versions
WHERE state_rn = 1 AND is_active = 1
