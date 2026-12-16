-- FBA Inventory Ledger by fulfillment center / Amazon region (Athena / lakehouse)
-- Source: the SP-API GET_LEDGER_SUMMARY_VIEW_DATA FC-daily report objects,
-- sp_api.neon_prt_report_type_get_ledger_summary_view_data_fc_daily (partitioned by
-- neon_prt_company_id / seller_id / neon_prt_date_month = month the object was written). Athena port
-- of the ClickHouse etl.fba_ledger_fc_daily_serving (clickhouse_etl migration 0108), which loaded the
-- same S3 objects:
--   * FC rows only (a 2-letter location is a country roll-up), rows with a parseable date;
--   * dedup: for each company, seller and business date the newest object wins (generation number
--     in the file name, then the object path);
--   * companies deleted in NeonPanel are dropped;
--   * FC -> state / region / country from the FC dictionary (FC_REGIONS_SQL in ../_fc_region.ts).
-- An object written in month M holds business dates of M and earlier months, so partitions from the
-- month of date_from on can hold rows of the range.
--
-- Period roll-up: starting balance = first available day of the range, ending balance and
-- in-transit = last available day (per seller, since sellers' reports lag differently);
-- event columns (receipts, shipments, ...) are summed over the range. With group_by=date
-- every group is a single day, so balances are that day's values.

WITH
fc_regions AS (
  {{fc_regions_sql}}
),
prepared AS (
  SELECT
    CAST(r.neon_prt_company_id AS bigint) AS company_id,
    r.seller_id AS seller_id,
    CAST(try(date_parse(r."date", '%m/%d/%Y')) AS date) AS business_date,
    coalesce(try_cast(regexp_extract(r."$path", '-([0-9]+)\.tsv$', 1) AS bigint), 0) AS source_generation,
    r."$path" AS source_object,
    coalesce(r.fnsku, '') AS fnsku,
    coalesce(r.asin, '') AS asin,
    coalesce(r.msku, '') AS msku,
    r.title AS title,
    upper(trim(coalesce(r.disposition, ''))) AS disposition,
    upper(trim(coalesce(r.location, ''))) AS fulfillment_center,
    coalesce(r."starting warehouse balance", 0) AS starting_warehouse_balance,
    coalesce(r."in transit between warehouses", 0) AS in_transit_between_warehouses,
    coalesce(r.receipts, 0) AS receipts,
    coalesce(r."customer shipments", 0) AS customer_shipments,
    coalesce(r."customer returns", 0) AS customer_returns,
    coalesce(r."vendor returns", 0) AS vendor_returns,
    coalesce(r."warehouse transfer in/out", 0) AS warehouse_transfer_in_out,
    coalesce(r.found, 0) AS found,
    coalesce(r.lost, 0) AS lost,
    coalesce(r.damaged, 0) AS damaged,
    coalesce(r.disposed, 0) AS disposed,
    coalesce(r."other events", 0) AS other_events,
    coalesce(r."ending warehouse balance", 0) AS ending_warehouse_balance,
    coalesce(r."unknown events", 0) AS unknown_events
  FROM sp_api.neon_prt_report_type_get_ledger_summary_view_data_fc_daily AS r
  WHERE r.neon_prt_company_id = '{{company_id}}'
    AND r.neon_prt_date_month >= '{{partition_month_from}}'
    AND coalesce(r.seller_id, '') <> ''
    AND length(trim(coalesce(r.location, ''))) > 2
    AND CAST(try(date_parse(r."date", '%m/%d/%Y')) AS date) BETWEEN {{date_from}} AND {{date_to}}
    AND EXISTS (
      SELECT 1 FROM lh_aurora.app_companies AS c
      WHERE c.id = {{company_id}} AND c.deleted_at IS NULL
    )
),
winning_objects AS (
  SELECT company_id, seller_id, business_date, source_object
  FROM (
    SELECT company_id, seller_id, business_date, source_object,
           row_number() OVER (
             PARTITION BY company_id, seller_id, business_date
             ORDER BY source_generation DESC, source_object DESC
           ) AS rn
    FROM (SELECT DISTINCT company_id, seller_id, business_date, source_generation, source_object FROM prepared)
  )
  WHERE rn = 1
),
ledger AS (
  SELECT
    p.*,
    fc.fc_state AS fc_state,
    coalesce(fc.fc_region, 'Unknown') AS fc_region,
    fc.fc_country_code AS fc_country_code
  FROM prepared AS p
  INNER JOIN winning_objects AS w
      ON w.company_id = p.company_id
     AND w.seller_id = p.seller_id
     AND w.business_date = p.business_date
     AND w.source_object = p.source_object
  LEFT JOIN fc_regions AS fc ON fc.fc_name = p.fulfillment_center
),
filtered AS (
  SELECT *
  FROM ledger
  WHERE {{sku_filter}}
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
  sum(CASE WHEN {{per_day}} OR f.business_date = b.first_d THEN f.starting_warehouse_balance ELSE 0 END) AS starting_balance,
  sum(CASE WHEN {{per_day}} OR f.business_date = b.last_d THEN f.ending_warehouse_balance ELSE 0 END) AS ending_balance,
  sum(CASE WHEN {{per_day}} OR f.business_date = b.last_d THEN f.in_transit_between_warehouses ELSE 0 END) AS in_transit_between_warehouses,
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
  count(DISTINCT f.msku) AS sku_count,
  count(DISTINCT f.fulfillment_center) AS fulfillment_center_count,
  CAST(min(f.business_date) AS varchar) AS first_date,
  CAST(max(f.business_date) AS varchar) AS last_date
FROM filtered AS f
INNER JOIN bounds AS b ON b.seller_id = f.seller_id
{{group_by_clause}}
ORDER BY {{order_by}}
LIMIT {{limit}}
