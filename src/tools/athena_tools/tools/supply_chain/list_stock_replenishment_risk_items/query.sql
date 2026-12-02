-- Tool: supply_chain_list_stock_replenishment_risk_items
-- Identifies items at stockout or days-of-supply risk using probabilistic inbound arrival (p50/p80/p95).
-- Source: ClickHouse etl.inventory_planning_snapshot (the same daily snapshot as
-- supply_chain_list_fba_replenishment_candidates). The Athena copy of the snapshot is
-- no longer refreshed.
-- Notes:
-- - company_id filtering is REQUIRED for authorization.
-- - Weighted velocity calculated from precalculated 30d, 7d, 3d windows.
-- - Inbound JSON elements carry name, ref, qty, shipped, p50_days, p80_days, p95_days (as strings).

WITH params AS (
  SELECT
    {{company_ids_array}} AS company_ids,
    {{skus_array}} AS skus,
    {{inventory_ids_array}} AS inventory_ids,
    {{asins_array}} AS asins,
    {{parent_asins_array}} AS parent_asins,
    {{brands_array}} AS brands,
    {{product_families_array}} AS product_families,
    {{countries_array}} AS countries,
    {{revenue_abcd_classes_array}} AS revenue_abcd_classes,

    -- Risk analysis parameters
    toInt64({{min_days_of_supply}}) AS min_days_of_supply,
    toFloat64({{p80_arrival_buffer_days}}) AS p80_arrival_buffer_days,
    {{include_warehouse_stock}} AS include_warehouse_stock,
    {{stockout_risk_filter_array}} AS stockout_risk_filter,
    {{supply_buffer_risk_filter_array}} AS supply_buffer_risk_filter,

    -- Velocity weighting (individual weights)
    toFloat64({{weight_30d}}) AS weight_30d,
    toFloat64({{weight_7d}}) AS weight_7d,
    toFloat64({{weight_3d}}) AS weight_3d
),

latest_snapshot AS (
  -- Latest snapshot partition for the requested company.
  SELECT pil.year AS year, pil.month AS month, pil.day AS day
  FROM etl.inventory_planning_snapshot AS pil
  CROSS JOIN params AS p
  WHERE has(p.company_ids, toUInt64(pil.company_id))
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY toInt32(pil.year) DESC, toInt32(pil.month) DESC, toInt32(pil.day) DESC
  LIMIT 1
),

inventory_base AS (
  SELECT
    toUInt64(pil.company_id) AS company_id,
    toUInt64(pil.inventory_id) AS inventory_id,
    pil.sku AS sku,
    pil.country_code AS country_code,
    pil.child_asin AS child_asin,
    pil.parent_asin AS parent_asin,
    pil.brand AS brand,
    pil.product_family AS product_family,
    pil.product_name AS product_name,
    concat(toString(pil.year), '-', leftPad(toString(pil.month), 2, '0'), '-', leftPad(toString(pil.day), 2, '0'))
      AS snapshot_date,

    -- FBA stock components
    coalesce(toFloat64(pil.inbound), 0.0) AS fba_inbound,
    coalesce(toFloat64(pil.available), 0.0) + coalesce(toFloat64(pil.fc_transfer), 0.0)
      + coalesce(toFloat64(pil.fc_processing), 0.0) AS current_fba_stock,

    -- Warehouse stock
    coalesce(toFloat64(pil.total_balance_quantity), 0.0) AS warehouse_stock,
    coalesce(pil.warehouse_balance_details_json, '[]') AS warehouse_balance_details_json,

    -- Sales velocity (precalculated windows)
    coalesce(toFloat64(pil.avg_units_30d), 0.0) AS sales_velocity_30d,
    coalesce(toFloat64(pil.avg_units_7d), 0.0) AS sales_velocity_7d,
    coalesce(toFloat64(pil.avg_units_3d), 0.0) AS sales_velocity_3d,

    -- Revenue class, ranked company-wide by the snapshot
    pil.revenue_abcd_class AS revenue_abcd_class,
    pil.pareto_abc_class AS pareto_abc_class,

    -- Inbound shipments
    coalesce(pil.fba_shipments_json, '[]') AS fba_shipments_json,
    JSONExtractArrayRaw(coalesce(pil.fba_shipments_json, '[]')) AS inbound_entries
  FROM etl.inventory_planning_snapshot AS pil
  CROSS JOIN params AS p
  CROSS JOIN latest_snapshot AS ls
  WHERE pil.year = ls.year AND pil.month = ls.month AND pil.day = ls.day
    AND has(p.company_ids, toUInt64(pil.company_id))
    AND (empty(p.skus) OR has(p.skus, pil.sku))
    AND (empty(p.inventory_ids) OR has(p.inventory_ids, toString(pil.inventory_id)))
    AND (empty(p.asins) OR has(p.asins, pil.child_asin))
    AND (empty(p.parent_asins) OR has(p.parent_asins, pil.parent_asin))
    AND (empty(p.brands) OR has(p.brands, pil.brand))
    AND (empty(p.product_families) OR has(p.product_families, pil.product_family))
    AND (empty(p.countries) OR has(p.countries, pil.country_code))
    AND (empty(p.revenue_abcd_classes) OR has(p.revenue_abcd_classes, pil.revenue_abcd_class))
),

