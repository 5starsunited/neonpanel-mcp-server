-- Tool: customer_orders_compare_amazon_sales_velocity
-- Source: Athena lh_marts.order_details_current (sales signals, item grain)
--         + lh_marts.sku_dimensions (inventory_id / brand / product_family, one row per company_id + sku)
--         + lh_aurora.currency_rates + lh_aurora.app_companies.
--
-- Compares period-to-date sales velocity for the CURRENT grain bucket against the same elapsed
-- window shifted back by configurable day offsets (default 1, 7, 30, 365).
--
-- "Period-to-date" means: current window = [bucket_start, now]; each comparison window = that same
-- window shifted back N days, so an in-progress bucket compares fairly against the same slice of a
-- prior period.
--
-- Metrics per window: units_sold (SUM ordered_quantity), sales (SUM principal + shipping), avg_price
-- (sales / units). Rows are split by company_id x dimension x marketplace x currency; *_main
-- columns convert to the company main currency at the order's local date.
-- Time zone: purchase_date (UTC) shifted by utc_offset_minutes (derived DST-aware from
-- app_companies.timezone in the tool layer; utc_offset_hours overrides).

WITH params AS (
  SELECT
    {{company_ids_array}}          AS company_ids,
    {{marketplaces_array}}         AS marketplaces,
    {{order_statuses_array}}       AS order_statuses,
    {{fulfillment_channels_array}} AS fulfillment_channels,
    {{seller_ids_array}}           AS seller_ids,
    {{skus_array}}                 AS skus,
    {{asins_array}}                AS asins,
    {{brands_array}}               AS brands,
    {{product_families_array}}     AS product_families,
    {{offsets_array}}              AS offsets_days,
    '{{granularity}}'              AS granularity,
    CAST({{prune_months_back}} AS integer) AS prune_months_back
),

-- ── 0. Reference clock + current bucket start (local wall-clock time) ───────
bounds AS (
  SELECT
    n.now_ts AS now_ts,
    CASE p.granularity
      WHEN 'hour'  THEN date_trunc('hour', n.now_ts)
      WHEN 'week'  THEN date_trunc('week', n.now_ts)
      WHEN 'month' THEN date_trunc('month', n.now_ts)
      ELSE date_trunc('day', n.now_ts)
    END AS cur_start
  FROM params AS p
  CROSS JOIN (
    SELECT date_add('minute', {{utc_offset_minutes}},
                    date_trunc('second', CAST(current_timestamp AT TIME ZONE 'UTC' AS timestamp(6)))) AS now_ts
  ) AS n
),

-- ── 1. Comparison windows (offset 0 = current) ─────────────────────────────
windows AS (
  SELECT CAST(0 AS bigint) AS offset_days, b.cur_start AS win_start, b.now_ts AS win_end
  FROM bounds AS b
  UNION ALL
  SELECT
    o.off                                       AS offset_days,
    date_add('day', -o.off, b.cur_start)        AS win_start,
    date_add('day', -o.off, b.now_ts)           AS win_end
  FROM bounds AS b
  CROSS JOIN (SELECT off FROM params CROSS JOIN UNNEST(offsets_days) AS t(off)) AS o
),

-- ── 2. Item scan (partition-pruned) with order-level and product filters ────
items AS (
  SELECT
    o.company_id                                              AS company_id,
    date_add('minute', {{utc_offset_minutes}}, date_trunc('second', o.purchase_date)) AS created_time,
    o.amazon_marketplace_id                                   AS marketplace_id,
    o.asin                                                    AS asin,
    o.sku                                                     AS sku,
    o.product_name                                            AS title,
    CAST(greatest(o.ordered_quantity, 0) AS bigint)           AS units,
    -- Sales = principal + shipping (matches the NeonPanel report "Sales"); NULL -> 0.
    CAST(coalesce(o.principal, 0) AS double) + CAST(coalesce(o.shipping, 0) AS double) AS sales_amount,
    coalesce(o.principal_currency, o.shipping_currency, o.order_total_currency) AS currency
  FROM lh_marts.order_details_current AS o
  CROSS JOIN params AS p
  WHERE contains(p.company_ids, o.company_id)
    AND o.purchase_date IS NOT NULL
    AND o.purchase_month >= date_format(date_add('month', -p.prune_months_back, current_date), '%Y-%m')
    AND (cardinality(p.seller_ids) = 0 OR contains(p.seller_ids, o.seller_id))
    AND (cardinality(p.marketplaces) = 0 OR contains(p.marketplaces, o.amazon_marketplace_id))
    AND (cardinality(p.order_statuses) = 0 OR contains(p.order_statuses,
          CASE o.order_status
            WHEN 'Shipped' THEN 'SHIPPED'
            WHEN 'PartiallyShipped' THEN 'PARTIALLY_SHIPPED'
            WHEN 'PendingAvailability' THEN 'PENDING_AVAILABILITY'
            ELSE upper(o.order_status) END))
    AND (cardinality(p.fulfillment_channels) = 0 OR contains(p.fulfillment_channels, IF(o.fulfillment_channel = 'AFN', 'AFN', 'MFN')))
    AND (cardinality(p.skus)  = 0 OR contains(p.skus, o.sku))
    AND (cardinality(p.asins) = 0 OR contains(p.asins, o.asin))
),

