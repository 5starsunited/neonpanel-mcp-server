-- Shipment Arrival Oracle: Monitor in-transit shipments with predictive ETAs
-- Statistical arrival predictions based on historical warehouse-to-warehouse performance

WITH {{fc_region_cte}},

shipments AS (
  -- inventory_shipments_snapshot carries no shipment_type or Amazon FC; both come from
  -- the shipment document. FBA inbound documents name the destination FC, which maps
  -- to a US region (West / Central / East) through fc_region_map.
  SELECT
    s.*,
    CASE ishp.document_type
      WHEN 'App\Models\Amazon\FbaInboundShipment' THEN 'FBA INBOUND'
      WHEN 'App\Models\Amazon\AwdInboundShipment' THEN 'AWD INBOUND'
      ELSE 'REGULAR'
    END AS shipment_type,
    afis.destination_fulfillment_center_id AS destination_fulfillment_center,
    -- The snapshot's shipment_status is generic ("FBA INBOUND"); cancellation and closure
    -- live on the shipment document and the Amazon inbound shipment.
    ishp.status AS document_status_code,
    afis.amazon_status AS amazon_status,
    fcr.fc_state AS destination_state,
    CASE
      WHEN afis.destination_fulfillment_center_id IS NULL THEN NULL
      ELSE COALESCE(fcr.fc_region, 'Unknown')
    END AS destination_region
  FROM neonpanel_iceberg.inventory_shipments_snapshot s
  LEFT JOIN neonpanel_iceberg.inventory_shipments ishp
    ON ishp.id = s.shipment_id
  LEFT JOIN neonpanel_iceberg.amazon_fba_inbound_shipments afis
    ON afis.id = ishp.document_id
   AND ishp.document_type = 'App\Models\Amazon\FbaInboundShipment'
  LEFT JOIN fc_region_map fcr
    ON fcr.fc_name = afis.destination_fulfillment_center_id
  WHERE s.company_id = {{company_id}}
),

-- Lane history: shipped -> arrived days of shipments that were actually received
-- (arrived, with units received) over the last year. Used for p50/p80/p95 ETAs when
-- the snapshot carries none. Same-day transfers (0 days) are bookkeeping moves, not
-- physical transit, and are left out.
lane_samples AS (
  SELECT
    original_warehouse_name,
    destination_warehouse_name,
    COALESCE(destination_region, '-') AS region_key,
    DATE_DIFF('day', CAST(date_shipped AS DATE), CAST(arrived_at AS DATE)) AS transit_days
  FROM shipments
  WHERE arrived_at IS NOT NULL
    AND total_items_received > 0
    AND date_shipped IS NOT NULL
    AND CAST(date_shipped AS DATE) >= DATE_ADD('day', -{{lane_history_days}}, CURRENT_DATE)
    AND shipment_status NOT IN ('CANCELLED', 'DELETED', 'ERROR', 'ABANDONED')
    AND COALESCE(document_status_code, -1) NOT IN (9, 10, 11)
    AND UPPER(COALESCE(amazon_status, '')) NOT IN ('CANCELLED', 'DELETED', 'ERROR', 'ABANDONED')
    AND DATE_DIFF('day', CAST(date_shipped AS DATE), CAST(arrived_at AS DATE)) > 0
),

lane_by_region AS (
  SELECT
    original_warehouse_name,
    destination_warehouse_name,
    region_key,
    COUNT(*) AS sample_size,
    APPROX_PERCENTILE(transit_days, 0.5) AS p50_days,
    APPROX_PERCENTILE(transit_days, 0.8) AS p80_days,
    APPROX_PERCENTILE(transit_days, 0.95) AS p95_days
  FROM lane_samples
  GROUP BY 1, 2, 3
  HAVING COUNT(*) >= {{lane_min_samples}}
),

lane_by_pair AS (
  SELECT
    original_warehouse_name,
    destination_warehouse_name,
    COUNT(*) AS sample_size,
    APPROX_PERCENTILE(transit_days, 0.5) AS p50_days,
    APPROX_PERCENTILE(transit_days, 0.8) AS p80_days,
    APPROX_PERCENTILE(transit_days, 0.95) AS p95_days
  FROM lane_samples
  GROUP BY 1, 2
  HAVING COUNT(*) >= {{lane_min_samples}}
),

