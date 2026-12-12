-- Tool: customer_orders_get_amazon_customer_order_details
-- Source: Athena lh_marts.order_details_current (item grain). The lakehouse keeps only the current row of
--   each order (no superseded versions or deletions), so no version selection is needed here.
-- Returns: one row per order-item for the requested order_id.
-- Not available in the source (returned as NULL): promotion_ids.
-- Mapping: unit_list_price = principal / ordered_quantity; quantity_fulfilled = shipped_quantity;
--   proceeds_total = principal + shipping (item level), currency from the principal.

SELECT
  o.amazon_order_id                                                           AS order_id,
  date_format(o.purchase_date, '%Y-%m-%dT%H:%i:%sZ')                          AS created_time,
  date_format(o.last_updated_date, '%Y-%m-%dT%H:%i:%sZ')                      AS last_updated_time,
  o.amazon_marketplace_id                                                     AS marketplace_id,
  o.sales_channel                                                             AS marketplace_name,
  CASE o.order_status
    WHEN 'Shipped' THEN 'SHIPPED'
    WHEN 'PartiallyShipped' THEN 'PARTIALLY_SHIPPED'
    WHEN 'PendingAvailability' THEN 'PENDING_AVAILABILITY'
    ELSE upper(o.order_status) END                                            AS fulfillment_status,
  CASE o.fulfillment_channel WHEN 'AFN' THEN 'AMAZON' WHEN 'MFN' THEN 'MERCHANT' END AS fulfilled_by,
  nullif(o.ship_service_level, '')                                            AS service_level,
  date_format(o.earliest_ship_date, '%Y-%m-%dT%H:%i:%sZ')                     AS ship_by_earliest,
  date_format(o.latest_ship_date, '%Y-%m-%dT%H:%i:%sZ')                       AS ship_by_latest,
  CAST(o.order_total AS double)                                               AS order_total,
  o.order_total_currency                                                      AS order_currency,
  CAST(o.company_id AS varchar)                                               AS company_id,
  o.seller_id                                                                 AS seller_id,
  o.order_item_id                                                             AS order_item_id,
  nullif(o.asin, '')                                                          AS asin,
  nullif(o.sku, '')                                                           AS seller_sku,
  nullif(o.product_name, '')                                                  AS title,
  IF(o.ordered_quantity > 0, CAST(o.principal AS double) / o.ordered_quantity, NULL) AS unit_list_price,
  o.principal_currency                                                        AS list_price_currency,
  o.ordered_quantity                                                          AS quantity_ordered,
  o.shipped_quantity                                                          AS quantity_fulfilled,
  greatest(o.ordered_quantity - o.shipped_quantity, 0)                        AS quantity_unfulfilled,
  IF(o.principal IS NULL AND o.shipping IS NULL, NULL,
     CAST(coalesce(o.principal, 0) AS double) + CAST(coalesce(o.shipping, 0) AS double)) AS proceeds_total,
  coalesce(o.principal_currency, o.shipping_currency)                         AS proceeds_currency,
  CAST(NULL AS varchar)                                                       AS promotion_ids
FROM lh_marts.order_details_current AS o
WHERE o.company_id = {{company_id}}
  AND o.amazon_order_id = {{order_id_str}}
ORDER BY o.order_item_id
