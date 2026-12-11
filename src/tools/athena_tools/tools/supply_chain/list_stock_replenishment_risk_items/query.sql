-- Tool: supply_chain_list_stock_replenishment_risk_items
-- Identifies items at stockout or days-of-supply risk using probabilistic inbound arrival (p50/p80/p95).
-- Source: lakehouse lh_marts.inventory_planning_core (Athena), rebuilt hourly by the lakehouse MERGE
-- service; it replaces ClickHouse etl.inventory_planning_snapshot (a view over etl.inventory_planning_core).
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
    CAST({{min_days_of_supply}} AS bigint) AS min_days_of_supply,
    CAST({{p80_arrival_buffer_days}} AS double) AS p80_arrival_buffer_days,
    {{include_warehouse_stock}} AS include_warehouse_stock,
    {{stockout_risk_filter_array}} AS stockout_risk_filter,
    {{supply_buffer_risk_filter_array}} AS supply_buffer_risk_filter,

    -- Velocity weighting (individual weights)
    CAST({{weight_30d}} AS double) AS weight_30d,
    CAST({{weight_7d}} AS double) AS weight_7d,
    CAST({{weight_3d}} AS double) AS weight_3d
),

inventory_base AS (
  SELECT
    CAST(pil.company_id AS bigint) AS company_id,
    CAST(pil.inventory_id AS bigint) AS inventory_id,
    pil.sku AS sku,
    pil.country_code AS country_code,
    pil.child_asin AS child_asin,
    pil.parent_asin AS parent_asin,
    pil.brand AS brand,
    pil.product_family AS product_family,
    pil.product_name AS product_name,
    concat(pil.year, '-', lpad(pil.month, 2, '0'), '-', lpad(pil.day, 2, '0')) AS snapshot_date,

    -- FBA stock components
    coalesce(CAST(pil.inbound AS double), 0.0) AS fba_inbound,
    coalesce(CAST(pil.available AS double), 0.0) + coalesce(CAST(pil.fc_transfer AS double), 0.0)
      + coalesce(CAST(pil.fc_processing AS double), 0.0) AS current_fba_stock,

    -- Warehouse stock
    coalesce(CAST(pil.total_balance_quantity AS double), 0.0) AS warehouse_stock,
    coalesce(pil.warehouse_balance_details_json, '[]') AS warehouse_balance_details_json,

    -- Sales velocity (precalculated windows)
    coalesce(CAST(pil.avg_units_30d AS double), 0.0) AS sales_velocity_30d,
    coalesce(CAST(pil.avg_units_7d AS double), 0.0) AS sales_velocity_7d,
    coalesce(CAST(pil.avg_units_3d AS double), 0.0) AS sales_velocity_3d,

    -- Revenue class, ranked company-wide by the snapshot
    pil.revenue_abcd_class AS revenue_abcd_class,
    pil.pareto_abc_class AS pareto_abc_class,

    -- Inbound shipments
    coalesce(pil.fba_shipments_json, '[]') AS fba_shipments_json
  FROM lh_marts.inventory_planning_core AS pil
  CROSS JOIN params AS p
  WHERE contains(p.company_ids, CAST(pil.company_id AS bigint))
    AND (cardinality(p.skus) = 0 OR contains(p.skus, pil.sku))
    AND (cardinality(p.inventory_ids) = 0 OR contains(p.inventory_ids, CAST(pil.inventory_id AS varchar)))
    AND (cardinality(p.asins) = 0 OR contains(p.asins, pil.child_asin))
    AND (cardinality(p.parent_asins) = 0 OR contains(p.parent_asins, pil.parent_asin))
    AND (cardinality(p.brands) = 0 OR contains(p.brands, pil.brand))
    AND (cardinality(p.product_families) = 0 OR contains(p.product_families, pil.product_family))
    AND (cardinality(p.countries) = 0 OR contains(p.countries, pil.country_code))
    AND (cardinality(p.revenue_abcd_classes) = 0 OR contains(p.revenue_abcd_classes, pil.revenue_abcd_class))
),