-- Fallback for lanes without enough history (e.g. a new origin): every origin into the
-- same destination warehouse, by destination region, then the whole destination.
dest_by_region AS (
  SELECT
    destination_warehouse_name,
    region_key,
    COUNT(*) AS sample_size,
    APPROX_PERCENTILE(transit_days, 0.5) AS p50_days,
    APPROX_PERCENTILE(transit_days, 0.8) AS p80_days,
    APPROX_PERCENTILE(transit_days, 0.95) AS p95_days
  FROM lane_samples
  GROUP BY 1, 2
  HAVING COUNT(*) >= {{lane_min_samples}}
),

dest_all AS (
  SELECT
    destination_warehouse_name,
    COUNT(*) AS sample_size,
    APPROX_PERCENTILE(transit_days, 0.5) AS p50_days,
    APPROX_PERCENTILE(transit_days, 0.8) AS p80_days,
    APPROX_PERCENTILE(transit_days, 0.95) AS p95_days
  FROM lane_samples
  GROUP BY 1
  HAVING COUNT(*) >= {{lane_min_samples}}
),

with_etas AS (
  SELECT
    s.*,
    CAST(s.date_shipped AS DATE) AS shipped_date,
    -- Received shipments stop the clock at arrival
    DATE_DIFF('day', CAST(s.date_shipped AS DATE), COALESCE(CAST(s.arrived_at AS DATE), CURRENT_DATE)) AS days_in_transit,
    CASE
      WHEN s.p80_eta IS NOT NULL THEN 'snapshot'
      WHEN lr.p80_days IS NOT NULL THEN 'lane_history_region'
      WHEN lp.p80_days IS NOT NULL THEN 'lane_history'
      WHEN dr.p80_days IS NOT NULL THEN 'destination_history_region'
      WHEN da.p80_days IS NOT NULL THEN 'destination_history'
      ELSE NULL
    END AS eta_source,
    COALESCE(lr.sample_size, lp.sample_size, dr.sample_size, da.sample_size) AS lane_sample_size,
    COALESCE(lr.p50_days, lp.p50_days, dr.p50_days, da.p50_days) AS lane_p50_days,
    COALESCE(lr.p80_days, lp.p80_days, dr.p80_days, da.p80_days) AS lane_p80_days,
    COALESCE(lr.p95_days, lp.p95_days, dr.p95_days, da.p95_days) AS lane_p95_days
  FROM shipments s
  LEFT JOIN lane_by_region lr
    ON lr.original_warehouse_name = s.original_warehouse_name
   AND lr.destination_warehouse_name = s.destination_warehouse_name
   AND lr.region_key = COALESCE(s.destination_region, '-')
  LEFT JOIN lane_by_pair lp
    ON lp.original_warehouse_name = s.original_warehouse_name
   AND lp.destination_warehouse_name = s.destination_warehouse_name
  LEFT JOIN dest_by_region dr
    ON dr.destination_warehouse_name = s.destination_warehouse_name
   AND dr.region_key = COALESCE(s.destination_region, '-')
  LEFT JOIN dest_all da
    ON da.destination_warehouse_name = s.destination_warehouse_name
),

enriched AS (
  SELECT
    e.shipment_id,
    e.shipment_name,
    e.ref_number,
    e.shipment_type,
    e.shipment_status,
    e.document_status_code,
    e.amazon_status,
    e.original_warehouse_name,
    e.destination_warehouse_name,
    e.destination_fulfillment_center,
    e.destination_state,
    e.destination_region,
    e.origin_country_code,
    e.destination_country_code,
    e.date_shipped,
    e.days_in_transit,
    e.tracked_eta,
    e.first_tracked_eta,
    e.signals,
    e.arrived_at,
    e.total_items_received,
    e.shipment_tracking_details,
    e.eta_source,
    e.lane_sample_size,
    e.lane_p50_days,
    e.lane_p80_days,
    e.lane_p95_days,
    -- Terminal shipments (closed / cancelled / abandoned) still show up through search or
    -- include_terminal_status, but are never late, overdue or urgent.
    (COALESCE(e.document_status_code, -1) IN (8, 9, 10, 11)
      OR UPPER(COALESCE(e.amazon_status, '')) IN ('CLOSED', 'CANCELLED', 'DELETED', 'ERROR', 'ABANDONED')
      OR e.shipment_status IN ('CLOSED', 'CANCELLED', 'DELETED', 'ERROR', 'ABANDONED')) AS is_terminal,
    COALESCE(e.p50_eta, DATE_ADD('day', e.lane_p50_days, e.shipped_date)) AS p50_eta,
    COALESCE(e.p80_eta, DATE_ADD('day', e.lane_p80_days, e.shipped_date)) AS p80_eta,
    COALESCE(e.p95_eta, DATE_ADD('day', e.lane_p95_days, e.shipped_date)) AS p95_eta
  FROM with_etas e
),

