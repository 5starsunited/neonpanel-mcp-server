-- Source: lakehouse lh_marts.inventory_planning_bom (Athena, rebuilt hourly).
-- BOM calculations are owned by inventory_planning_bom. Do not recompute
-- cumulative lead time, shared component claims, or WIP availability here.
SELECT
  b.company_id,
  b.inventory_id,
  b.product_id,
  b.product_type,
  b.marketplace_id,
  b.company_name,
  b.sku,
  b.product_name,
  b.country_code,
  b.is_assembly,
  b.is_component,
  b.bom_depth,
  b.planning_source,
  b.actual_daily_units,
  CAST(b.plan_units_arr AS JSON) AS plan_units_arr,
  b.warehouse_units,
  b.fba_units,
  b.in_transit_units,
  b.on_order_units,
  b.on_hand_units,
  b.buildable_from_components_units,
  b.binding_component_product_id,
  b.binding_component_sku,
  b.binding_component_name,
  b.effective_available_units,
  b.own_lead_time_days,
  b.component_max_lead_time_days,
  b.cumulative_lead_time_days,
  b.safety_stock_days_eff,
  b.days_of_cover_excl_components,
  b.days_of_cover_incl_components,
  b.net_requirement_units_actual,
  b.assembly_shortfall_units_actual,
  b.moq,
  b.box_quantity,
  b.item_cost
FROM lh_marts.inventory_planning_bom AS b
WHERE b.company_id = {{company_id}}
  AND (cardinality({{skus_array}}) = 0 OR contains({{skus_array}}, b.sku))
  AND (cardinality({{inventory_ids_array}}) = 0 OR contains({{inventory_ids_array}}, b.inventory_id))
  AND (cardinality({{marketplaces_array}}) = 0 OR contains({{marketplaces_array}}, b.country_code))
  AND (cardinality({{planning_sources_array}}) = 0 OR contains({{planning_sources_array}}, b.planning_source))
  AND (NOT {{components_only}} OR b.is_component = 1)
  AND (NOT {{apply_min_shortfall}} OR b.assembly_shortfall_units_actual >= {{min_shortfall}})
ORDER BY
  CASE WHEN '{{sort_by}}' = 'assembly_shortfall_units_actual' THEN b.assembly_shortfall_units_actual END {{sort_direction}},
  CASE WHEN '{{sort_by}}' = 'days_of_cover_incl_components' THEN b.days_of_cover_incl_components END {{sort_direction}},
  CASE WHEN '{{sort_by}}' = 'sku' THEN b.sku ELSE '' END {{sort_direction}},
  b.inventory_id ASC
LIMIT {{limit}}
