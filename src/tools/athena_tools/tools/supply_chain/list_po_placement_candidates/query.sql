-- Tool: supply_chain_list_po_placement_candidates
-- Sources: lakehouse (Athena) lh_marts.inventory_planning_core (the planning snapshot; replaces ClickHouse
-- etl.inventory_planning_snapshot) and lh_marts.selected_sales_forecast (the forecast inventory planning
-- uses for current and later months: the manual forecast where one exists, else the newest automatic
-- run; replaces the run selection over ClickHouse analytics.sales_forecast).
-- Notes:
-- - company_id filtering is REQUIRED for authorization.

WITH params AS (
  SELECT
    {{sales_velocity_sql}} AS sales_velocity,
    {{planning_base_sql}} AS planning_base,
    {{override_default_sql}} AS override_default,
    {{use_seasonality_sql}} AS use_seasonality,
    {{lead_time_days_override}} AS lead_time_days_override,
    {{safety_stock_days_override}} AS safety_stock_days_override,
    {{days_between_pos}} AS days_between_pos,
    CAST({{active_sold_min_units_per_day}} AS double) AS active_sold_min_units_per_day,
    {{include_work_in_progress}} AS include_work_in_progress,
    {{company_ids_array}} AS company_ids,
    {{skus_array}} AS skus,
    {{inventory_ids_array}} AS inventory_ids,
    {{asins_array}} AS asins,
    {{parent_asins_array}} AS parent_asins,
    {{brands_array}} AS brands,
    {{product_families_array}} AS product_families,
    {{countries_array}} AS countries,
    {{revenue_abcd_classes_array}} AS revenue_abcd_classes
),
latest_snapshot AS (
  SELECT pil.year AS year, pil.month AS month, pil.day AS day
  FROM lh_marts.inventory_planning_core AS pil
  CROSS JOIN params AS p
  WHERE contains(p.company_ids, CAST(pil.company_id AS bigint))
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY CAST(pil.year AS integer) DESC, CAST(pil.month AS integer) DESC, CAST(pil.day AS integer) DESC
  LIMIT 1
),
forecast_item_periods AS (
  SELECT
    f.company_id AS company_id,
    f.inventory_id AS inventory_id,
    f.forecast_period AS forecast_period,
    sum(coalesce(f.units_sold, 0.0)) AS units_sold
  FROM lh_marts.selected_sales_forecast AS f
  CROSS JOIN params AS p
  WHERE contains(p.company_ids, f.company_id)
  GROUP BY f.company_id, f.inventory_id, f.forecast_period
),
forecast_item_plan AS (
  SELECT
    periods.company_id AS company_id,
    periods.inventory_id AS inventory_id,
    slice(array_agg(periods.units_sold ORDER BY periods.forecast_period), 1, 12) AS plan_monthly_units
  FROM forecast_item_periods AS periods
  GROUP BY periods.company_id, periods.inventory_id
),
snapshot_rows AS (
  SELECT
    CAST(pil.company_id AS bigint) AS company_id,
    CAST(pil.inventory_id AS bigint) AS inventory_id,
    pil.sku AS sku,
    pil.country AS country,
    pil.country_code AS country_code,
    pil.child_asin AS child_asin,
    pil.parent_asin AS parent_asin,
    pil.brand AS brand,
    pil.product_family AS product_family,
    pil.asin_img_path AS asin_img_path,
    pil.product_name AS product_name,
    coalesce(CAST(pil.sales_last_30_days AS double), 0.0) AS revenue_30d,
    pil.moq AS moq,
    coalesce(CAST(pil.daily_unit_sales_target AS double), 0.0) AS target_units_per_day,
    coalesce(CAST(pil.avg_units_30d AS double), coalesce(CAST(pil.units_sold_last_30_days AS double), 0.0) / 30.0, 0.0)
      AS current_units_per_day,
    coalesce(CAST(pil.total_balance_quantity AS double), 0.0) + coalesce(CAST(pil.available AS double), 0.0)
      + IF(p.include_work_in_progress, coalesce(CAST(pil.wip_total_ordered_quantity AS double), 0.0), 0.0)
      AS total_available_inventory_units,
    pil.lead_time_days AS item_lead_time_days,
    pil.safety_stock_days AS item_safety_stock_days,
    coalesce(CAST(pil.ss_multiplier AS double), 1.0) AS ss_multiplier
  FROM lh_marts.inventory_planning_core AS pil
  CROSS JOIN params AS p
  CROSS JOIN latest_snapshot AS snapshot
  WHERE contains(p.company_ids, CAST(pil.company_id AS bigint))
    AND pil.year = snapshot.year AND pil.month = snapshot.month AND pil.day = snapshot.day
    AND (cardinality(p.skus) = 0 OR contains(p.skus, pil.sku))
    AND (cardinality(p.inventory_ids) = 0 OR contains(p.inventory_ids, CAST(pil.inventory_id AS bigint)))
    AND (cardinality(p.asins) = 0 OR contains(p.asins, pil.child_asin))
    AND (cardinality(p.parent_asins) = 0 OR contains(p.parent_asins, pil.parent_asin))
    AND (cardinality(p.brands) = 0 OR contains(p.brands, pil.brand))
    AND (cardinality(p.product_families) = 0 OR contains(p.product_families, pil.product_family))
    AND (cardinality(p.countries) = 0 OR contains(p.countries, pil.country) OR contains(p.countries, pil.country_code))
),
t_base AS (
  SELECT
    snapshot.*,
    p.sales_velocity AS selected_sales_velocity,
    coalesce(plan.plan_monthly_units, CAST(ARRAY[] AS array(double))) AS plan_monthly_units,
    IF(p.override_default, CAST(p.lead_time_days_override AS double),
      CAST(coalesce(nullif(snapshot.item_lead_time_days, 0), 90) AS double)) AS lead_time_days,
    IF(p.override_default, 'override',
      IF(snapshot.item_lead_time_days IS NULL OR snapshot.item_lead_time_days = 0, 'default_90', 'item'))
      AS lead_time_days_source,
    IF(p.override_default, CAST(p.safety_stock_days_override AS double),
      CAST(coalesce(nullif(snapshot.item_safety_stock_days, 0), 60) AS double) * snapshot.ss_multiplier)
      AS safety_stock_days,
    IF(p.override_default, 'override',
      IF(snapshot.item_safety_stock_days IS NULL OR snapshot.item_safety_stock_days = 0, 'default_60', 'item'))
      AS safety_stock_days_source,
    IF(
      p.override_default,
      CAST(p.lead_time_days_override + p.safety_stock_days_override + p.days_between_pos AS double),
      coalesce(nullif(snapshot.item_lead_time_days, 0), 90)
        + coalesce(nullif(snapshot.item_safety_stock_days, 0), 60) * snapshot.ss_multiplier
        + p.days_between_pos
    ) AS target_coverage_days
  FROM snapshot_rows AS snapshot
  CROSS JOIN params AS p
  LEFT JOIN forecast_item_plan AS plan
    ON plan.company_id = snapshot.company_id AND plan.inventory_id = snapshot.inventory_id
  WHERE
    p.planning_base = 'all'
    OR (p.planning_base = 'targeted only' AND snapshot.target_units_per_day > 0)
    OR (p.planning_base = 'actively sold only'
      AND snapshot.current_units_per_day >= p.active_sold_min_units_per_day)
    OR (p.planning_base = 'planned only' AND plan.plan_monthly_units IS NOT NULL)
),
t_plan AS (
  SELECT
    base.*,
    least(
      greatest(CAST(1 AS bigint), CAST(1 + floor(base.lead_time_days / 30.0) AS bigint)),
      greatest(CAST(1 AS bigint), CAST(cardinality(base.plan_monthly_units) AS bigint))
    ) AS planned_arrival_month_index
  FROM t_base AS base
),
t_window AS (
  SELECT
    plan.*,
    greatest(
      CAST(1 AS bigint),
      least(
        CAST(round((plan.lead_time_days + plan.safety_stock_days) / 30.41) AS bigint),
        CAST(cardinality(plan.plan_monthly_units) AS bigint) - plan.planned_arrival_month_index + 1
      )
    ) AS planned_window_months
  FROM t_plan AS plan
),
t_forecast AS (
  SELECT
    windowed.*,
    reduce(
      slice(windowed.plan_monthly_units, windowed.planned_arrival_month_index, windowed.planned_window_months),
      CAST(0 AS double), (s, x) -> s + x, s -> s
    ) AS forecast_window_units
  FROM t_window AS windowed
),
t_velocity AS (
  SELECT
    forecast.*,
    CASE WHEN is_finite(forecast.total_available_inventory_units) THEN forecast.total_available_inventory_units ELSE 0.0 END
      AS available_units,
    (CASE forecast.selected_sales_velocity
      WHEN 'target' THEN forecast.target_units_per_day
      WHEN 'current' THEN forecast.current_units_per_day
      WHEN 'planned' THEN forecast.forecast_window_units / (forecast.planned_window_months * 30.41)
      ELSE forecast.current_units_per_day
    END) AS raw_sales_velocity,
    forecast.selected_sales_velocity AS velocity_calculation_method,
    IF(forecast.selected_sales_velocity = 'planned', forecast.planned_arrival_month_index) AS forecast_month_index,
    IF(forecast.selected_sales_velocity = 'planned', forecast.forecast_window_units) AS forecast_units_extracted
  FROM t_forecast AS forecast
),
t_finite AS (
  SELECT
    velocity.*,
    CASE WHEN is_finite(velocity.raw_sales_velocity) THEN velocity.raw_sales_velocity ELSE 0.0 END AS sales_velocity
  FROM t_velocity AS velocity
),
t_classed AS (
  SELECT
    finite.*,
    CASE
      WHEN sum(revenue_30d) OVER (PARTITION BY company_id, country_code) <= 0 THEN 'D'
      WHEN sum(revenue_30d) OVER (
        PARTITION BY company_id, country_code ORDER BY revenue_30d DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) / nullif(sum(revenue_30d) OVER (PARTITION BY company_id, country_code), 0) <= 0.80 THEN 'A'
      WHEN sum(revenue_30d) OVER (
        PARTITION BY company_id, country_code ORDER BY revenue_30d DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) / nullif(sum(revenue_30d) OVER (PARTITION BY company_id, country_code), 0) <= 0.95 THEN 'B'
      WHEN sum(revenue_30d) OVER (
        PARTITION BY company_id, country_code ORDER BY revenue_30d DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) / nullif(sum(revenue_30d) OVER (PARTITION BY company_id, country_code), 0) <= 0.99 THEN 'C'
      ELSE 'D'
    END AS revenue_abcd_class,
    CASE
      WHEN sum(revenue_30d) OVER (PARTITION BY company_id, country_code) <= 0 THEN 'C'
      WHEN sum(revenue_30d) OVER (
        PARTITION BY company_id, country_code ORDER BY revenue_30d DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) / nullif(sum(revenue_30d) OVER (PARTITION BY company_id, country_code), 0) <= 0.80 THEN 'A'
      WHEN sum(revenue_30d) OVER (
        PARTITION BY company_id, country_code ORDER BY revenue_30d DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) / nullif(sum(revenue_30d) OVER (PARTITION BY company_id, country_code), 0) <= 0.95 THEN 'B'
      ELSE 'C'
    END AS pareto_abc_class,
    finite.available_units / nullif(finite.sales_velocity, 0.0) AS raw_days_of_supply
  FROM t_finite AS finite
),
t AS (
  SELECT
    classed.*,
    -- whole days, half to even (as ClickHouse round() did)
    IF(classed.sales_velocity > 0, try_cast(
      IF(classed.raw_days_of_supply - floor(classed.raw_days_of_supply) = 0.5,
        2 * round(classed.raw_days_of_supply / 2), round(classed.raw_days_of_supply)) AS bigint)) AS po_days_of_supply,
    CAST(truncate(classed.target_coverage_days) AS bigint) AS target_coverage_days_int,
    ceil(classed.target_coverage_days * classed.sales_velocity - classed.available_units) AS shortfall_units
  FROM t_classed AS classed
)
SELECT
  t.company_id AS company_id,
  t.revenue_abcd_class AS revenue_abcd_class,
  CASE t.revenue_abcd_class
    WHEN 'A' THEN 'Top 80% of 30d revenue (cumulative)'
    WHEN 'B' THEN 'Next 15% of 30d revenue (80%-95% cumulative)'
    WHEN 'C' THEN 'Next 4% of 30d revenue (95%-99% cumulative)'
    ELSE 'Remaining / no revenue (bottom 1%+ or zero)'
  END AS revenue_abcd_class_description,
  t.pareto_abc_class AS pareto_abc_class,
  t.child_asin AS child_asin,
  t.parent_asin AS parent_asin,
  t.brand AS brand,
  t.product_family AS product_family,
  t.inventory_id AS item_ref_inventory_id,
  t.sku AS item_ref_sku,
  t.child_asin AS item_ref_asin,
  t.country_code AS item_ref_marketplace,
  t.product_name AS item_ref_item_name,
  t.asin_img_path AS item_ref_item_icon_url,
  t.sales_velocity AS sales_velocity,
  t.po_days_of_supply AS po_days_of_supply,
  CAST(round(t.available_units) AS bigint) AS available_inventory_units,
  CAST(truncate(t.lead_time_days) AS bigint) AS lead_time_days,
  t.lead_time_days_source AS lead_time_days_source,
  CAST(truncate(t.safety_stock_days) AS bigint) AS safety_stock_days,
  t.safety_stock_days_source AS safety_stock_days_source,
  t.target_coverage_days_int AS target_coverage_days,
  t.velocity_calculation_method AS velocity_calculation_method,
  t.sales_velocity AS velocity_units_per_day,
  t.forecast_month_index AS forecast_month_index,
  t.forecast_units_extracted AS forecast_units_extracted,
  IF(t.sales_velocity > 0, t.po_days_of_supply - t.target_coverage_days_int) AS po_due_in_days,
  IF(t.sales_velocity > 0, greatest(CAST(0 AS bigint), -(t.po_days_of_supply - t.target_coverage_days_int)))
    AS po_overdue_days,
  IF(t.sales_velocity > 0, date_add('day',
    greatest(CAST(0 AS bigint), t.po_days_of_supply - t.target_coverage_days_int), current_date))
    AS po_due_date,
  CASE
    WHEN t.sales_velocity <= 0 THEN CAST(0 AS bigint)
    WHEN t.shortfall_units > 0 AND t.moq IS NOT NULL AND t.shortfall_units < t.moq THEN CAST(t.moq AS bigint)
    ELSE CAST(greatest(0.0, t.shortfall_units) AS bigint)
  END AS recommended_order_units,
  CAST(t.moq AS bigint) AS moq,
  CASE
    WHEN t.sales_velocity <= 0 THEN 'low'
    WHEN t.po_days_of_supply - t.target_coverage_days_int <= CAST({{stockout_threshold_days}} AS bigint) THEN 'critical'
    ELSE 'high'
  END AS priority,
  'Based on PO buffer coverage: days_of_supply vs lead time, safety stock, and PO cadence.' AS reason
FROM t AS t
CROSS JOIN params AS p
WHERE cardinality(p.revenue_abcd_classes) = 0 OR contains(p.revenue_abcd_classes, t.revenue_abcd_class)
ORDER BY po_overdue_days DESC
LIMIT {{limit_top_n}}
