-- Tool: customer_orders_list_amazon_customer_orders
-- Source: Athena lh_marts.order_details_current (item grain, current row per order)
-- Returns one flattened row per order (no item expansion); item_count = number of item rows.
-- `ship_by_*` come from earliest_ship_date / latest_ship_date, `service_level` from ship_service_level.

WITH params AS (
  SELECT
    {{company_ids_array}}               AS company_ids,
    {{order_ids_array}}                 AS order_ids,
    {{marketplaces_array}}              AS marketplaces,
    {{order_statuses_array}}            AS order_statuses,
    {{fulfillment_channels_array}}      AS fulfillment_channels,
    {{seller_ids_array}}                AS seller_ids,
    {{start_date_sql}}                  AS start_date,
    {{end_date_sql}}                    AS end_date,
    CAST({{periods_back}} AS integer)   AS periods_back
),

-- ── 1. Item scan (month-pruned unless specific order ids are requested) ────
orders AS (
  SELECT
    o.amazon_order_id                                   AS order_id,
    o.company_id                                        AS company_id,
    arbitrary(o.seller_id)                              AS seller_id,
    min(o.purchase_date)                                AS created_time,
    max(o.last_updated_date)                            AS last_updated_time,
    arbitrary(o.amazon_marketplace_id)                  AS marketplace_id,
    arbitrary(o.sales_channel)                          AS marketplace_name,
    arbitrary(CASE o.order_status
                WHEN 'Shipped' THEN 'SHIPPED'
                WHEN 'PartiallyShipped' THEN 'PARTIALLY_SHIPPED'
                WHEN 'PendingAvailability' THEN 'PENDING_AVAILABILITY'
                ELSE upper(o.order_status) END)         AS fulfillment_status,
    arbitrary(o.fulfillment_channel)                    AS fulfillment_channel,
    arbitrary(nullif(o.ship_service_level, ''))         AS service_level,
    min(o.earliest_ship_date)                           AS ship_by_earliest,
    max(o.latest_ship_date)                             AS ship_by_latest,
    max(o.order_total)                                  AS order_total,
    arbitrary(o.order_total_currency)                   AS currency,
    count(*)                                            AS item_count
  FROM lh_marts.order_details_current AS o
  CROSS JOIN params AS p
  WHERE contains(p.company_ids, o.company_id)
    AND (cardinality(p.order_ids) = 0 OR contains(p.order_ids, o.amazon_order_id))
    AND (
      cardinality(p.order_ids) > 0
      OR o.purchase_month >= date_format(
           date_add('month',
                    -IF(p.start_date IS NULL, p.periods_back + 1, 1),
                    coalesce(p.start_date, current_date)), '%Y-%m')
    )
  GROUP BY o.company_id, o.amazon_order_id
)

SELECT
  order_id,
  date_format(f.created_time, '%Y-%m-%dT%H:%i:%sZ')               AS created_time,
  date_format(f.last_updated_time, '%Y-%m-%dT%H:%i:%sZ')          AS last_updated_time,
  marketplace_id,
  marketplace_name,
  fulfillment_status,
  CASE f.fulfillment_channel WHEN 'AFN' THEN 'AMAZON' WHEN 'MFN' THEN 'MERCHANT' END AS fulfilled_by,
  service_level,
  date_format(f.ship_by_earliest, '%Y-%m-%dT%H:%i:%sZ')           AS ship_by_earliest,
  date_format(f.ship_by_latest, '%Y-%m-%dT%H:%i:%sZ')             AS ship_by_latest,
  CAST(f.order_total AS double)                                   AS order_total,
  currency,
  item_count,
  CAST(f.company_id AS varchar)                                   AS company_id,
  seller_id
FROM orders AS f
CROSS JOIN params AS p
WHERE (
    cardinality(p.order_ids) > 0
    OR (
      (p.start_date IS NULL OR CAST(f.created_time AS date) >= p.start_date)
      AND (p.end_date IS NULL OR CAST(f.created_time AS date) <= p.end_date)
      AND (p.start_date IS NOT NULL OR CAST(f.created_time AS date) >= date_add('month', -p.periods_back, current_date))
    )
  )
  AND (cardinality(p.marketplaces) = 0 OR contains(p.marketplaces, f.marketplace_id))
  AND (cardinality(p.order_statuses) = 0 OR contains(p.order_statuses, f.fulfillment_status))
  AND (cardinality(p.fulfillment_channels) = 0
       OR contains(p.fulfillment_channels, IF(f.fulfillment_channel = 'AFN', 'AFN', 'MFN')))
  AND (cardinality(p.seller_ids) = 0 OR contains(p.seller_ids, f.seller_id))
ORDER BY f.created_time DESC, f.order_id
LIMIT {{limit_top_n}}
