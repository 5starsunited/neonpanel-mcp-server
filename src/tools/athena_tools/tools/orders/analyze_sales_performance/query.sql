-- Tool: customer_orders_analyze_amazon_sales_performance
-- Source: Athena lh_marts.order_details_current (item grain, current version of each order)
--   + lh_aurora.currency_rates + lh_aurora.app_companies.
-- Revenue: Sales = principal + shipping, summed over an order's item rows (NULL -> 0).
-- Time zone: purchase_date (UTC) is shifted by utc_offset_minutes before date filtering and
--   day/week/month/hour bucketing, so periods match the seller's calendar. The offset is derived
--   (DST-aware) from the company's app_companies.timezone in the tool layer; utc_offset_hours
--   can override it.
-- FX: currency_rates.rate is native->USD (USD = 1.0); the latest rate on or before the order's
--   local date is used, converting native -> company main currency.

WITH params AS (
  SELECT
    {{company_ids_array}}               AS company_ids,
    {{marketplaces_array}}              AS marketplaces,
    {{order_statuses_array}}            AS order_statuses,
    {{fulfillment_channels_array}}      AS fulfillment_channels,
    {{seller_ids_array}}                AS seller_ids,
    {{start_date_sql}}                  AS start_date,
    {{end_date_sql}}                    AS end_date,
    CAST({{periods_back}} AS integer)   AS periods_back,
    '{{granularity}}'                   AS granularity
),

-- ── 1. Partition-pruned item scan with order-level filters ─────────────────
items AS (
  SELECT
    o.amazon_order_id                                         AS order_id,
    o.company_id                                              AS company_id,
    o.amazon_marketplace_id                                   AS marketplace_id,
    date_add('minute', {{utc_offset_minutes}}, o.purchase_date) AS created_local,
    CASE o.order_status
      WHEN 'Shipped' THEN 'SHIPPED'
      WHEN 'PartiallyShipped' THEN 'PARTIALLY_SHIPPED'
      WHEN 'PendingAvailability' THEN 'PENDING_AVAILABILITY'
      ELSE upper(o.order_status) END                          AS fulfillment_status,
    IF(o.fulfillment_channel = 'AFN', 'AMAZON', 'MERCHANT')   AS fulfilled_by,
    CAST(coalesce(o.principal, 0) AS double) + CAST(coalesce(o.shipping, 0) AS double) AS item_sales,
    coalesce(o.principal_currency, o.shipping_currency, o.order_total_currency) AS item_currency
  FROM lh_marts.order_details_current AS o
  CROSS JOIN params AS p
  WHERE contains(p.company_ids, o.company_id)
    AND o.purchase_date IS NOT NULL
    AND o.purchase_month >= date_format(
          date_add('month', -IF(p.start_date IS NULL, p.periods_back + 1, 1),
                   coalesce(p.start_date, current_date)), '%Y-%m')
    AND (cardinality(p.seller_ids) = 0 OR contains(p.seller_ids, o.seller_id))
    AND (cardinality(p.marketplaces) = 0 OR contains(p.marketplaces, o.amazon_marketplace_id))
    AND (cardinality(p.order_statuses) = 0 OR contains(p.order_statuses,
          CASE o.order_status
            WHEN 'Shipped' THEN 'SHIPPED'
            WHEN 'PartiallyShipped' THEN 'PARTIALLY_SHIPPED'
            WHEN 'PendingAvailability' THEN 'PENDING_AVAILABILITY'
            ELSE upper(o.order_status) END))
    AND (cardinality(p.fulfillment_channels) = 0 OR contains(p.fulfillment_channels, IF(o.fulfillment_channel = 'AFN', 'AFN', 'MFN')))
),

-- ── 2. Order level: Sales = principal + shipping across items ──────────────
order_sales AS (
  SELECT
    i.order_id                                   AS order_id,
    i.company_id                                 AS company_id,
    arbitrary(i.marketplace_id)                  AS marketplace_id,
    arbitrary(i.created_local)                   AS created_local,
    CAST(arbitrary(i.created_local) AS date)     AS local_date,
    arbitrary(i.fulfillment_status)              AS fulfillment_status,
    arbitrary(i.fulfilled_by)                    AS fulfilled_by,
    sum(i.item_sales)                            AS order_total,
    arbitrary(i.item_currency)                   AS currency  -- arbitrary() skips NULLs
  FROM items AS i
  GROUP BY i.order_id, i.company_id
),