-- Inbound arrival per scenario. Each fba_shipments_json entry carries the lane lead time
-- (p50/p80/p95_days, counted from the ship date), so the days still to wait are
-- lead time - days since shipped. Entries with no lead time or ship date are left out.
inbound_arrivals AS (
  SELECT
    ib.*,
    arrayFilter(x -> JSONExtractString(x, 'shipped') != 'N/A', ib.inbound_entries) AS dated_entries,
    arrayMap(x -> dateDiff('day', toDateOrNull(JSONExtractString(x, 'shipped')), today()), dated_entries) AS days_since_shipped,
    arrayFilter(d -> d IS NOT NULL, arrayMap((x, age) -> if(toFloat64OrZero(JSONExtractString(x, 'p50_days')) > 0 AND age IS NOT NULL,
      greatest(0.0, toFloat64OrZero(JSONExtractString(x, 'p50_days')) - age), NULL), dated_entries, days_since_shipped)) AS remaining_p50,
    arrayFilter(d -> d IS NOT NULL, arrayMap((x, age) -> if(toFloat64OrZero(JSONExtractString(x, 'p80_days')) > 0 AND age IS NOT NULL,
      greatest(0.0, toFloat64OrZero(JSONExtractString(x, 'p80_days')) - age), NULL), dated_entries, days_since_shipped)) AS remaining_p80,
    arrayFilter(d -> d IS NOT NULL, arrayMap((x, age) -> if(toFloat64OrZero(JSONExtractString(x, 'p95_days')) > 0 AND age IS NOT NULL,
      greatest(0.0, toFloat64OrZero(JSONExtractString(x, 'p95_days')) - age), NULL), dated_entries, days_since_shipped)) AS remaining_p95
  FROM inventory_base AS ib
),

velocity_calculations AS (
  SELECT
    ia.*,
    p.min_days_of_supply AS min_days_of_supply,

    toFloat64(arraySum(arrayMap(x -> toInt64OrZero(JSONExtractString(x, 'qty')), ia.inbound_entries))) AS inbound_units,
    length(arrayDistinct(arrayMap(x -> JSONExtractString(x, 'ref'), ia.inbound_entries))) AS inbound_shipment_count,
    -- Days until the first inbound shipment arrives (first relief), less the optional buffer.
    -- NULL when nothing inbound has a usable estimate.
    if(empty(ia.remaining_p50), NULL, greatest(0.0, arrayMin(ia.remaining_p50) - p.p80_arrival_buffer_days)) AS inbound_p50_days,
    if(empty(ia.remaining_p80), NULL, greatest(0.0, arrayMin(ia.remaining_p80) - p.p80_arrival_buffer_days)) AS inbound_p80_days,
    if(empty(ia.remaining_p95), NULL, greatest(0.0, arrayMin(ia.remaining_p95) - p.p80_arrival_buffer_days)) AS inbound_p95_days,

    p.weight_30d * ia.sales_velocity_30d + p.weight_7d * ia.sales_velocity_7d + p.weight_3d * ia.sales_velocity_3d
      AS weighted_velocity,
    if(p.include_warehouse_stock, ia.current_fba_stock + ia.warehouse_stock, ia.current_fba_stock) AS total_available_stock
  FROM inbound_arrivals AS ia
  CROSS JOIN params AS p
),

dos AS (
  -- Days of supply per arrival scenario:
  --   no sales                      -> 999
  --   nothing inbound with an ETA   -> FBA stock / velocity
  --   stock runs out before arrival -> negative: days of stockout before the first arrival
  --   otherwise                     -> (FBA stock + all inbound units) / velocity
  SELECT
    v.*,
    if(v.weighted_velocity > 0, v.current_fba_stock / v.weighted_velocity, 999.0) AS fba_days_of_supply,
    multiIf(v.weighted_velocity <= 0, 999.0,
            v.inbound_p50_days IS NULL, v.current_fba_stock / v.weighted_velocity,
            v.current_fba_stock / v.weighted_velocity < v.inbound_p50_days, v.current_fba_stock / v.weighted_velocity - v.inbound_p50_days,
            (v.current_fba_stock + v.inbound_units) / v.weighted_velocity) AS days_of_supply_p50,
    multiIf(v.weighted_velocity <= 0, 999.0,
            v.inbound_p80_days IS NULL, v.current_fba_stock / v.weighted_velocity,
            v.current_fba_stock / v.weighted_velocity < v.inbound_p80_days, v.current_fba_stock / v.weighted_velocity - v.inbound_p80_days,
            (v.current_fba_stock + v.inbound_units) / v.weighted_velocity) AS days_of_supply_p80,
    multiIf(v.weighted_velocity <= 0, 999.0,
            v.inbound_p95_days IS NULL, v.current_fba_stock / v.weighted_velocity,
            v.current_fba_stock / v.weighted_velocity < v.inbound_p95_days, v.current_fba_stock / v.weighted_velocity - v.inbound_p95_days,
            (v.current_fba_stock + v.inbound_units) / v.weighted_velocity) AS days_of_supply_p95
  FROM velocity_calculations AS v
),

