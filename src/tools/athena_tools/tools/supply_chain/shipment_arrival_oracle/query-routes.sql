-- Shipment Arrival Oracle: Route Aggregation Mode
-- Aggregates shipment performance by origin→destination warehouse pairs
-- (optionally split by the Amazon destination region of FBA inbound shipments)

WITH {{fc_region_cte}},

shipments AS (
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
)

SELECT
  s.original_warehouse_name AS origin_warehouse,
  s.destination_warehouse_name AS destination_warehouse,
  {{route_region_select}} AS destination_region,
  s.origin_country_code,
  s.destination_country_code,

  -- Shipment counts
  COUNT(*) AS total_shipments,
  COUNT(CASE WHEN s.arrived_at IS NULL THEN 1 END) AS in_transit_count,
  COUNT(CASE WHEN s.arrived_at IS NOT NULL THEN 1 END) AS completed_count,

  -- Transit time statistics (days): shipped -> arrived for received shipments only.
  -- Open shipments are reported separately as their age, so unclosed shipments don't
  -- inflate the lane's transit time.
  AVG(CASE WHEN {{received_sample}} THEN DATE_DIFF('day', CAST(s.date_shipped AS DATE), CAST(s.arrived_at AS DATE)) END) AS avg_days_in_transit,
  APPROX_PERCENTILE(CASE WHEN {{received_sample}} THEN DATE_DIFF('day', CAST(s.date_shipped AS DATE), CAST(s.arrived_at AS DATE)) END, 0.5) AS median_days_in_transit,
  APPROX_PERCENTILE(CASE WHEN {{received_sample}} THEN DATE_DIFF('day', CAST(s.date_shipped AS DATE), CAST(s.arrived_at AS DATE)) END, 0.8) AS p80_days_in_transit,
  APPROX_PERCENTILE(CASE WHEN {{received_sample}} THEN DATE_DIFF('day', CAST(s.date_shipped AS DATE), CAST(s.arrived_at AS DATE)) END, 0.95) AS p95_days_in_transit,
  MAX(CASE WHEN {{received_sample}} THEN DATE_DIFF('day', CAST(s.date_shipped AS DATE), CAST(s.arrived_at AS DATE)) END) AS max_days_in_transit,
  COUNT(CASE WHEN {{received_sample}} THEN 1 END) AS transit_sample_size,
  MAX(CASE WHEN s.arrived_at IS NULL THEN DATE_DIFF('day', CAST(s.date_shipped AS DATE), CURRENT_DATE) END) AS oldest_in_transit_days,

  -- Delay statistics
  AVG(CASE
    WHEN s.tracked_eta IS NOT NULL AND s.p80_eta IS NOT NULL
    THEN DATE_DIFF('day', s.p80_eta, s.tracked_eta)
    ELSE NULL
  END) AS avg_delay_days,

  -- Reliability metrics
  COUNT(CASE
    WHEN s.arrived_at IS NOT NULL AND s.p80_eta IS NOT NULL
         AND CAST(s.arrived_at AS DATE) <= s.p80_eta THEN 1
  END) * 100.0 / NULLIF(COUNT(CASE WHEN s.arrived_at IS NOT NULL AND s.p80_eta IS NOT NULL THEN 1 END), 0) AS reliability_pct,

  -- Problem indicators
  COUNT(CASE
    WHEN s.arrived_at IS NOT NULL AND (s.total_items_received IS NULL OR s.total_items_received = 0) THEN 1
  END) AS ghost_shipment_count,
  COUNT(CASE
    WHEN s.tracked_eta IS NOT NULL AND s.p80_eta IS NOT NULL
         AND DATE_DIFF('day', s.p80_eta, s.tracked_eta) > 0 THEN 1
  END) AS delayed_count,

  -- Statistical ETA benchmarks (most recent values for this route)
  MAX(s.p50_eta) AS latest_p50_eta,
  MAX(s.p80_eta) AS latest_p80_eta,
  MAX(s.p95_eta) AS latest_p95_eta

FROM shipments s

WHERE {{shipment_type_filter}}
  AND {{shipment_status_filter}}
  AND {{destination_warehouse_filter}}
  AND {{original_warehouse_filter}}
  AND {{origin_country_filter}}
  AND {{destination_country_filter}}
  AND {{destination_region_filter}}
  AND {{destination_fc_filter}}
  AND {{shipped_after_filter}}
  AND {{shipped_before_filter}}
  AND {{sku_filter}}

GROUP BY
  s.original_warehouse_name,
  s.destination_warehouse_name,
  {{route_region_select}},
  s.origin_country_code,
  s.destination_country_code

ORDER BY {{sort_clause}}
LIMIT {{limit}}
