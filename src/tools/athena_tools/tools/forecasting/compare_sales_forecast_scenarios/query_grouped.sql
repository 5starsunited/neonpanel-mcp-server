-- Tool: forecasting_compare_sales_forecast_scenarios (grouped mode)
-- Sources (Athena): items.sql (lh_marts.inventory_planning_core + lh_marts.sku_dimensions) and
--   lh_marts.sales_forecast_all (automatic runs and actuals, every period). NeonPanel forecasts are read
--   live from the NeonPanel Forecasts API and merged by register.ts, so the mart's manual rows are left out.
-- One row per group x series x scenario x run x period x currency; the most recent rows only.
-- Notes:
-- - company_id filtering is REQUIRED for authorization.

WITH items AS (
{{items_sql}}
),
system_scenarios AS (
  SELECT s.uuid, CAST(s.id AS bigint) AS scenario_id, s.scenario_name
  FROM lh_aurora.scenarios AS s
  WHERE s.company_id IS NULL
),
-- Automatic runs of the selected items that match the scenario selectors (dataset / method, scenario
-- uuid, scenario name or id). The mart's manual rows are left out: register.ts reads them live.
auto_rows AS (
  SELECT f.*
  FROM lh_marts.sales_forecast_all AS f
  INNER JOIN items AS i ON f.company_id = i.company_id AND f.inventory_id = i.inventory_id
  LEFT JOIN system_scenarios AS s ON s.uuid = f.scenario_uuid
  WHERE contains({{company_ids_array}}, f.company_id)
    AND f.data_type = 'forecast' AND f.dataset NOT IN ('manual', 'actual')
    AND (
      cardinality({{scenario_selectors_array}}) = 0
      OR contains({{scenario_selectors_array}}, lower(f.dataset))
      OR contains({{scenario_selectors_array}}, lower(coalesce(f.scenario_uuid, '')))
      OR contains({{scenario_selectors_array}}, lower(coalesce(s.scenario_name, '')))
      OR contains({{scenario_selectors_array}}, coalesce(CAST(s.scenario_id AS varchar), ''))
    )
    AND ({{compare_mode_sql}} <> 'runs' OR cardinality({{scenario_selectors_array}}) > 0)
),
run_candidates AS (
  SELECT ranked_runs.scenario_name, ranked_runs.run_updated_at
  FROM (
    SELECT distinct_runs.scenario_name, distinct_runs.run_updated_at,
      dense_rank() OVER (
        PARTITION BY distinct_runs.scenario_name ORDER BY distinct_runs.run_updated_at DESC
      ) AS run_rank
    FROM (
      SELECT DISTINCT coalesce(f.dataset, 'unknown') AS scenario_name, f.updated_at AS run_updated_at
      FROM auto_rows AS f
      WHERE {{run_selector_type_sql}} = 'latest_n' OR (
        {{run_selector_type_sql}} = 'date_range'
        AND ({{updated_at_from_sql}} IS NULL OR f.updated_at >= {{updated_at_from_sql}})
        AND ({{updated_at_to_sql}} IS NULL OR f.updated_at < {{updated_at_to_sql}})
      )
    ) AS distinct_runs
  ) AS ranked_runs
  WHERE ({{run_selector_type_sql}} = 'latest_n' AND ranked_runs.run_rank <= {{run_latest_n}})
    OR ({{run_selector_type_sql}} <> 'latest_n' AND ranked_runs.run_rank <= 1000)
),
forecast_latest_rows AS (
  SELECT ranked_forecast.*
  FROM (
    SELECT
      i.company_id, i.inventory_id, i.sku, i.marketplace_key, i.child_asin, i.parent_asin, i.asin,
      i.product_name, i.product_family, i.brand, i.snapshot_date,
      'forecast' AS series_type, coalesce(f.dataset, 'unknown') AS scenario_name,
      f.updated_at AS run_updated_at, f.forecast_period AS period, f.units_sold, f.sales_amount, f.currency,
      row_number() OVER (
        PARTITION BY i.company_id, i.inventory_id, f.forecast_period, coalesce(f.dataset, ''),
          coalesce(f.scenario_uuid, ''), coalesce(f.amazon_marketplace_id, ''),
          coalesce(f.sales_channel, ''), coalesce(f.country_code, ''), f.updated_at
        ORDER BY f.calc_period DESC, f.updated_at DESC
      ) AS row_rank
    FROM auto_rows AS f
    INNER JOIN items AS i ON f.company_id = i.company_id AND f.inventory_id = i.inventory_id
    INNER JOIN run_candidates AS rc
      ON rc.scenario_name = coalesce(f.dataset, 'unknown') AND rc.run_updated_at = f.updated_at
    WHERE ({{period_start_sql}} IS NULL OR f.forecast_period >= {{period_start_sql}})
      AND ({{period_end_sql}} IS NULL OR f.forecast_period <= {{period_end_sql}})
      AND (cardinality({{sales_channels_array}}) = 0
        OR contains({{sales_channels_array}}, lower(trim(coalesce(f.sales_channel, '')))))
  ) AS ranked_forecast
  WHERE ranked_forecast.row_rank = 1
),
actual_latest_rows AS (
  SELECT ranked_actual.*
  FROM (
    SELECT
      i.company_id, i.inventory_id, i.sku, i.marketplace_key, i.child_asin, i.parent_asin, i.asin,
      i.product_name, i.product_family, i.brand, i.snapshot_date,
      'actual' AS series_type, 'actual' AS scenario_name,
      CAST(NULL AS timestamp(3)) AS run_updated_at, f.forecast_period AS period, f.units_sold, f.sales_amount,
      f.currency,
      row_number() OVER (
        PARTITION BY i.company_id, i.inventory_id, f.forecast_period, coalesce(f.dataset, ''),
          coalesce(f.scenario_uuid, ''), coalesce(f.amazon_marketplace_id, ''),
          coalesce(f.sales_channel, ''), coalesce(f.country_code, '')
        ORDER BY f.calc_period DESC, f.updated_at DESC
      ) AS row_rank
    FROM lh_marts.sales_forecast_all AS f
    INNER JOIN items AS i ON f.company_id = i.company_id AND f.inventory_id = i.inventory_id
    WHERE {{include_actuals_sql}}
      AND contains({{company_ids_array}}, f.company_id)
      AND f.dataset = 'actual'
      AND ({{period_start_sql}} IS NULL OR f.forecast_period >= {{period_start_sql}})
      AND ({{period_end_sql}} IS NULL OR f.forecast_period <= {{period_end_sql}})
      AND (cardinality({{sales_channels_array}}) = 0
        OR contains({{sales_channels_array}}, lower(trim(coalesce(f.sales_channel, '')))))
  ) AS ranked_actual
  WHERE ranked_actual.row_rank = 1
),
base_rows AS (
  SELECT * FROM forecast_latest_rows
  UNION ALL
  SELECT * FROM actual_latest_rows
),
output_rows AS (
  SELECT
    {{group_select_base}},
    b.series_type,
    b.scenario_name,
    b.run_updated_at,
    b.period,
    b.currency AS currency,
    CAST(round(sum(coalesce(b.units_sold, 0e0))) AS bigint) AS units_sold,
    round(sum(coalesce(b.sales_amount, 0e0)), 2) AS sales_amount,
    CASE WHEN sum(coalesce(b.units_sold, 0e0)) > 0
      THEN round(sum(coalesce(b.sales_amount, 0e0)) / sum(coalesce(b.units_sold, 0e0)), 3) END AS unit_price,
    count(DISTINCT b.inventory_id) AS inventory_count,
    count(DISTINCT b.sku) AS sku_count
  FROM base_rows AS b
  GROUP BY {{group_by_clause_base}}, b.series_type, b.scenario_name, b.run_updated_at, b.period, b.currency
),
latest_rows AS (
  SELECT * FROM output_rows
  ORDER BY period DESC, scenario_name ASC, series_type ASC, run_updated_at DESC
  LIMIT {{limit_top_n}}
)
SELECT {{group_select_raw}}, latest_rows.series_type, latest_rows.scenario_name,
  substr(CAST(latest_rows.run_updated_at AS varchar), 1, 23) AS run_updated_at,
  latest_rows.period, latest_rows.currency, latest_rows.units_sold, latest_rows.sales_amount,
  latest_rows.unit_price, latest_rows.inventory_count, latest_rows.sku_count
FROM latest_rows
ORDER BY latest_rows.period ASC, latest_rows.scenario_name ASC, latest_rows.series_type ASC,
  latest_rows.run_updated_at DESC