-- Marketplace's own currency. Orders with no priced item (replacements, free or
-- not-yet-priced orders) carry no currency at all; they used to surface as a
-- separate currency = 'UNKNOWN' row with gross_revenue 0 and a NULL main value.
-- They are now counted in the marketplace's normal currency row (their value is
-- 0, so the totals are unchanged) and reported via zero_value_orders /
-- currency_imputed_orders.
order_mkt AS (
  SELECT
    os.*,
    element_at(MAP(
      ARRAY['ATVPDKIKX0DER', 'A2EUQ1WTGCTBG2', 'A1AM78C64UM0Y8', 'A2Q3Y263D00KWC',
            'A1F83G8C2ARO7P', 'A1PA6795UKMFR9', 'A13V1IB3VIYZZH', 'APJ6JRA9NG5V4',
            'A1RKKUPIHCS9HS', 'A1805IZSGTT6HS', 'AMEN7PMS3EDWL',  'A1C3SOZRARQ6R3',
            'A2NODRKZP88ZB9', 'A33AVAJ2PDY3EV', 'A1VC38T7YXB528', 'A39IBJ37TRP1C6',
            'A21TJRUUN4KGV',  'A19VAU5U5O7RUS', 'A2VIGQ35RCS4UG', 'A17E79C6D8DWNP',
            'ARBP9OOSHTCHU',  'A28R8C7NBKEWEA'],
      ARRAY['USD', 'CAD', 'MXN', 'BRL',
            'GBP', 'EUR', 'EUR', 'EUR',
            'EUR', 'EUR', 'EUR', 'PLN',
            'SEK', 'TRY', 'JPY', 'AUD',
            'INR', 'SGD', 'AED', 'SAR',
            'EGP', 'EUR']), os.marketplace_id)  AS marketplace_currency
  FROM order_sales AS os
),

filtered AS (
  SELECT
    f.order_id                                   AS order_id,
    f.company_id                                 AS company_id,
    f.marketplace_id                             AS marketplace_id,
    f.created_local                              AS created_local,
    f.local_date                                 AS local_date,
    f.fulfillment_status                         AS fulfillment_status,
    f.fulfilled_by                               AS fulfilled_by,
    f.order_total                                AS order_total,
    f.marketplace_currency                       AS marketplace_currency,
    coalesce(f.currency, marketplace_currency)   AS currency,
    f.currency IS NULL                           AS currency_imputed
  FROM order_mkt AS f
  CROSS JOIN params AS p
  WHERE (p.start_date IS NULL OR f.local_date >= p.start_date)
    AND (p.end_date IS NULL   OR f.local_date <= p.end_date)
    AND (p.start_date IS NOT NULL
         OR f.local_date >= date_add('month', -p.periods_back,
              CAST(date_add('minute', {{utc_offset_minutes}}, CAST(current_timestamp AT TIME ZONE 'UTC' AS timestamp)) AS date)))
),

-- ── 3. Per-company main reporting currency + FX ────────────────────────────
company_main AS (
  SELECT id AS company_id, currency AS main_currency
  FROM lh_aurora.app_companies
  WHERE id IN (SELECT c FROM params CROSS JOIN UNNEST(company_ids) AS t(c))
),

-- One rate per currency and day, then each rate carried forward to the day before the next
-- rate (so an order date maps to the latest rate on or before it with an equi-join).
fx_points AS (
  SELECT upper(currency) AS currency, date AS rate_date, max(CAST(rate AS double)) AS rate
  FROM lh_aurora.currency_rates
  GROUP BY upper(currency), date
),

fx AS (
  SELECT r.currency, date_add('day', d.n, r.rate_date) AS rate_date, r.rate
  FROM (
    SELECT currency, rate_date, rate,
           coalesce(lead(rate_date) OVER (PARTITION BY currency ORDER BY rate_date),
                    date_add('day', 2, current_date)) AS next_date
    FROM fx_points
  ) AS r
  CROSS JOIN UNNEST(sequence(0, date_diff('day', r.rate_date, r.next_date) - 1)) AS d(n)
),