-- One row per fba_shipments_json entry: days since shipped, lane lead times p50/p80/p95 (counted from
-- the ship date) and qty. Missing p50/p95 fall back to p80.
inbound_entries AS (
  SELECT
    ib.inventory_id,
    json_extract_scalar(e.x, '$.ref') AS ref,
    CAST(coalesce(try_cast(json_extract_scalar(e.x, '$.qty') AS bigint), 0) AS double) AS qty,
    date_diff('day', try_cast(substr(json_extract_scalar(e.x, '$.shipped'), 1, 10) AS date), current_date) AS days_since_shipped,
    coalesce(try_cast(json_extract_scalar(e.x, '$.p50_days') AS double), 0.0) AS p50,
    coalesce(try_cast(json_extract_scalar(e.x, '$.p80_days') AS double), 0.0) AS p80,
    coalesce(try_cast(json_extract_scalar(e.x, '$.p95_days') AS double), 0.0) AS p95
  FROM inventory_base AS ib
  CROSS JOIN UNNEST(CAST(json_parse(ib.fba_shipments_json) AS ARRAY(JSON))) AS e (x)
),

-- Timed entries have a ship date and a p80 lead time. Entries already older than their worst-case
-- lead time are overdue: they stay in inbound_units but are left out of timing, so a few stale
-- leftovers cannot pull the arrival to 0 days.
timed_entries AS (
  SELECT t.*, t.days_since_shipped <= greatest(t.p80, t.p95) AS is_fresh
  FROM inbound_entries AS t
  WHERE t.days_since_shipped IS NOT NULL AND t.p80 > 0
),

