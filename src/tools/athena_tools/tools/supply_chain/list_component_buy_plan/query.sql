-- Source: lakehouse lh_marts.inventory_planning_component_plan (Athena, rebuilt hourly).
-- The component plan is already aggregated at company x product. Never join it
-- back to parent assemblies and sum its shared stock fields per parent.
SELECT
  c.company_id,
  c.product_id,
  c.component_sku,
  c.component_name,
  c.component_product_type,
  CAST(c.inventory_ids AS JSON) AS inventory_ids,
  c.has_inventory_item,
  CASE WHEN c.has_inventory_item = 1 THEN 'MEASURED' ELSE 'NO_STOCK_RECORD' END AS stock_record_status,
  CAST(c.parent_product_ids AS JSON) AS parent_product_ids,
  c.warehouse_units,
  c.fba_units,
  c.on_hand_units,
  c.in_transit_units,
  c.on_order_units,
  c.on_order_total_units,
  c.independent_actual_daily_units,
  c.dependent_actual_daily_units,
  c.total_actual_daily_units,
  CAST(c.independent_plan_units_arr AS JSON) AS independent_plan_units_arr,
  CAST(c.dependent_plan_units_arr AS JSON) AS dependent_plan_units_arr,
  CAST(c.total_plan_units_arr AS JSON) AS total_plan_units_arr,
  c.lead_time_days_eff,
  c.safety_stock_days_eff,
  c.cover_window_months,
  c.actual_window_units,
  c.plan_window_units,
  c.net_requirement_units_actual,
  c.net_requirement_units_plan,
  c.days_of_cover_actual
FROM lh_marts.inventory_planning_component_plan AS c
WHERE c.company_id = {{company_id}}
  AND (cardinality({{component_skus_array}}) = 0 OR contains({{component_skus_array}}, c.component_sku))
  AND ('{{stock_record}}' = 'all' OR ('{{stock_record}}' = 'present' AND c.has_inventory_item = 1)
    OR ('{{stock_record}}' = 'missing' AND c.has_inventory_item = 0))
  AND (CASE WHEN '{{requirement_basis}}' = 'plan' THEN c.net_requirement_units_plan
            ELSE c.net_requirement_units_actual END) >= {{min_net_requirement}}
ORDER BY
  CASE WHEN '{{requirement_basis}}' = 'plan' THEN c.net_requirement_units_plan
       ELSE c.net_requirement_units_actual END DESC,
  c.component_sku ASC
LIMIT {{limit}}