-- ── 4. Bucket by period + convert to main currency at the order's local date ─
bucketed AS (
  SELECT
    CASE p.granularity
      WHEN 'hour'  THEN date_format(date_trunc('hour', f.created_local), '%Y-%m-%dT%H:00')
      WHEN 'week'  THEN CAST(date_trunc('week', f.local_date) AS varchar)
      WHEN 'month' THEN CAST(date_trunc('month', f.local_date) AS varchar)
      ELSE CAST(f.local_date AS varchar)
    END                                         AS period_start,
    f.marketplace_id                            AS marketplace_id,
    f.currency                                  AS currency,
    f.marketplace_currency                      AS marketplace_currency,
    f.currency_imputed                          AS currency_imputed,
    nullif(cm.main_currency, '')                AS main_currency,
    f.company_id                                AS company_id,
    f.order_id                                  AS order_id,
    f.order_total                               AS order_total,
    IF(fxn.rate > 0 AND fxm.rate > 0, f.order_total * fxn.rate / fxm.rate, NULL) AS order_total_main,
    f.fulfillment_status                        AS fulfillment_status,
    f.fulfilled_by                              AS fulfilled_by
  FROM filtered AS f
  CROSS JOIN params AS p
  LEFT JOIN company_main AS cm ON cm.company_id = f.company_id
  LEFT JOIN fx AS fxn ON fxn.currency = upper(f.currency) AND fxn.rate_date = f.local_date
  LEFT JOIN fx AS fxm ON fxm.currency = upper(cm.main_currency) AND fxm.rate_date = f.local_date
),

-- ── 5. Aggregate ───────────────────────────────────────────────────────────
agg AS (
  SELECT
    period_start,
    marketplace_id,
    coalesce(currency, 'UNKNOWN')                  AS currency,
    max(main_currency)                             AS main_currency,
    company_id,
    count(DISTINCT order_id)                       AS orders,
    round(sum(order_total), 2)                     AS gross_revenue,
    round(sum(order_total_main), 2)                AS gross_revenue_main,
    round(sum(order_total) / nullif(count(DISTINCT order_id), 0), 2)       AS avg_order_value,
    round(sum(order_total_main) / nullif(count(DISTINCT order_id), 0), 2)  AS avg_order_value_main,
    count_if(fulfillment_status = 'SHIPPED')       AS shipped_count,
    count_if(fulfillment_status = 'PENDING')       AS pending_count,
    count_if(fulfillment_status = 'CANCELED')      AS canceled_count,
    count_if(fulfilled_by = 'AMAZON')              AS fba_count,
    count_if(fulfilled_by != 'AMAZON')             AS fbm_count,
    arbitrary(marketplace_currency)                AS marketplace_currency,
    count(DISTINCT order_id) FILTER (WHERE order_total = 0) AS zero_value_orders,
    count(DISTINCT order_id) FILTER (WHERE currency_imputed) AS currency_imputed_orders
  FROM bucketed
  GROUP BY period_start, marketplace_id, coalesce(currency, 'UNKNOWN'), company_id
)

SELECT
  period_start,
  marketplace_id,
  currency,
  main_currency,
  CAST(company_id AS varchar) AS company_id,
  orders,
  gross_revenue,
  gross_revenue_main,
  avg_order_value,
  avg_order_value_main,
  shipped_count,
  pending_count,
  canceled_count,
  fba_count,
  fbm_count,
  zero_value_orders,
  currency_imputed_orders,
  marketplace_currency,
  -- A row whose currency differs from the marketplace's own is a genuine
  -- cross-currency order (e.g. a CAD-priced order placed on amazon.com,
  -- ATVPDKIKX0DER). It is kept, not merged, because gross_revenue is in native
  -- currency; flag it so callers do not read it as a separate marketplace.
  -- NULL when the marketplace's currency is not known to the tool.
  IF(marketplace_currency IS NULL, NULL, currency = marketplace_currency) AS is_marketplace_currency
FROM agg
ORDER BY period_start DESC, marketplace_id, currency, company_id
LIMIT {{limit_top_n}}
