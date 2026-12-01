-- FBA Inventory Ledger by fulfillment center / Amazon region (ClickHouse)
-- Source: etl.fba_ledger_fc_daily_serving (clickhouse_etl migration 0108), the SP-API
-- GET_LEDGER_SUMMARY_VIEW_DATA FC-daily report, already deduplicated (newest report
-- object per company / seller / date) and enriched with fc_region, fc_state and
-- fc_country_code. Same table as the "FBA Inventory Ledger Summary by Fulfilment
-- Centers" QuickSight visual.
--
-- Period roll-up: starting balance = first available day of the range, ending balance and
-- in-transit = last available day (per seller, since sellers' reports lag differently);
-- event columns (receipts, shipments, ...) are summed over the range. With group_by=date
-- every group is a single day, so balances are that day's values.

WITH
filtered AS (
  SELECT *
  FROM etl.fba_ledger_fc_daily_serving
  WHERE company_id = {{company_id}}
    AND business_date BETWEEN {{date_from}} AND {{date_to}}
    AND {{sku_filter}}
    AND {{asin_filter}}
    AND {{fnsku_filter}}
    AND {{disposition_filter}}
    AND {{fc_filter}}
    AND {{region_filter}}
    AND {{country_filter}}
),
bounds AS (
  SELECT seller_id, min(business_date) AS first_d, max(business_date) AS last_d
  FROM filtered
  GROUP BY seller_id
)
SELECT
  {{select_dimensions}}
  sumIf(f.starting_warehouse_balance, {{per_day}} OR f.business_date = b.first_d) AS starting_balance,
  sumIf(f.ending_warehouse_balance, {{per_day}} OR f.business_date = b.last_d) AS ending_balance,
  sumIf(f.in_transit_between_warehouses, {{per_day}} OR f.business_date = b.last_d) AS in_transit_between_warehouses,
  sum(f.receipts) AS receipts,
  sum(f.customer_shipments) AS customer_shipments,
  sum(f.customer_returns) AS customer_returns,
  sum(f.vendor_returns) AS vendor_returns,
  sum(f.warehouse_transfer_in_out) AS warehouse_transfer_in_out,
  sum(f.found) AS found,
  sum(f.lost) AS lost,
  sum(f.damaged) AS damaged,
  sum(f.disposed) AS disposed,
  sum(f.other_events) AS other_events,
  sum(f.unknown_events) AS unknown_events,
  uniqExact(f.msku) AS sku_count,
  uniqExact(f.fulfillment_center) AS fulfillment_center_count,
  toString(min(f.business_date)) AS first_date,
  toString(max(f.business_date)) AS last_date
FROM filtered AS f
INNER JOIN bounds AS b ON b.seller_id = f.seller_id
{{group_by_clause}}
ORDER BY {{order_by}}
LIMIT {{limit}}
SETTINGS max_threads = 4, max_memory_usage = 4294967296