-- ── 3. Dimension mapping (one row per company_id + sku) ────────────────────
ia_dedup AS (
  SELECT company_id, sku, inventory_id, brand, product_family
  FROM (
    SELECT company_id, sku, inventory_id, brand, product_family,
           row_number() OVER (PARTITION BY company_id, sku
                              ORDER BY source_updated_at DESC, inventory_id DESC) AS rn
    FROM lh_marts.sku_dimensions
    WHERE company_id IN (SELECT c FROM params CROSS JOIN UNNEST(company_ids) AS t(c))
  )
  WHERE rn = 1
),

enriched AS (
  SELECT
    i.company_id    AS company_id,
    i.created_time  AS created_time,
    i.marketplace_id AS marketplace_id,
    i.asin          AS asin,
    i.sku           AS sku,
    i.title         AS title,
    i.units         AS units,
    i.sales_amount  AS sales_amount,
    i.currency      AS currency,
    nullif(ia.inventory_id, 0) AS inventory_id,
    nullif(ia.brand, '')       AS brand,
    nullif(ia.product_family, '') AS product_family
  FROM items AS i
  LEFT JOIN ia_dedup AS ia ON ia.company_id = i.company_id AND ia.sku = i.sku
  CROSS JOIN params AS p
  WHERE (cardinality(p.brands)           = 0 OR contains(p.brands, ia.brand))
    AND (cardinality(p.product_families) = 0 OR contains(p.product_families, ia.product_family))
),

-- ── 3b. Per-company main reporting currency + FX (native -> USD) ────────────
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

-- amount_main = amount_native * rate(native) / rate(main), at the order's local date.
converted AS (
  SELECT
    e.company_id, e.created_time, e.marketplace_id, e.asin, e.sku, e.title, e.units, e.sales_amount,
    e.currency, e.inventory_id, e.brand, e.product_family,
    nullif(cm.main_currency, '') AS main_currency,
    IF(fxn.rate > 0 AND fxm.rate > 0, e.sales_amount * fxn.rate / fxm.rate, NULL) AS sales_amount_main
  FROM enriched AS e
  LEFT JOIN company_main AS cm ON cm.company_id = e.company_id
  LEFT JOIN fx AS fxn ON fxn.currency = upper(e.currency) AND fxn.rate_date = CAST(e.created_time AS date)
  LEFT JOIN fx AS fxm ON fxm.currency = upper(cm.main_currency) AND fxm.rate_date = CAST(e.created_time AS date)
),

-- ── 4. Assign each item to every window it falls in ────────────────────────
joined AS (
  SELECT
    e.company_id                    AS company_id,
    {{group_dim_expr}}              AS group_value,
    e.marketplace_id                AS marketplace_id,
    coalesce(e.currency, 'UNKNOWN') AS currency,
    e.main_currency                 AS main_currency,
    e.title                         AS title,
    w.offset_days                   AS offset_days,
    e.units                         AS units,
    e.sales_amount                  AS sales_amount,
    e.sales_amount_main             AS sales_amount_main
  FROM converted AS e
  CROSS JOIN windows AS w
  WHERE e.created_time >= w.win_start
    AND e.created_time <  w.win_end
),

-- ── 5. Pivot windows into per-period metric columns ────────────────────────
agg AS (
  SELECT
    company_id,
    group_value,
    marketplace_id,
    currency,
    max(main_currency) AS main_currency,
    max(title) AS representative_title,
    {{metric_pivot_columns}}
  FROM joined
  GROUP BY company_id, group_value, marketplace_id, currency
)

SELECT
  '{{group_by}}' AS group_by,
  CAST(company_id AS varchar) AS company_id,
  group_value,
  representative_title,
  marketplace_id,
  currency,
  main_currency,
  {{select_columns}}
FROM agg
ORDER BY current_sales DESC NULLS LAST, company_id, group_value, marketplace_id, currency
LIMIT {{limit_top_n}}
