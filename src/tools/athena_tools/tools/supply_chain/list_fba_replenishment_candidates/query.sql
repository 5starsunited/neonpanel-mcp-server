-- Tool: supply_chain_list_fba_replenishment_candidates
-- Sources: lakehouse (Athena) lh_marts.inventory_planning_core (the planning snapshot; replaces ClickHouse
-- etl.inventory_planning_snapshot) and lh_marts.selected_sales_forecast (the forecast inventory planning
-- uses for current and later months: the manual forecast where one exists, else the newest automatic
-- run; replaces the run selection over ClickHouse analytics.sales_forecast).
-- Notes:
-- - company_id filtering is REQUIRED for authorization.
-- - greatest/least are wrapped in coalesce where ClickHouse ignored a NULL argument (items without
--   FBA lead time / safety stock), so those items keep the values they had.

WITH params AS (
  SELECT
    {{sales_velocity_sql}} AS sales_velocity,
    {{planning_base_sql}} AS planning_base,
    {{override_default_sql}} AS override_default,
    {{use_seasonality_sql}} AS use_seasonality,
    {{fba_lead_time_days_override}} AS fba_lead_time_days_override,
    {{fba_safety_stock_days_override}} AS fba_safety_stock_days_override,
    {{days_between_shipments}} AS days_between_shipments,
    CAST({{active_sold_min_units_per_day}} AS double) AS active_sold_min_units_per_day,
    CAST({{weight_30d}} AS double) AS weight_30d,
    CAST({{weight_7d}} AS double) AS weight_7d,
    CAST({{weight_3d}} AS double) AS weight_3d,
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
    pil.recommended_replenishment_qty AS recommended_by_amazon_replenishment_quantity,
    coalesce(pil.fba_shipments_json, '[]') AS fba_shipments_json,
    -- Units on open FBA inbound shipments (shipped minus received). The JSON sum is a
    -- fallback for rows where the snapshot column is missing.
    CAST(coalesce(
      pil.fba_quantity_in_transit,
      reduce(
        CAST(try(json_parse(coalesce(pil.fba_shipments_json, '[]'))) AS array(json)),
        CAST(0 AS bigint),
        (s, x) -> s + coalesce(try_cast(json_extract_scalar(x, '$.qty') AS bigint), 0),
        s -> s
      ),
      0
    ) AS bigint) AS fba_inbound_units,
    -- Revenue class comes from the snapshot (sku_classification_last30 by marketplace):
    -- each item's own share of the company's 30-day marketplace revenue against the
    -- company's thresholds (defaults A >= 10%, B >= 3%, C >= 0.5%, else D). The tool used
    -- to compute its own cumulative 80/95/99% class over the filtered rows, which disagreed
    -- with every other tool.
    pil.revenue_abcd_class AS snapshot_revenue_abcd_class,
    pil.revenue_abcd_class_description AS snapshot_revenue_abcd_class_description,
    pil.pareto_abc_class AS snapshot_pareto_abc_class,
    coalesce(CAST(pil.sales_last_30_days AS double), 0.0) AS revenue_30d,
    coalesce(CAST(pil.daily_unit_sales_target AS double), 0.0) AS target_units_per_day,
    coalesce(CAST(pil.avg_units_30d AS double), 0.0) AS avg_units_30d,
    coalesce(CAST(pil.avg_units_7d AS double), 0.0) AS avg_units_7d,
    coalesce(CAST(pil.avg_units_3d AS double), 0.0) AS avg_units_3d,
    coalesce(CAST(pil.units_sold_last_30_days AS double), 0.0) AS units_sold_last_30_days,
    -- On hand at FBA (same as the stock risk tool's current_fba_stock) plus Amazon's own
    -- inbound count. Coverage uses both (inventory position); fba_on_hand reports on hand only.
    coalesce(CAST(pil.available AS double), 0.0) + coalesce(CAST(pil.fc_transfer AS double), 0.0)
      + coalesce(CAST(pil.fc_processing AS double), 0.0) AS fba_on_hand_units,
    coalesce(CAST(pil.inbound AS double), 0.0) AS fba_amazon_inbound_units,
    coalesce(CAST(pil.inbound AS double), 0.0) + coalesce(CAST(pil.available AS double), 0.0)
      + coalesce(CAST(pil.fc_transfer AS double), 0.0) + coalesce(CAST(pil.fc_processing AS double), 0.0)
      AS total_fba_available_units,
    pil.fba_lead_time_days AS item_fba_lead_time_days,
    pil.fba_safety_stock_days AS item_fba_safety_stock_days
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
    p.weight_30d * snapshot.avg_units_30d
      + p.weight_7d * snapshot.avg_units_7d
      + p.weight_3d * snapshot.avg_units_3d AS current_units_per_day,
    coalesce(plan.plan_monthly_units, CAST(ARRAY[] AS array(double))) AS plan_monthly_units,
    IF(p.override_default, p.fba_lead_time_days_override, snapshot.item_fba_lead_time_days)
      AS fba_lead_time_days,
    IF(p.override_default, p.fba_safety_stock_days_override, snapshot.item_fba_safety_stock_days)
      AS fba_safety_stock_days,
    IF(
      p.override_default,
      p.fba_lead_time_days_override + p.fba_safety_stock_days_override + p.days_between_shipments,
      snapshot.item_fba_lead_time_days + snapshot.item_fba_safety_stock_days + p.days_between_shipments
    ) AS target_coverage_days
  FROM snapshot_rows AS snapshot
  CROSS JOIN params AS p
  LEFT JOIN forecast_item_plan AS plan
    ON plan.company_id = snapshot.company_id AND plan.inventory_id = snapshot.inventory_id
  WHERE
    p.planning_base = 'all'
    OR (p.planning_base = 'targeted only' AND snapshot.target_units_per_day > 0)
    OR (p.planning_base = 'actively sold only'
      AND coalesce(snapshot.avg_units_30d, snapshot.units_sold_last_30_days / 30.0, 0.0)
        >= p.active_sold_min_units_per_day)
    OR (p.planning_base = 'planned only' AND plan.plan_monthly_units IS NOT NULL)
),
t_plan AS (
  SELECT
    base.*,
    least(
      greatest(CAST(1 AS bigint), coalesce(CAST(1 + floor(CAST(base.fba_lead_time_days AS double) / 30.0) AS bigint), 1)),
      greatest(CAST(1 AS bigint), CAST(cardinality(base.plan_monthly_units) AS bigint))
    ) AS planned_arrival_month_index
  FROM t_base AS base
),
t_window AS (
  SELECT
    plan.*,
    greatest(
      CAST(1 AS bigint),
      coalesce(
        least(
          CAST(round(CAST(plan.fba_lead_time_days + plan.fba_safety_stock_days AS double) / 30.41) AS bigint),
          CAST(cardinality(plan.plan_monthly_units) AS bigint) - plan.planned_arrival_month_index + 1
        ),
        CAST(cardinality(plan.plan_monthly_units) AS bigint) - plan.planned_arrival_month_index + 1
      )
    ) AS planned_window_months
  FROM t_plan AS plan
),
t_velocity AS (
  SELECT
    windowed.*,
    CASE WHEN is_finite(windowed.total_fba_available_units) THEN windowed.total_fba_available_units ELSE 0.0 END
      AS total_fba_position_units,
    (CASE windowed.selected_sales_velocity
      WHEN 'target' THEN windowed.target_units_per_day
      WHEN 'current' THEN windowed.current_units_per_day
      WHEN 'planned' THEN reduce(
        slice(windowed.plan_monthly_units, windowed.planned_arrival_month_index, windowed.planned_window_months),
        CAST(0 AS double), (s, x) -> s + x, s -> s
      ) / (windowed.planned_window_months * 30.41)
      ELSE windowed.current_units_per_day
    END) AS raw_sales_velocity
  FROM t_window AS windowed
),
t_finite AS (
  SELECT
    velocity.*,
    CASE WHEN is_finite(velocity.raw_sales_velocity) THEN velocity.raw_sales_velocity ELSE 0.0 END AS sales_velocity
  FROM t_velocity AS velocity
),
t_dos AS (
  SELECT
    finite.*,
    finite.total_fba_position_units / nullif(finite.sales_velocity, 0.0) AS raw_days_of_supply
  FROM t_finite AS finite
),
t AS (
  SELECT
    dos.*,
    -- NULL when the snapshot has not classified the item (no Amazon restock row)
    dos.snapshot_revenue_abcd_class AS revenue_abcd_class,
    dos.snapshot_pareto_abc_class AS pareto_abc_class,
    -- whole days, half to even (as ClickHouse round() did)
    IF(dos.sales_velocity > 0, try_cast(
      IF(dos.raw_days_of_supply - floor(dos.raw_days_of_supply) = 0.5,
        2 * round(dos.raw_days_of_supply / 2), round(dos.raw_days_of_supply)) AS bigint)) AS fba_days_of_supply,
    CAST(dos.target_coverage_days AS bigint) AS target_coverage_days_int
  FROM t_dos AS dos
)
SELECT
  t.company_id AS company_id,
  t.revenue_abcd_class AS revenue_abcd_class,
  coalesce(t.snapshot_revenue_abcd_class_description, 'Unclassified') AS revenue_abcd_class_description,
  t.pareto_abc_class AS pareto_abc_class,
  t.child_asin AS child_asin,
  t.parent_asin AS parent_asin,
  t.brand AS brand,
  t.product_family AS product_family,
  t.fba_shipments_json AS fba_shipments_json,
  t.inventory_id AS item_ref_inventory_id,
  t.sku AS item_ref_sku,
  t.child_asin AS item_ref_asin,
  t.country_code AS item_ref_marketplace,
  t.product_name AS item_ref_item_name,
  t.asin_img_path AS item_ref_item_icon_url,
  t.sales_velocity AS sales_velocity,
  t.fba_days_of_supply AS fba_days_of_supply,
  IF(t.sales_velocity > 0, t.fba_days_of_supply - t.target_coverage_days_int) AS shipment_due_in_days,
  IF(t.sales_velocity > 0, coalesce(greatest(CAST(0 AS bigint), -(t.fba_days_of_supply - t.target_coverage_days_int)), 0))
    AS shipment_overdue_days,
  IF(t.sales_velocity > 0, coalesce(greatest(CAST(0 AS bigint), -(t.fba_days_of_supply - t.target_coverage_days_int)), 0))
    AS days_overdue,
  IF(t.sales_velocity > 0, date_add('day',
    coalesce(greatest(CAST(0 AS bigint), t.fba_days_of_supply - t.target_coverage_days_int), 0), current_date))
    AS shipment_due_date,
  CAST(truncate(t.fba_on_hand_units) AS bigint) AS fba_on_hand,
  CAST(truncate(t.fba_amazon_inbound_units) AS bigint) AS fba_amazon_inbound,
  CAST(truncate(t.total_fba_position_units) AS bigint) AS fba_inventory_position,
  t.fba_inbound_units AS fba_inbound,
  IF(t.sales_velocity > 0, coalesce(greatest(CAST(0 AS bigint), CAST(ceil(
    CAST(t.target_coverage_days AS double) * t.sales_velocity - t.total_fba_position_units) AS bigint)), 0), CAST(0 AS bigint))
    AS recommended_ship_units,
  CAST(truncate(t.recommended_by_amazon_replenishment_quantity) AS bigint)
    AS recommended_by_amazon_replenishment_quantity,
  -- critical: below target coverage now (units to ship); high: falls below it within
  -- stockout_threshold_days; low: covered beyond that, or not selling.
  CASE
    WHEN t.sales_velocity <= 0 THEN 'low'
    WHEN CAST(t.target_coverage_days AS double) * t.sales_velocity - t.total_fba_position_units > 0 THEN 'critical'
    WHEN t.fba_days_of_supply - t.target_coverage_days_int <= CAST({{stockout_threshold_days}} AS bigint) THEN 'high'
    ELSE 'low'
  END AS priority,
  'Based on buffer coverage: days_of_supply vs lead time, safety stock, and shipment cadence.' AS reason
FROM t AS t
CROSS JOIN params AS p
WHERE cardinality(p.revenue_abcd_classes) = 0 OR contains(p.revenue_abcd_classes, t.revenue_abcd_class)
ORDER BY shipment_overdue_days DESC
LIMIT {{limit_top_n}}