-- Days still to wait per scenario for fresh entries, with units-weighted running totals.
waits AS (
  SELECT w.inventory_id, w.scenario, w.wait_days,
         sum(w.qty) OVER (PARTITION BY w.inventory_id, w.scenario ORDER BY w.wait_days
                          ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_units,
         sum(w.qty) OVER (PARTITION BY w.inventory_id, w.scenario) AS fresh_units
  FROM (
    SELECT t.inventory_id, t.qty, s.scenario,
           greatest(0.0, CASE s.scenario
                           WHEN 'p50' THEN CASE WHEN t.p50 > 0 THEN t.p50 ELSE t.p80 END
                           WHEN 'p80' THEN t.p80
                           ELSE CASE WHEN t.p95 > 0 THEN t.p95 ELSE t.p80 END
                         END - t.days_since_shipped) AS wait_days
    FROM timed_entries AS t
    CROSS JOIN UNNEST(ARRAY['p50', 'p80', 'p95']) AS s (scenario)
    WHERE t.is_fresh
  ) AS w
),

-- Units-weighted median wait: the first wait at which the running units reach half the total.
median_waits AS (
  SELECT inventory_id,
         coalesce(min(wait_days) FILTER (WHERE scenario = 'p50' AND running_units * 2 >= fresh_units),
                  min(wait_days) FILTER (WHERE scenario = 'p50')) AS median_wait_p50,
         coalesce(min(wait_days) FILTER (WHERE scenario = 'p80' AND running_units * 2 >= fresh_units),
                  min(wait_days) FILTER (WHERE scenario = 'p80')) AS median_wait_p80,
         coalesce(min(wait_days) FILTER (WHERE scenario = 'p95' AND running_units * 2 >= fresh_units),
                  min(wait_days) FILTER (WHERE scenario = 'p95')) AS median_wait_p95
  FROM waits
  GROUP BY inventory_id
),

inbound_summary AS (
  SELECT
    e.inventory_id,
    sum(e.qty) AS inbound_units,
    count(DISTINCT e.ref) AS inbound_shipment_count,
    sum(CASE WHEN e.days_since_shipped IS NOT NULL AND e.p80 > 0 AND e.days_since_shipped > greatest(e.p80, e.p95)
             THEN e.qty ELSE 0.0 END) AS inbound_overdue_units,
    count_if(e.days_since_shipped IS NOT NULL AND e.p80 > 0) AS timed_count
  FROM inbound_entries AS e
  GROUP BY e.inventory_id
),

-- No fresh entries but overdue ones -> 0 (due any day). Nothing timed -> NULL.
inbound_timing AS (
  SELECT
    ib.*,
    coalesce(s.inbound_overdue_units, 0.0) AS inbound_overdue_units,
    coalesce(s.inbound_units, 0.0) AS inbound_units_total,
    coalesce(s.inbound_shipment_count, 0) AS inbound_shipment_count_total,
    CASE WHEN m.median_wait_p50 IS NOT NULL THEN m.median_wait_p50 WHEN s.timed_count > 0 THEN 0.0 END AS median_wait_p50,
    CASE WHEN m.median_wait_p80 IS NOT NULL THEN m.median_wait_p80 WHEN s.timed_count > 0 THEN 0.0 END AS median_wait_p80,
    CASE WHEN m.median_wait_p95 IS NOT NULL THEN m.median_wait_p95 WHEN s.timed_count > 0 THEN 0.0 END AS median_wait_p95
  FROM inventory_base AS ib
  LEFT JOIN inbound_summary AS s ON s.inventory_id = ib.inventory_id
  LEFT JOIN median_waits AS m ON m.inventory_id = ib.inventory_id
),

velocity_calculations AS (
  SELECT
    ia.*,
    p.min_days_of_supply AS min_days_of_supply,

    ia.inbound_units_total AS inbound_units,
    ia.inbound_shipment_count_total AS inbound_shipment_count,
    -- Days until half the timed inbound units arrive, less the optional buffer.
    -- NULL when nothing inbound has a usable estimate.
    CASE WHEN ia.median_wait_p50 IS NOT NULL THEN greatest(0.0, ia.median_wait_p50 - p.p80_arrival_buffer_days) END AS inbound_p50_days,
    CASE WHEN ia.median_wait_p80 IS NOT NULL THEN greatest(0.0, ia.median_wait_p80 - p.p80_arrival_buffer_days) END AS inbound_p80_days,
    CASE WHEN ia.median_wait_p95 IS NOT NULL THEN greatest(0.0, ia.median_wait_p95 - p.p80_arrival_buffer_days) END AS inbound_p95_days,

    p.weight_30d * ia.sales_velocity_30d + p.weight_7d * ia.sales_velocity_7d + p.weight_3d * ia.sales_velocity_3d
      AS weighted_velocity,
    CASE WHEN p.include_warehouse_stock THEN ia.current_fba_stock + ia.warehouse_stock ELSE ia.current_fba_stock END AS total_available_stock
  FROM inbound_timing AS ia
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
    CASE WHEN v.weighted_velocity > 0 THEN v.current_fba_stock / v.weighted_velocity ELSE 999.0 END AS fba_days_of_supply,
    CASE WHEN v.weighted_velocity <= 0 THEN 999.0
         WHEN v.inbound_p50_days IS NULL THEN v.current_fba_stock / v.weighted_velocity
         WHEN v.current_fba_stock / v.weighted_velocity < v.inbound_p50_days THEN v.current_fba_stock / v.weighted_velocity - v.inbound_p50_days
         ELSE (v.current_fba_stock + v.inbound_units) / v.weighted_velocity END AS days_of_supply_p50,
    CASE WHEN v.weighted_velocity <= 0 THEN 999.0
         WHEN v.inbound_p80_days IS NULL THEN v.current_fba_stock / v.weighted_velocity
         WHEN v.current_fba_stock / v.weighted_velocity < v.inbound_p80_days THEN v.current_fba_stock / v.weighted_velocity - v.inbound_p80_days
         ELSE (v.current_fba_stock + v.inbound_units) / v.weighted_velocity END AS days_of_supply_p80,
    CASE WHEN v.weighted_velocity <= 0 THEN 999.0
         WHEN v.inbound_p95_days IS NULL THEN v.current_fba_stock / v.weighted_velocity
         WHEN v.current_fba_stock / v.weighted_velocity < v.inbound_p95_days THEN v.current_fba_stock / v.weighted_velocity - v.inbound_p95_days
         ELSE (v.current_fba_stock + v.inbound_units) / v.weighted_velocity END AS days_of_supply_p95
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
    CASE WHEN d.inbound_p50_days IS NULL THEN 999.0 ELSE d.current_fba_stock / greatest(0.1, d.inbound_p50_days) END AS stockout_critical_velocity_p50,
    CASE WHEN d.inbound_p80_days IS NULL THEN 999.0 ELSE d.current_fba_stock / greatest(0.1, d.inbound_p80_days) END AS stockout_critical_velocity_p80,
    CASE WHEN d.inbound_p95_days IS NULL THEN 999.0 ELSE d.current_fba_stock / greatest(0.1, d.inbound_p95_days) END AS stockout_critical_velocity_p95,
    CASE WHEN d.weighted_velocity > 0 THEN d.current_fba_stock / greatest(0.1, CAST(d.min_days_of_supply AS double)) ELSE 0.0 END AS supply_buffer_critical_velocity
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
  r.inbound_overdue_units AS inbound_overdue_units,

  r.days_of_supply_p50 AS days_of_supply_p50,
  r.days_of_supply_p80 AS days_of_supply_p80,
  r.days_of_supply_p95 AS days_of_supply_p95,
  r.fba_days_of_supply AS fba_days_of_supply,

  r.stockout_risk_tier AS stockout_risk_tier,
  r.supply_buffer_risk_tier AS supply_buffer_risk_tier,
  CASE r.stockout_risk_tier WHEN 'high' THEN 1 WHEN 'moderate' THEN 2 WHEN 'low' THEN 3 ELSE 4 END
    AS stockout_risk_rank,
  CASE r.supply_buffer_risk_tier WHEN 'high' THEN 1 WHEN 'moderate' THEN 2 WHEN 'low' THEN 3 ELSE 4 END
    AS supply_buffer_risk_rank,

  json_format(CAST(CAST(ROW(r.stockout_critical_velocity_p50, r.stockout_critical_velocity_p80, r.stockout_critical_velocity_p95)
    AS ROW(p50_units_per_day double, p80_units_per_day double, p95_units_per_day double)) AS JSON)) AS stockout_critical_velocity,
  json_format(CAST(CAST(ROW(r.supply_buffer_critical_velocity, r.supply_buffer_critical_velocity, r.supply_buffer_critical_velocity)
    AS ROW(p50_units_per_day double, p80_units_per_day double, p95_units_per_day double)) AS JSON)) AS supply_buffer_critical_velocity,

  concat(
    r.stockout_risk_tier, ' stockout risk / ',
    r.supply_buffer_risk_tier, ' buffer risk (',
    regexp_replace(format('%.1f', r.days_of_supply_p80), '\.0$', ''), 'd supply at p80)'
  ) AS recommendation
FROM risk_classification AS r
CROSS JOIN params AS p
-- Risk tier filters (stockout_risk_filter and supply_buffer_risk_filter use OR logic)
WHERE (cardinality(p.stockout_risk_filter) = 0 AND cardinality(p.supply_buffer_risk_filter) = 0)
   OR contains(p.stockout_risk_filter, r.stockout_risk_tier)
   OR contains(p.supply_buffer_risk_filter, r.supply_buffer_risk_tier)
ORDER BY {{order_by_clause}}
LIMIT {{limit_top_n}}
