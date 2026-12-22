-- Tool: forecasting_get_sales_forecast_details (detail and grouped modes)
-- Sources (Athena):
-- - lh_marts.inventory_planning_core: latest snapshot of the items, with lh_marts.sku_dimensions for
--   the product attributes;
-- - lh_marts.sales_forecast_all: automatic forecasts and actuals for every period (deduplicated by the
--   mart). Its manual rows are left out; register.ts reads approved forecasts live from the NeonPanel
--   Forecast API and lays them over the automatic plan (an approved forecast outranks any automatic run).
-- One row per snapshot item. The selected automatic run's plan and the actuals come back as JSON
-- arrays of {currency, period, units_sold, sales_amount} (the plan's also by country_code); register.ts splits the rows by currency and
-- builds the series (detail) or the per-period group totals (grouped).
-- Notes:
-- - company_id filtering is REQUIRED for authorization.

WITH latest_snapshot AS (
  SELECT pil.year, pil.month, pil.day
  FROM lh_marts.inventory_planning_core AS pil
  WHERE contains({{company_ids_array}}, CAST(pil.company_id AS bigint))
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY CAST(pil.year AS integer) DESC, CAST(pil.month AS integer) DESC, CAST(pil.day AS integer) DESC
  LIMIT 1
),
system_scenarios AS (
  SELECT s.uuid, CAST(s.id AS bigint) AS scenario_id, s.scenario_name
  FROM lh_aurora.scenarios AS s
  WHERE s.company_id IS NULL
),
auto_rows AS (
  SELECT f.*, s.scenario_id, s.scenario_name
  FROM lh_marts.sales_forecast_all AS f
  LEFT JOIN system_scenarios AS s ON s.uuid = f.scenario_uuid
  WHERE contains({{company_ids_array}}, f.company_id)
    AND f.data_type = 'forecast' AND f.dataset NOT IN ('manual', 'actual')
    AND ({{run_calc_period_sql}} IS NULL OR f.calc_period = {{run_calc_period_sql}})
    AND (cardinality({{sales_channels_array}}) = 0
      OR contains({{sales_channels_array}}, lower(trim(coalesce(f.sales_channel, '')))))
    AND (cardinality({{country_codes_array}}) = 0
      OR contains({{country_codes_array}}, lower(trim(coalesce(f.country_code, '')))))
    AND (
      cardinality({{run_scenarios_array}}) = 0
      OR contains({{run_scenarios_array}}, lower(coalesce(f.scenario_uuid, '')))
      OR contains({{run_scenarios_array}}, lower(f.dataset))
      OR contains({{run_scenarios_array}}, lower(coalesce(s.scenario_name, '')))
      OR contains({{run_scenarios_array}}, coalesce(CAST(s.scenario_id AS varchar), ''))
    )
),
item_run_candidates AS (
  SELECT company_id, inventory_id, scenario_uuid, calc_period, max(updated_at) AS run_updated_at
  FROM auto_rows
  GROUP BY company_id, inventory_id, scenario_uuid, calc_period
),
item_selected_run AS (
  SELECT ranked_runs.company_id, ranked_runs.inventory_id, ranked_runs.scenario_uuid, ranked_runs.calc_period
  FROM (
    SELECT c.*, row_number() OVER (
      PARTITION BY c.company_id, c.inventory_id ORDER BY c.calc_period DESC, c.run_updated_at DESC
    ) AS run_rank
    FROM item_run_candidates AS c
  ) AS ranked_runs
  WHERE ranked_runs.run_rank = 1
),
forecast_latest_rows AS (
  SELECT *
  FROM (
    SELECT f.*, row_number() OVER (
      PARTITION BY f.company_id, f.inventory_id, f.forecast_period,
        coalesce(f.amazon_marketplace_id, ''), coalesce(f.sales_channel, ''), coalesce(f.country_code, '')
      ORDER BY f.updated_at DESC
    ) AS row_rank
    FROM auto_rows AS f
    INNER JOIN item_selected_run AS r
      ON r.company_id = f.company_id AND r.inventory_id = f.inventory_id
      AND r.scenario_uuid = f.scenario_uuid AND r.calc_period = f.calc_period
  )
  WHERE row_rank = 1
),
forecast_item_periods AS (
  SELECT
    company_id, inventory_id, coalesce(currency, 'UNKNOWN') AS currency, forecast_period,
    upper(trim(coalesce(country_code, ''))) AS country_code,
    max(calc_period) AS run_calc_period, max(updated_at) AS run_updated_at, max(dataset) AS dataset,
    max(scenario_uuid) AS scenario_uuid, max(scenario_id) AS scenario_id, max(sku) AS sku,
    sum(coalesce(units_sold, 0e0)) AS units_sold, sum(coalesce(sales_amount, 0e0)) AS sales_amount
  FROM forecast_latest_rows
  GROUP BY company_id, inventory_id, coalesce(currency, 'UNKNOWN'), forecast_period, upper(trim(coalesce(country_code, '')))
),
forecast_item_plan AS (
  SELECT
    company_id, inventory_id, max(run_calc_period) AS run_calc_period, max(run_updated_at) AS run_updated_at,
    max(dataset) AS dataset, max(scenario_uuid) AS scenario_uuid, max(scenario_id) AS scenario_id, max(sku) AS sku,
    json_format(CAST(array_agg(CAST(ROW(currency, forecast_period, country_code, units_sold, sales_amount)
      AS ROW(currency varchar, period varchar, country_code varchar, units_sold double, sales_amount double))) AS JSON)) AS auto_plan_json
  FROM forecast_item_periods
  GROUP BY company_id, inventory_id
),
actual_latest_rows AS (
  SELECT *
  FROM (
    SELECT
      f.company_id, f.inventory_id, f.forecast_period, f.units_sold, f.sales_amount, f.currency,
      row_number() OVER (
        PARTITION BY f.company_id, f.inventory_id, f.forecast_period, coalesce(f.scenario_uuid, ''),
          coalesce(f.amazon_marketplace_id, ''), coalesce(f.sales_channel, ''), coalesce(f.country_code, '')
        ORDER BY f.calc_period DESC, f.updated_at DESC
      ) AS rn
    FROM lh_marts.sales_forecast_all AS f
    WHERE {{include_actuals_sql}}
      AND contains({{company_ids_array}}, f.company_id)
      AND f.dataset = 'actual'
      AND (cardinality({{sales_channels_array}}) = 0
        OR contains({{sales_channels_array}}, lower(trim(coalesce(f.sales_channel, '')))))
      AND (cardinality({{country_codes_array}}) = 0
        OR contains({{country_codes_array}}, lower(trim(coalesce(f.country_code, '')))))
  )
  WHERE rn = 1
),
actual_item_series AS (
  SELECT
    company_id, inventory_id,
    json_format(CAST(array_agg(CAST(ROW(currency, forecast_period, units_sold, sales_amount)
      AS ROW(currency varchar, period varchar, units_sold double, sales_amount double))) AS JSON)) AS actuals_json
  FROM (
    SELECT company_id, inventory_id, coalesce(currency, 'UNKNOWN') AS currency, forecast_period,
      sum(coalesce(units_sold, 0e0)) AS units_sold, sum(coalesce(sales_amount, 0e0)) AS sales_amount
    FROM actual_latest_rows
    GROUP BY company_id, inventory_id, coalesce(currency, 'UNKNOWN'), forecast_period
  )
  GROUP BY company_id, inventory_id
),
dim AS (
  SELECT *
  FROM (
    SELECT d.*, row_number() OVER (
      PARTITION BY d.company_id, d.inventory_id ORDER BY d.source_updated_at DESC
    ) AS dim_rank
    FROM lh_marts.sku_dimensions AS d
    WHERE contains({{company_ids_array}}, CAST(d.company_id AS bigint))
  )
  WHERE dim_rank = 1
),
t_base AS (
  SELECT
    CAST(pil.company_id AS bigint) AS company_id,
    coalesce(nullif(dim.company_name, ''), pil.company_name) AS company_name,
    coalesce(nullif(dim.company_short_name, ''), pil.company_short_name) AS company_short_name,
    coalesce(nullif(dim.company, ''), pil.company_uuid) AS company_uuid,
    CAST(pil.inventory_id AS bigint) AS inventory_id,
    coalesce(pil.sku, pil.merchant_sku, fp.sku) AS sku,
    pil.country AS country,
    coalesce(nullif(dim.market_country_code, ''), pil.country_code) AS country_code,
    coalesce(nullif(dim.child_asin, ''), pil.child_asin) AS child_asin,
    coalesce(nullif(dim.parent_asin, ''), pil.parent_asin) AS parent_asin,
    pil.asin,
    coalesce(nullif(dim.fnsku, ''), pil.fnsku) AS fnsku,
    pil.merchant_sku,
    coalesce(nullif(dim.brand, ''), pil.brand) AS brand,
    coalesce(nullif(dim.product_family, ''), pil.product_family) AS product_family,
    pil.revenue_abcd_class, pil.revenue_abcd_class_description, pil.pareto_abc_class,
    pil.revenue_share, pil.cumulative_revenue_share,
    pil.sales_last_30_days, pil.units_sold_last_30_days, pil.revenue_30d, pil.units_30d,
    fp.scenario_id AS sales_forecast_scenario_id,
    fp.dataset AS sales_forecast_scenario_name,
    fp.scenario_uuid AS sales_forecast_scenario_uuid,
    pil.seasonality_pattern,
    coalesce(nullif(dim.asin_image_url, ''), pil.asin_img_path) AS asin_img_path,
    coalesce(nullif(dim.title, ''), pil.product_name) AS product_name,
    pil.avg_units_30d, pil.avg_units_7d, pil.avg_units_3d,
    concat(pil.year, '-', lpad(pil.month, 2, '0'), '-', lpad(pil.day, 2, '0')) AS snapshot_date,
    fp.run_calc_period AS forecast_run_period,
    substr(CAST(fp.run_updated_at AS varchar), 1, 23) AS forecast_run_updated_at,
    fp.auto_plan_json,
    ap.actuals_json
  FROM lh_marts.inventory_planning_core AS pil
  INNER JOIN latest_snapshot AS s ON pil.year = s.year AND pil.month = s.month AND pil.day = s.day
  LEFT JOIN forecast_item_plan AS fp
    ON fp.company_id = CAST(pil.company_id AS bigint) AND fp.inventory_id = CAST(pil.inventory_id AS bigint)
  LEFT JOIN actual_item_series AS ap
    ON ap.company_id = CAST(pil.company_id AS bigint) AND ap.inventory_id = CAST(pil.inventory_id AS bigint)
  LEFT JOIN dim
    ON CAST(dim.company_id AS bigint) = CAST(pil.company_id AS bigint) AND CAST(dim.inventory_id AS bigint) = CAST(pil.inventory_id AS bigint)
  WHERE contains({{company_ids_array}}, CAST(pil.company_id AS bigint))
    AND (cardinality({{skus_array}}) = 0
      OR contains({{skus_array}}, coalesce(pil.sku, pil.merchant_sku, fp.sku))
      OR contains({{skus_lower_array}}, lower(coalesce(pil.sku, pil.merchant_sku, fp.sku))))
    AND (cardinality({{asins_array}}) = 0 OR contains({{asins_array}}, pil.child_asin))
    AND (cardinality({{parent_asins_array}}) = 0 OR contains({{parent_asins_array}}, pil.parent_asin))
    AND (cardinality({{brands_array}}) = 0 OR contains({{brands_array}}, pil.brand))
    AND (cardinality({{product_families_array}}) = 0 OR contains({{product_families_array}}, pil.product_family))
    AND (cardinality({{marketplaces_array}}) = 0 OR contains({{marketplaces_array}}, lower(trim(pil.country_code))))
    AND (cardinality({{revenue_abcd_classes_array}}) = 0 OR contains({{revenue_abcd_classes_array}}, pil.revenue_abcd_class))
)
SELECT *
FROM t_base AS t
ORDER BY coalesce(CAST(t.sales_last_30_days AS double), 0e0) DESC,
  coalesce(CAST(t.units_sold_last_30_days AS double), 0e0) DESC,
  t.inventory_id
LIMIT {{limit_top_n}}
