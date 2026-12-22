-- Tool: forecasting_list_sales_forecasts
-- Purpose: Catalog/index of the automatic forecast runs (and actuals) available for a company.
--   Each row = one distinct run (company_id, calc_period, updated_at, dataset, scenario_uuid).
-- Source: lh_marts.sales_forecast_all (Athena), the forecasting Glue job's runs and actuals for every
--   period (deduplicated by the mart; lh_marts.sales_forecast_current keeps only the current and later
--   months). NeonPanel forecasts come live from the NeonPanel Forecasts API (register.ts), so the mart's
--   manual rows are left out here.
-- Notes:
-- - company_id filtering is REQUIRED for authorization.

WITH system_scenarios AS (
  SELECT s.uuid, CAST(s.id AS bigint) AS scenario_id, s.scenario_name
  FROM lh_aurora.scenarios AS s
  WHERE s.company_id IS NULL
),
auto_rows AS (
  SELECT
    f.company_id, f.inventory_id, f.amazon_marketplace_id, f.sku, f.forecast_period, f.units_sold,
    f.sales_amount, f.currency, f.dataset, f.scenario_uuid, f.calc_period, f.updated_at, f.sales_channel,
    f.country_code
  FROM lh_marts.sales_forecast_all AS f
  WHERE contains({{company_ids_array}}, f.company_id)
    AND f.dataset <> 'manual'
    AND (cardinality({{calc_periods_array}}) = 0 OR contains({{calc_periods_array}}, f.calc_period))
),
filtered AS (
  SELECT r.*, s.scenario_id, s.scenario_name
  FROM auto_rows AS r
  LEFT JOIN system_scenarios AS s ON s.uuid = r.scenario_uuid
  WHERE (
      cardinality({{datasets_array}}) = 0
      OR contains({{datasets_array}}, lower(r.dataset))
      OR contains({{datasets_array}}, lower(coalesce(r.scenario_uuid, '')))
      OR contains({{datasets_array}}, lower(coalesce(s.scenario_name, '')))
      OR contains({{datasets_array}}, coalesce(CAST(s.scenario_id AS varchar), ''))
    )
    AND (cardinality({{marketplaces_array}}) = 0
      OR contains({{marketplaces_array}}, lower(trim(coalesce(r.amazon_marketplace_id, '')))))
    AND (cardinality({{sales_channels_array}}) = 0
      OR contains({{sales_channels_array}}, lower(trim(coalesce(r.sales_channel, '')))))
    AND (cardinality({{country_codes_array}}) = 0
      OR contains({{country_codes_array}}, lower(trim(coalesce(r.country_code, '')))))
),
forecast_runs AS (
  SELECT
    f.company_id,
    f.calc_period,
    f.updated_at,
    f.dataset,
    f.scenario_uuid,
    arbitrary(f.scenario_id) AS scenario_id,
    arbitrary(f.scenario_name) AS scenario_name,
    count(DISTINCT f.inventory_id) AS item_count,
    count(DISTINCT f.forecast_period) AS period_count,
    min(f.forecast_period) AS period_start,
    max(f.forecast_period) AS period_end,
    count(*) AS total_rows,
    sum(coalesce(f.units_sold, 0e0)) AS total_units,
    sum(coalesce(f.sales_amount, 0e0)) AS total_sales_amount,
    json_format(CAST(array_agg(DISTINCT coalesce(f.amazon_marketplace_id, 'UNKNOWN')) AS JSON)) AS marketplace_ids,
    json_format(CAST(array_agg(DISTINCT coalesce(f.currency, 'UNKNOWN')) AS JSON)) AS currencies,
    json_format(CAST(array_agg(DISTINCT coalesce(f.sales_channel, 'UNKNOWN')) AS JSON)) AS sales_channels,
    json_format(CAST(array_agg(DISTINCT coalesce(f.country_code, 'UNKNOWN')) AS JSON)) AS country_codes,
    count(DISTINCT f.sku) AS sku_count
  FROM filtered AS f
  GROUP BY f.company_id, f.calc_period, f.updated_at, f.dataset, f.scenario_uuid
)

SELECT
  fr.company_id,
  fr.calc_period,
  substr(CAST(fr.updated_at AS varchar), 1, 23) AS updated_at,
  fr.dataset,
  fr.scenario_uuid,
  fr.scenario_id,
  fr.scenario_name,
  fr.item_count,
  fr.period_count,
  fr.period_start,
  fr.period_end,
  fr.total_rows,
  round(fr.total_units, 0) AS total_units,
  round(fr.total_sales_amount, 2) AS total_sales_amount,
  fr.marketplace_ids,
  fr.currencies,
  fr.sales_channels,
  fr.country_codes,
  fr.sku_count
FROM forecast_runs AS fr
ORDER BY fr.calc_period DESC, fr.updated_at DESC
LIMIT {{limit_top_n}}