risk_classification AS (
  SELECT
    d.*,
    CASE
      WHEN d.days_of_supply_p50 < 0 THEN 'high'
      WHEN d.days_of_supply_p80 < 0 THEN 'moderate'
      WHEN d.days_of_supply_p95 < 0 THEN 'low'
      ELSE 'ok'
    END AS stockout_risk_tier,
    CASE
      WHEN d.days_of_supply_p50 < d.min_days_of_supply THEN 'high'
      WHEN d.days_of_supply_p80 < d.min_days_of_supply THEN 'moderate'
      WHEN d.days_of_supply_p95 < d.min_days_of_supply THEN 'low'
      ELSE 'ok'
    END AS supply_buffer_risk_tier,

    -- Velocity thresholds (units/day at which risk boundary is crossed)
    if(d.inbound_p50_days IS NULL, 999.0, d.current_fba_stock / greatest(0.1, d.inbound_p50_days)) AS stockout_critical_velocity_p50,
    if(d.inbound_p80_days IS NULL, 999.0, d.current_fba_stock / greatest(0.1, d.inbound_p80_days)) AS stockout_critical_velocity_p80,
    if(d.inbound_p95_days IS NULL, 999.0, d.current_fba_stock / greatest(0.1, d.inbound_p95_days)) AS stockout_critical_velocity_p95,
    if(d.weighted_velocity > 0, d.current_fba_stock / greatest(0.1, toFloat64(d.min_days_of_supply)), 0.0) AS supply_buffer_critical_velocity
  FROM dos AS d
)

SELECT
  r.company_id AS company_id,
  r.inventory_id AS inventory_id,
  r.sku AS sku,
  r.country_code AS country_code,
  r.child_asin AS child_asin,
  r.parent_asin AS parent_asin,
  r.brand AS brand,
  r.product_family AS product_family,
  r.product_name AS product_name,
  r.snapshot_date AS snapshot_date,
  r.revenue_abcd_class AS revenue_abcd_class,
  r.pareto_abc_class AS pareto_abc_class,

  r.current_fba_stock AS current_fba_stock,
  r.warehouse_stock AS warehouse_stock,
  r.current_fba_stock + r.warehouse_stock AS total_available_stock,
  r.fba_shipments_json AS inbound_shipments_json,
  r.warehouse_balance_details_json AS warehouse_balance_details_json,

  r.sales_velocity_30d AS sales_velocity_30d,
  r.sales_velocity_7d AS sales_velocity_7d,
  r.sales_velocity_3d AS sales_velocity_3d,
  r.weighted_velocity AS weighted_velocity,

  r.inbound_units AS inbound_units,
  r.inbound_p50_days AS inbound_p50_days,
  r.inbound_p80_days AS inbound_p80_days,
  r.inbound_p95_days AS inbound_p95_days,
  r.inbound_shipment_count AS inbound_shipment_count,

  r.days_of_supply_p50 AS days_of_supply_p50,
  r.days_of_supply_p80 AS days_of_supply_p80,
  r.days_of_supply_p95 AS days_of_supply_p95,
  r.fba_days_of_supply AS fba_days_of_supply,

  r.stockout_risk_tier AS stockout_risk_tier,
  r.supply_buffer_risk_tier AS supply_buffer_risk_tier,
  multiIf(r.stockout_risk_tier = 'high', 1, r.stockout_risk_tier = 'moderate', 2, r.stockout_risk_tier = 'low', 3, 4)
    AS stockout_risk_rank,
  multiIf(r.supply_buffer_risk_tier = 'high', 1, r.supply_buffer_risk_tier = 'moderate', 2, r.supply_buffer_risk_tier = 'low', 3, 4)
    AS supply_buffer_risk_rank,

  toJSONString(map(
    'p50_units_per_day', r.stockout_critical_velocity_p50,
    'p80_units_per_day', r.stockout_critical_velocity_p80,
    'p95_units_per_day', r.stockout_critical_velocity_p95
  )) AS stockout_critical_velocity,
  toJSONString(map(
    'p50_units_per_day', r.supply_buffer_critical_velocity,
    'p80_units_per_day', r.supply_buffer_critical_velocity,
    'p95_units_per_day', r.supply_buffer_critical_velocity
  )) AS supply_buffer_critical_velocity,

  concat(
    r.stockout_risk_tier, ' stockout risk / ',
    r.supply_buffer_risk_tier, ' buffer risk (',
    toString(round(r.days_of_supply_p80, 1)), 'd supply at p80)'
  ) AS recommendation
FROM risk_classification AS r
CROSS JOIN params AS p
-- Risk tier filters (stockout_risk_filter and supply_buffer_risk_filter use OR logic)
WHERE (empty(p.stockout_risk_filter) OR has(p.stockout_risk_filter, r.stockout_risk_tier))
   OR (empty(p.supply_buffer_risk_filter) OR has(p.supply_buffer_risk_filter, r.supply_buffer_risk_tier))
ORDER BY {{order_by_clause}}
LIMIT {{limit_top_n}}
