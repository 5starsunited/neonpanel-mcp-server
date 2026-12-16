-- Current rows of dm_thresholds: latest version per (company_id, threshold_key) with is_active = 1.
-- Same as ClickHouse etl.dm_thresholds_current / analytics.dm_thresholds FINAL.
CREATE OR REPLACE VIEW delivery_monitor_iceberg.dm_thresholds_current AS
SELECT company_id, threshold_key, signal, value, is_active, updated_at, updated_by, reason, version
FROM (
  SELECT *, row_number() OVER (PARTITION BY company_id, threshold_key ORDER BY version DESC) AS state_rn
  FROM delivery_monitor_iceberg.dm_thresholds
) AS versions
WHERE state_rn = 1 AND is_active = 1
