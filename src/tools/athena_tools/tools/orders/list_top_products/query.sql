-- Tool: customer_orders_list_top_performance_on_amazon
-- Source: Athena lh_marts.order_details_current (item grain, current row per order)
-- Revenue: item principal + shipping (the item-level `proceeds_total` of the old Athena source is no
--   longer available; principal + shipping matches the "Sales" definition of the other order tools).

WITH params AS (
  SELECT
    {{company_ids_array}}               AS company_ids,
    {{asins_array}}                     AS asins,
    {{skus_array}}                      AS skus,
    {{marketplaces_array}}              AS marketplaces,
    {{order_statuses_array}}            AS order_statuses,
    {{start_date_sql}}                  AS start_date,
    {{end_date_sql}}                    AS end_date,
    CAST({{periods_back}} AS integer)   AS periods_back,
    CAST({{min_orders}} AS bigint)      AS min_orders
),

-- ── 1. Item scan with order-level and product filters ──────────────────────
items AS (
  SELECT
    o.amazon_order_id                                       AS order_id,
    o.purchase_date                                         AS created_time,
    o.amazon_marketplace_id                                 AS marketplace_id,
    o.company_id                                            AS company_id,
    o.asin                                                  AS asin,
    o.sku                                                   AS seller_sku,
    o.product_name                                          AS title,
    CAST(greatest(o.ordered_quantity, 0) AS bigint)         AS quantity_ordered,
    CAST(coalesce(o.principal, 0) AS double) + CAST(coalesce(o.shipping, 0) AS double) AS item_revenue,
    coalesce(o.principal_currency, o.shipping_currency, o.order_total_currency) AS currency
  FROM lh_marts.order_details_current AS o
  CROSS JOIN params AS p
  WHERE contains(p.company_ids, o.company_id)
    AND o.purchase_date IS NOT NULL
    AND o.purchase_month >= date_format(
          date_add('month',
                   -IF(p.start_date IS NULL, p.periods_back + 1, 1),
                   coalesce(p.start_date, current_date)), '%Y-%m')
    AND (p.start_date IS NULL OR CAST(o.purchase_date AS date) >= p.start_date)
    AND (p.end_date IS NULL   OR CAST(o.purchase_date AS date) <= p.end_date)
    AND (p.start_date IS NOT NULL OR CAST(o.purchase_date AS date) >= date_add('month', -p.periods_back, current_date))
    AND (cardinality(p.marketplaces) = 0 OR contains(p.marketplaces, o.amazon_marketplace_id))
    AND (cardinality(p.order_statuses) = 0 OR contains(p.order_statuses,
          CASE o.order_status
            WHEN 'Shipped' THEN 'SHIPPED'
            WHEN 'PartiallyShipped' THEN 'PARTIALLY_SHIPPED'
            WHEN 'PendingAvailability' THEN 'PENDING_AVAILABILITY'
            ELSE upper(o.order_status) END))
    AND (cardinality(p.asins) = 0 OR contains(p.asins, o.asin))
    AND (cardinality(p.skus) = 0  OR contains(p.skus, o.sku))
),

-- ── 2. Aggregate per product ───────────────────────────────────────────────
agg AS (
  SELECT
    asin,
    seller_sku,
    max(title)                                  AS title,
    marketplace_id,
    coalesce(currency, 'UNKNOWN')               AS currency,
    company_id,
    count(DISTINCT order_id)                    AS orders,
    sum(quantity_ordered)                       AS units_ordered,
    round(sum(item_revenue), 2)                 AS gross_revenue,
    round(sum(item_revenue) / nullif(sum(quantity_ordered), 0), 2) AS avg_unit_price,
    min(CAST(created_time AS date))             AS first_order_date,
    max(CAST(created_time AS date))             AS last_order_date
  FROM items
  GROUP BY asin, seller_sku, marketplace_id, coalesce(currency, 'UNKNOWN'), company_id
),

-- ── 3. Rank within each marketplace x currency x company group ─────────────
ranked AS (
  SELECT
    agg.*,
    row_number() OVER (
      PARTITION BY agg.marketplace_id, agg.currency, agg.company_id
      ORDER BY
        CASE '{{sort_column}}'
          WHEN 'orders' THEN CAST(agg.orders AS double)
          WHEN 'units_ordered' THEN CAST(agg.units_ordered AS double)
          ELSE CAST(agg.gross_revenue AS double) END
        {{sort_direction}},
        agg.asin, agg.seller_sku
    ) AS "rank"
  FROM agg
  CROSS JOIN params AS p
  WHERE agg.orders >= p.min_orders
)

SELECT
  "rank",
  asin,
  seller_sku,
  title,
  marketplace_id,
  currency,
  CAST(company_id AS varchar)          AS company_id,
  orders,
  units_ordered,
  gross_revenue,
  avg_unit_price,
  CAST(first_order_date AS varchar)    AS first_order_date,
  CAST(last_order_date AS varchar)     AS last_order_date
FROM ranked
WHERE "rank" <= {{limit_top_n}}
ORDER BY 7, marketplace_id, currency, "rank"
