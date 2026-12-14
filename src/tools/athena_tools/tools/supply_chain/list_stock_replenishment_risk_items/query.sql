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

warehouse_entries AS (
  SELECT
    ib.inventory_id,
    lower(trim(coalesce(json_extract_scalar(w.x, '$.warehouse_name'), ''))) AS warehouse_name,
    coalesce(try_cast(json_extract_scalar(w.x, '$.balance_quantity') AS double), 0.0) AS balance_quantity
  FROM inventory_base AS ib
  CROSS JOIN UNNEST(CAST(json_parse(ib.warehouse_balance_details_json) AS ARRAY(JSON))) AS w (x)
),

warehouse_summary AS (
  SELECT
    inventory_id,
    sum(CASE WHEN warehouse_name IN ('transfer', 'transfer warehouse') THEN balance_quantity ELSE 0.0 END)
      AS warehouse_transfer_stock,
    sum(CASE WHEN warehouse_name IN ('transfer', 'transfer warehouse') THEN 0.0 ELSE balance_quantity END)
      AS warehouse_stock
  FROM warehouse_entries
  GROUP BY inventory_id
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
  SELECT w.inventory_id, w.ref, w.qty, w.scenario, w.wait_days,
         sum(w.qty) OVER (PARTITION BY w.inventory_id, w.scenario ORDER BY w.wait_days
                          ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_units,
         sum(w.qty) OVER (PARTITION BY w.inventory_id, w.scenario) AS fresh_units
  FROM (
    SELECT t.inventory_id, t.ref, t.qty, s.scenario,
           greatest(0.0, CASE s.scenario
                           WHEN 'p50' THEN CASE WHEN t.p50 > 0 THEN t.p50 ELSE t.p80 END
                           WHEN 'p80' THEN t.p80
                           ELSE CASE WHEN t.p95 > 0 THEN t.p95 ELSE t.p80 END
                         END - t.days_since_shipped) + p.p80_arrival_buffer_days AS wait_days
    FROM timed_entries AS t
    CROSS JOIN params AS p
    CROSS JOIN UNNEST(ARRAY['p50', 'p80', 'p95']) AS s (scenario)
    WHERE t.is_fresh AND t.qty > 0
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
    sum(CASE WHEN e.days_since_shipped IS NOT NULL AND e.p80 > 0
                   AND e.days_since_shipped <= greatest(e.p80, e.p95)
             THEN e.qty ELSE 0.0 END) AS inbound_forecastable_units,
    sum(CASE WHEN e.days_since_shipped IS NULL OR e.p80 <= 0
                   OR e.days_since_shipped > greatest(e.p80, e.p95)
             THEN e.qty ELSE 0.0 END) AS inbound_unestimated_units,
    count(DISTINCT e.ref) AS inbound_shipment_count,
    sum(CASE WHEN e.days_since_shipped IS NOT NULL AND e.p80 > 0 AND e.days_since_shipped > greatest(e.p80, e.p95)
             THEN e.qty ELSE 0.0 END) AS inbound_overdue_units,
    count_if(e.days_since_shipped IS NOT NULL AND e.p80 > 0
             AND e.days_since_shipped <= greatest(e.p80, e.p95) AND e.qty > 0) AS timed_count
  FROM inbound_entries AS e
  GROUP BY e.inventory_id
),

scenario_events AS (
  SELECT
    inventory_id,
    scenario,
    array_agg(
      CAST(ROW(wait_days, qty) AS ROW(arrival_day double, qty double))
      ORDER BY wait_days, ref
    ) AS events
  FROM waits
  GROUP BY inventory_id, scenario
),

arrival_days AS (
  SELECT inventory_id, scenario, wait_days, sum(qty) AS qty
  FROM waits
  GROUP BY inventory_id, scenario, wait_days
),

-- Stock that must last until each arrival day: FBA stock plus units arriving strictly earlier.
-- Units landing on that day cannot cover the days before it.
arrival_prefixes AS (
  SELECT
    a.inventory_id,
    a.scenario,
    a.wait_days,
    v.current_fba_stock + coalesce(sum(a.qty) OVER (
      PARTITION BY a.inventory_id, a.scenario ORDER BY a.wait_days
      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
    ), 0.0) AS cumulative_units
  FROM arrival_days AS a
  JOIN inventory_base AS v ON v.inventory_id = a.inventory_id
),

scenario_critical_velocities AS (
  SELECT
    inventory_id,
    min(cumulative_units / wait_days) FILTER (WHERE scenario = 'p50' AND wait_days > 0) AS critical_velocity_p50,
    min(cumulative_units / wait_days) FILTER (WHERE scenario = 'p80' AND wait_days > 0) AS critical_velocity_p80,
    min(cumulative_units / wait_days) FILTER (WHERE scenario = 'p95' AND wait_days > 0) AS critical_velocity_p95
  FROM arrival_prefixes
  GROUP BY inventory_id
),

-- No valid ETA is treated as unknown, not as an arrival today.
inbound_timing AS (
  SELECT
    ib.*,
    coalesce(ws.warehouse_stock, 0.0) AS warehouse_stock,
    coalesce(ws.warehouse_transfer_stock, 0.0) AS warehouse_transfer_stock,
    coalesce(s.inbound_overdue_units, 0.0) AS inbound_overdue_units,
    coalesce(s.inbound_units, 0.0) AS inbound_units_total,
    coalesce(s.inbound_forecastable_units, 0.0) AS inbound_forecastable_units,
    coalesce(s.inbound_unestimated_units, 0.0) AS inbound_unestimated_units,
    coalesce(s.inbound_shipment_count, 0) AS inbound_shipment_count_total,
    CASE WHEN m.median_wait_p50 IS NOT NULL THEN m.median_wait_p50 WHEN s.timed_count > 0 THEN 0.0 END AS median_wait_p50,
    CASE WHEN m.median_wait_p80 IS NOT NULL THEN m.median_wait_p80 WHEN s.timed_count > 0 THEN 0.0 END AS median_wait_p80,
    CASE WHEN m.median_wait_p95 IS NOT NULL THEN m.median_wait_p95 WHEN s.timed_count > 0 THEN 0.0 END AS median_wait_p95
  FROM inventory_base AS ib
  LEFT JOIN warehouse_summary AS ws ON ws.inventory_id = ib.inventory_id
  LEFT JOIN inbound_summary AS s ON s.inventory_id = ib.inventory_id
  LEFT JOIN median_waits AS m ON m.inventory_id = ib.inventory_id
),

velocity_calculations AS (
  SELECT
    ia.*,
    p.min_days_of_supply AS min_days_of_supply,

    ia.inbound_units_total AS inbound_units,
    ia.inbound_shipment_count_total AS inbound_shipment_count,
    -- Median wait until half the forecastable inbound units arrive; the delay buffer is additive.
    -- NULL when nothing inbound has a usable estimate.
    CASE WHEN ia.median_wait_p50 IS NOT NULL THEN ia.median_wait_p50 END AS inbound_p50_days,
    CASE WHEN ia.median_wait_p80 IS NOT NULL THEN ia.median_wait_p80 END AS inbound_p80_days,
    CASE WHEN ia.median_wait_p95 IS NOT NULL THEN ia.median_wait_p95 END AS inbound_p95_days,

    p.weight_30d * ia.sales_velocity_30d + p.weight_7d * ia.sales_velocity_7d + p.weight_3d * ia.sales_velocity_3d
      AS weighted_velocity,
    CASE WHEN p.include_warehouse_stock THEN ia.current_fba_stock + ia.warehouse_stock ELSE ia.current_fba_stock END AS total_available_stock
  FROM inbound_timing AS ia
  CROSS JOIN params AS p
),

scenario_forecasts AS (
  SELECT
    v.inventory_id,
    s.scenario,
    CASE WHEN v.weighted_velocity <= 0 OR v.inbound_forecastable_units = 0 THEN NULL
         ELSE reduce(
           coalesce(e.events, CAST(ARRAY[] AS ARRAY(ROW(arrival_day double, qty double)))),
           CAST(ROW(v.current_fba_stock, 0.0, 0.0) AS ROW(stock double, last_day double, gap_days double)),
           (state, event) -> CAST(ROW(
             greatest(0.0, state.stock - v.weighted_velocity * greatest(0.0, event.arrival_day - state.last_day))
               + event.qty,
             event.arrival_day,
             state.gap_days + greatest(
               0.0,
               event.arrival_day - state.last_day - state.stock / v.weighted_velocity
             )
           ) AS ROW(stock double, last_day double, gap_days double)),
           state -> state.gap_days
         )
    END AS stockout_gap_days
  FROM velocity_calculations AS v
  CROSS JOIN UNNEST(ARRAY['p50', 'p80', 'p95']) AS s (scenario)
  LEFT JOIN scenario_events AS e
    ON e.inventory_id = v.inventory_id AND e.scenario = s.scenario
),

scenario_metrics AS (
  SELECT
    inventory_id,
    max(stockout_gap_days) FILTER (WHERE scenario = 'p50') AS stockout_gap_days_p50,
    max(stockout_gap_days) FILTER (WHERE scenario = 'p80') AS stockout_gap_days_p80,
    max(stockout_gap_days) FILTER (WHERE scenario = 'p95') AS stockout_gap_days_p95
  FROM scenario_forecasts
  GROUP BY inventory_id
),

forecast_summary AS (
  SELECT
    v.*,
    m.stockout_gap_days_p50,
    m.stockout_gap_days_p80,
    m.stockout_gap_days_p95,
    c.critical_velocity_p50,
    c.critical_velocity_p80,
    c.critical_velocity_p95,
    CASE WHEN v.weighted_velocity > 0 THEN v.current_fba_stock / v.weighted_velocity END AS fba_days_of_supply,
    CASE WHEN v.weighted_velocity > 0
         THEN (v.current_fba_stock + v.inbound_forecastable_units) / v.weighted_velocity END AS total_supply_days
  FROM velocity_calculations AS v
  LEFT JOIN scenario_metrics AS m ON m.inventory_id = v.inventory_id
  LEFT JOIN scenario_critical_velocities AS c ON c.inventory_id = v.inventory_id
),

risk_classification AS (
  SELECT
    d.*,
    CASE
      WHEN d.weighted_velocity <= 0 THEN 'ok'
      WHEN d.stockout_gap_days_p50 > 0 THEN 'high'
      WHEN d.stockout_gap_days_p80 > 0 THEN 'moderate'
      WHEN d.stockout_gap_days_p95 > 0 THEN 'low'
      WHEN d.inbound_forecastable_units = 0 OR d.inbound_unestimated_units > 0 THEN 'unknown'
      ELSE 'ok'
    END AS stockout_risk_tier,
    CASE
      WHEN d.weighted_velocity <= 0 THEN 'ok'
      WHEN d.total_supply_days < d.min_days_of_supply THEN 'high'
      WHEN d.fba_days_of_supply < d.min_days_of_supply THEN 'moderate'
      ELSE 'ok'
    END AS supply_buffer_risk_tier,

    -- Velocity thresholds (units/day at which risk boundary is crossed)
    d.critical_velocity_p50 AS stockout_critical_velocity_p50,
    d.critical_velocity_p80 AS stockout_critical_velocity_p80,
    d.critical_velocity_p95 AS stockout_critical_velocity_p95,
    CASE WHEN d.weighted_velocity > 0
         THEN (d.current_fba_stock + d.inbound_forecastable_units) / greatest(0.1, CAST(d.min_days_of_supply AS double))
         ELSE 0.0 END AS supply_buffer_critical_velocity
  FROM forecast_summary AS d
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
  r.warehouse_transfer_stock AS warehouse_transfer_stock,
  r.total_available_stock AS total_available_stock,
  r.fba_shipments_json AS inbound_shipments_json,
  r.warehouse_balance_details_json AS warehouse_balance_details_json,

  r.sales_velocity_30d AS sales_velocity_30d,
  r.sales_velocity_7d AS sales_velocity_7d,
  r.sales_velocity_3d AS sales_velocity_3d,
  r.weighted_velocity AS weighted_velocity,

  r.inbound_units AS inbound_units,
  r.inbound_forecastable_units AS inbound_forecastable_units,
  r.inbound_unestimated_units AS inbound_unestimated_units,
  r.inbound_p50_days AS inbound_p50_days,
  r.inbound_p80_days AS inbound_p80_days,
  r.inbound_p95_days AS inbound_p95_days,
  r.inbound_shipment_count AS inbound_shipment_count,
  r.inbound_overdue_units AS inbound_overdue_units,

  r.stockout_gap_days_p50 AS stockout_gap_days_p50,
  r.stockout_gap_days_p80 AS stockout_gap_days_p80,
  r.stockout_gap_days_p95 AS stockout_gap_days_p95,
  CAST(NULL AS double) AS days_of_supply_p50,
  CAST(NULL AS double) AS days_of_supply_p80,
  CAST(NULL AS double) AS days_of_supply_p95,
  r.fba_days_of_supply AS fba_days_of_supply,
  r.total_supply_days AS total_supply_days,

  r.stockout_risk_tier AS stockout_risk_tier,
  r.supply_buffer_risk_tier AS supply_buffer_risk_tier,
  CASE r.stockout_risk_tier WHEN 'high' THEN 1 WHEN 'moderate' THEN 2 WHEN 'low' THEN 3 WHEN 'ok' THEN 4 ELSE 5 END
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
    CASE WHEN r.stockout_gap_days_p80 IS NULL THEN 'unknown p80 timing'
         ELSE concat(regexp_replace(format('%.1f', r.stockout_gap_days_p80), '\.0$', ''), 'd p80 stockout gap')
    END, ')'
  ) AS recommendation
FROM risk_classification AS r
CROSS JOIN params AS p
-- Risk tier filters (stockout_risk_filter and supply_buffer_risk_filter use OR logic)
WHERE (cardinality(p.stockout_risk_filter) = 0 AND cardinality(p.supply_buffer_risk_filter) = 0)
   OR contains(p.stockout_risk_filter, r.stockout_risk_tier)
   OR contains(p.supply_buffer_risk_filter, r.supply_buffer_risk_tier)
ORDER BY {{order_by_clause}}
LIMIT {{limit_top_n}}