scored AS (
  SELECT
    s.*,
    -- Delay: days beyond P80. Carrier ETA when there is one; otherwise an in-transit
    -- shipment already past its P80 date is late by (today - P80).
    CASE
      WHEN s.is_terminal THEN NULL
      WHEN s.tracked_eta IS NOT NULL AND s.p80_eta IS NOT NULL
      THEN DATE_DIFF('day', s.p80_eta, s.tracked_eta)
      WHEN s.arrived_at IS NULL AND s.p80_eta IS NOT NULL AND CURRENT_DATE > s.p80_eta
      THEN DATE_DIFF('day', s.p80_eta, CURRENT_DATE)
      ELSE NULL
    END AS delay_days,
    -- Overdue: still open past the P95 date. Usually arrived but never received/closed.
    CASE
      WHEN s.is_terminal THEN FALSE
      WHEN s.arrived_at IS NULL AND s.p95_eta IS NOT NULL AND CURRENT_DATE > s.p95_eta
      THEN TRUE
      ELSE FALSE
    END AS is_overdue
  FROM enriched s
)

SELECT
  s.shipment_id,
  s.shipment_name,
  s.ref_number,
  s.shipment_type,
  s.shipment_status,
  s.amazon_status,
  s.original_warehouse_name,
  s.destination_warehouse_name,
  s.destination_fulfillment_center,
  s.destination_state,
  s.destination_region,
  s.origin_country_code,
  s.destination_country_code,
  s.date_shipped,
  s.days_in_transit,

  -- Carrier tracking data
  s.tracked_eta,
  s.first_tracked_eta,

  -- Statistical ETA predictions (snapshot, else lane history)
  s.p50_eta,
  s.p80_eta,
  s.p95_eta,
  s.eta_source,
  s.lane_sample_size,
  s.lane_p50_days,
  s.lane_p80_days,
  s.lane_p95_days,

  -- Historical data quality indicators
  CASE WHEN s.p80_eta IS NOT NULL THEN TRUE ELSE FALSE END AS has_historical_data,

  s.delay_days,
  s.is_overdue,
  s.is_terminal,

  -- Urgency score: combines delay severity and time in transit (max 100)
  CASE
    WHEN s.is_terminal THEN 0  -- closed / cancelled / abandoned: nothing to chase
    WHEN s.arrived_at IS NOT NULL AND (s.total_items_received IS NULL OR s.total_items_received = 0) THEN 100  -- Ghost shipment = highest urgency
    WHEN s.arrived_at IS NOT NULL THEN 0  -- received: nothing to chase
    ELSE LEAST(100, GREATEST(0,
      -- Delay component (0-50 points): days past P80
      LEAST(50, COALESCE(GREATEST(0, s.delay_days), 0) * 5) +
      -- Time in transit component (0-50 points)
      CASE
        WHEN s.days_in_transit > 30 THEN 50
        WHEN s.days_in_transit > 14 THEN 30
        WHEN s.days_in_transit > 7 THEN 15
        ELSE 0
      END
    ))
  END AS urgency_score,

  -- Actionable signals
  s.signals,

  -- Arrival and receipt status
  s.arrived_at,
  s.total_items_received,

  -- Tracking details (JSON)
  s.shipment_tracking_details

FROM scored s

WHERE {{shipment_type_filter}}
  AND {{shipment_status_filter}}
  AND {{destination_warehouse_filter}}
  AND {{original_warehouse_filter}}
  AND {{origin_country_filter}}
  AND {{destination_country_filter}}
  AND {{destination_region_filter}}
  AND {{destination_fc_filter}}
  AND {{delay_threshold_filter}}
  AND {{min_days_in_transit_filter}}
  AND {{exclude_received_filter}}
  AND {{signal_filter}}
  AND {{shipped_after_filter}}
  AND {{shipped_before_filter}}
  AND {{eta_before_filter}}
  AND {{search_filter}}
  AND {{sku_filter}}

ORDER BY {{sort_clause}}
LIMIT {{limit}}
