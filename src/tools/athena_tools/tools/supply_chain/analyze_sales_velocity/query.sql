-- Tool: supply_chain_analyze_sales_velocity
-- Sources: lakehouse (Athena) lh_marts.inventory_planning_core (the planning snapshot; replaces ClickHouse
-- etl.inventory_planning_snapshot) and lh_marts.selected_sales_forecast (the forecast inventory planning
-- uses for current and later months: the manual forecast where one exists, else the newest automatic
-- run; replaces the run selection over ClickHouse analytics.sales_forecast).
-- Notes:
-- - company_id filtering is REQUIRED for authorization.

WITH params AS (
  SELECT
    {{company_ids_array}} AS company_ids,
    {{skus_array}} AS skus,
    {{asins_array}} AS asins,
    {{parent_asins_array}} AS parent_asins,
    {{brands_array}} AS brands,
    {{product_families_array}} AS product_families,
    {{marketplaces_array}} AS marketplaces,
    {{revenue_abcd_classes_array}} AS revenue_abcd_classes,
    CAST({{traffic_weight_3d}} AS double) AS traffic_weight_3d,
    CAST({{traffic_weight_7d}} AS double) AS traffic_weight_7d,
    CAST({{traffic_weight_30d}} AS double) AS traffic_weight_30d,
    {{coverage_days_override_sql}} AS coverage_days_override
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
    pil.country_code AS country_code,
    pil.child_asin AS child_asin,
    pil.parent_asin AS parent_asin,
    pil.brand AS brand,
    pil.product_family AS product_family,
    pil.asin_img_path AS asin_img_path,
    pil.product_name AS product_name,
    pil.year AS year,
    pil.month AS month,
    pil.day AS day,
    pil.lead_time_days AS lead_time_days,
    pil.safety_stock_days AS safety_stock_days,
    coalesce(CAST(pil.avg_units_3d AS double), 0.0) AS traffic_3d,
    coalesce(CAST(pil.avg_units_7d AS double), 0.0) AS traffic_7d,
    coalesce(CAST(pil.avg_units_30d AS double), coalesce(CAST(pil.units_sold_last_30_days AS double), 0.0) / 30.0, 0.0)
      AS traffic_30d,
    coalesce(CAST(pil.units_sold_last_30_days AS double), 0.0) / 30.0 AS restock_30d,
    coalesce(CAST(pil.units_sold_last_30_days AS double), 0.0) AS units_sold_last_30_days,
    coalesce(CAST(pil.sales_last_30_days AS double), 0.0) AS revenue_30d
  FROM lh_marts.inventory_planning_core AS pil
  CROSS JOIN params AS p
  CROSS JOIN latest_snapshot AS snapshot
  WHERE contains(p.company_ids, CAST(pil.company_id AS bigint))
    AND pil.year = snapshot.year AND pil.month = snapshot.month AND pil.day = snapshot.day
    AND (cardinality(p.skus) = 0 OR contains(p.skus, pil.sku))
    AND (cardinality(p.asins) = 0 OR contains(p.asins, pil.child_asin))
    AND (cardinality(p.parent_asins) = 0 OR contains(p.parent_asins, pil.parent_asin))
    AND (cardinality(p.brands) = 0 OR contains(p.brands, pil.brand))
    AND (cardinality(p.product_families) = 0 OR contains(p.product_families, pil.product_family))
    AND (cardinality(p.marketplaces) = 0 OR contains(p.marketplaces, pil.country_code))
),
t_base AS (
  SELECT
    snapshot.*,
    coalesce(plan.plan_monthly_units, CAST(ARRAY[] AS array(double))) AS plan_monthly_units
  FROM snapshot_rows AS snapshot
  LEFT JOIN forecast_item_plan AS plan
    ON plan.company_id = snapshot.company_id AND plan.inventory_id = snapshot.inventory_id
),
t_classed AS (
  SELECT
    base.*,
    CASE
      WHEN sum(base.revenue_30d) OVER (PARTITION BY base.company_id, base.country_code) <= 0 THEN 'D'
      WHEN sum(base.revenue_30d) OVER (
        PARTITION BY base.company_id, base.country_code ORDER BY base.revenue_30d DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) / nullif(sum(base.revenue_30d) OVER (PARTITION BY base.company_id, base.country_code), 0) <= 0.80 THEN 'A'
      WHEN sum(base.revenue_30d) OVER (
        PARTITION BY base.company_id, base.country_code ORDER BY base.revenue_30d DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) / nullif(sum(base.revenue_30d) OVER (PARTITION BY base.company_id, base.country_code), 0) <= 0.95 THEN 'B'
      WHEN sum(base.revenue_30d) OVER (
        PARTITION BY base.company_id, base.country_code ORDER BY base.revenue_30d DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) / nullif(sum(base.revenue_30d) OVER (PARTITION BY base.company_id, base.country_code), 0) <= 0.99 THEN 'C'
      ELSE 'D'
    END AS revenue_abcd_class
  FROM t_base AS base
),
t_horizon AS (
  SELECT
    classed.*,
    classed.traffic_3d * p.traffic_weight_3d
      + classed.traffic_7d * p.traffic_weight_7d
      + classed.traffic_30d * p.traffic_weight_30d AS traffic_weighted_recent,
    CAST(IF(
      p.coverage_days_override IS NOT NULL,
      p.coverage_days_override,
      coalesce(classed.lead_time_days, 0) + coalesce(classed.safety_stock_days, 0)
    ) AS double) AS planning_horizon_days
  FROM t_classed AS classed
  CROSS JOIN params AS p
),
t_demand AS (
  SELECT
    horizon.*,
    -- full months of the horizon plus the pro-rated part of the next one (missing months count 0)
    (
      reduce(
        slice(horizon.plan_monthly_units, 1, CAST(floor(horizon.planning_horizon_days / 30.0) AS bigint)),
        CAST(0 AS double), (s, x) -> s + x, s -> s
      )
      + (
        (horizon.planning_horizon_days - 30.0 * floor(horizon.planning_horizon_days / 30.0)) / 30.0
      ) * coalesce(element_at(
        horizon.plan_monthly_units,
        CAST(1 + floor(horizon.planning_horizon_days / 30.0) AS bigint)
      ), 0.0)
    ) AS plan_horizon_total_units,
    coalesce(element_at(horizon.plan_monthly_units, 1), 0.0) AS plan_month_1_units,
    coalesce(element_at(horizon.plan_monthly_units, 2), 0.0) AS plan_month_2_units,
    coalesce(element_at(horizon.plan_monthly_units, 3), 0.0) AS plan_month_3_units,
    coalesce(element_at(horizon.plan_monthly_units, 4), 0.0) AS plan_month_4_units,
    coalesce(element_at(horizon.plan_monthly_units, 5), 0.0) AS plan_month_5_units,
    date_format(date_add('month', 0, current_date), '%Y-%m') AS plan_month_1_yyyy_mm,
    date_format(date_add('month', 1, current_date), '%Y-%m') AS plan_month_2_yyyy_mm,
    date_format(date_add('month', 2, current_date), '%Y-%m') AS plan_month_3_yyyy_mm,
    date_format(date_add('month', 3, current_date), '%Y-%m') AS plan_month_4_yyyy_mm,
    date_format(date_add('month', 4, current_date), '%Y-%m') AS plan_month_5_yyyy_mm
  FROM t_horizon AS horizon
),
t AS (
  SELECT
    demand.*,
    IF(
      demand.planning_horizon_days > 0,
      demand.plan_horizon_total_units / demand.planning_horizon_days,
      0.0
    ) AS plan_horizon_units_per_day
  FROM t_demand AS demand
)
SELECT
  t.company_id AS company_id,
  t.inventory_id AS item_ref_inventory_id,
  t.sku AS item_ref_sku,
  t.child_asin AS item_ref_asin,
  t.country_code AS item_ref_marketplace,
  t.product_name AS item_ref_item_name,
  t.asin_img_path AS item_ref_item_icon_url,
  t.child_asin AS child_asin,
  t.parent_asin AS parent_asin,
  t.brand AS brand,
  t.product_family AS product_family,
  t.revenue_abcd_class AS revenue_abcd_class,
  t.traffic_3d AS traffic_3d,
  t.traffic_7d AS traffic_7d,
  t.traffic_30d AS traffic_30d,
  t.restock_30d AS restock_30d,
  t.traffic_weighted_recent AS traffic_weighted_recent,
  t.units_sold_last_30_days AS units_sold_last_30_days,
  t.plan_month_1_yyyy_mm AS plan_month_1_yyyy_mm,
  t.plan_month_1_units AS plan_month_1_units,
  t.plan_month_2_yyyy_mm AS plan_month_2_yyyy_mm,
  t.plan_month_2_units AS plan_month_2_units,
  t.plan_month_3_yyyy_mm AS plan_month_3_yyyy_mm,
  t.plan_month_3_units AS plan_month_3_units,
  t.plan_month_4_yyyy_mm AS plan_month_4_yyyy_mm,
  t.plan_month_4_units AS plan_month_4_units,
  t.plan_month_5_yyyy_mm AS plan_month_5_yyyy_mm,
  t.plan_month_5_units AS plan_month_5_units,
  CAST(truncate(t.planning_horizon_days) AS bigint) AS planning_horizon_days,
  t.plan_horizon_total_units AS plan_horizon_total_units,
  t.plan_horizon_units_per_day AS plan_horizon_units_per_day,
  t.lead_time_days AS lead_time_days,
  t.safety_stock_days AS safety_stock_days,
  t.year AS snapshot_year,
  t.month AS snapshot_month,
  t.day AS snapshot_day
FROM t AS t
CROSS JOIN params AS p
WHERE cardinality(p.revenue_abcd_classes) = 0 OR contains(p.revenue_abcd_classes, t.revenue_abcd_class)
ORDER BY t.company_id, t.country_code, t.revenue_30d DESC
LIMIT {{limit_top_n}}
