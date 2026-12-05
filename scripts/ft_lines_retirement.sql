-- Retire analytics/staging.financial_transaction_lines_v1 consumers: etl.sku_avg_fees and
-- etl.sku_sales_velocity_30d are rebuilt on Invoice V2 (app.invoices_v2*). Run in the ClickHouse
-- Cloud UI as an admin. Output columns/types are unchanged. Zero-downtime: build *_new, refresh,
-- verify, then swap with one atomic RENAME. Invoice V2 currently covers companies
-- 98, 103, 106, 163, 257, 261, 262 (since 2026-01-01) -- other companies will have no rows.

SET allow_experimental_refreshable_materialized_view = 1;

-- ===== 1. etl.sku_avg_fees =====================================================================
CREATE MATERIALIZED VIEW etl.sku_avg_fees_new
REFRESH EVERY 1 DAY OFFSET 2 HOUR 40 MINUTE
ENGINE = MergeTree
ORDER BY (company_id, marketplace_id, sku)
DEFINER = etl_service SQL SECURITY DEFINER
AS
SELECT
    co                                                      AS company_id,
    mk                                                      AS marketplace_id,
    sk                                                      AS sku,
    round(sum(selling_fees) / nullIf(sum(units), 0), 2)     AS avg_selling_fee_per_item,
    round(sum(fba_fees)     / nullIf(sum(units), 0), 2)     AS avg_fba_fee_per_item
FROM
(
    SELECT
        toUInt64(h.company_id)                                                       AS co,
        coalesce(m.amazon_marketplace_id, '')                                        AS mk,
        coalesce(b.sku, '')                                                          AS sk,
        b.date                                                                       AS sale_day,
        sumIf(b.quantity, i.amount_type = 'OurPricePrincipal' AND b.amount > 0)      AS units,
        sumIf(b.amount, i.amount_type = 'Commission' AND b.amount < 0)               AS selling_fees,
        sumIf(b.amount, i.amount_type = 'FBAPerUnitFulfillmentFee' AND b.amount < 0) AS fba_fees
    FROM app.invoices_v2 AS h
    INNER JOIN app.invoices_v2_items AS i ON i.invoice_id = h.id
    INNER JOIN app.invoices_v2_item_breakdowns AS b ON b.item_id = i.id AND b.invoice_id = h.id
    INNER JOIN app.amazon_marketplaces AS m ON m.id = h.marketplace_id
    LEFT JOIN app.services AS s ON toInt64(s.id) = toInt64(i.service_id)
    WHERE h.source = 'amazon'
      AND b.date >= today() - INTERVAL 3000 DAY
      AND i.amount_type IN ('OurPricePrincipal', 'Commission', 'FBAPerUnitFulfillmentFee')
      AND NOT startsWith(lowerUTF8(trimBoth(coalesce(s.name, ''))), 'non-amazon ')
      AND NOT startsWith(m.name, 'Non-Amazon')
    GROUP BY co, mk, sk, sale_day
    HAVING units > 0 AND selling_fees != 0 AND fba_fees != 0
)
GROUP BY co, mk, sk
;

-- ===== 2. etl.sku_sales_velocity_30d ===========================================================
CREATE MATERIALIZED VIEW etl.sku_sales_velocity_30d_new
REFRESH EVERY 1 DAY OFFSET 6 HOUR 35 MINUTE
ENGINE = MergeTree
ORDER BY (company_id, sku, amazon_marketplace_id)
SETTINGS allow_nullable_key = 1
AS
WITH source_bounds AS (
    SELECT max(b.date) AS as_of_date
    FROM app.invoices_v2 AS h
    INNER JOIN app.invoices_v2_item_breakdowns AS b ON b.invoice_id = h.id
    WHERE h.source = 'amazon'
)
SELECT
    toInt32(h.company_id)                                                    AS company_id,
    b.sku                                                                    AS sku,
    m.amazon_marketplace_id                                                  AS amazon_marketplace_id,
    any(bounds.as_of_date)                                                   AS as_of_date,
    toInt64(sumIf(b.quantity, b.amount > 0))                                 AS units_shipped_30d,
    toInt64(-sumIf(b.quantity, b.amount < 0))                                AS units_refunded_30d,
    units_shipped_30d - units_refunded_30d                                   AS net_units_30d,
    net_units_30d / 30.0                                                     AS avg_units_30d
FROM app.invoices_v2 AS h
INNER JOIN app.invoices_v2_items AS i ON i.invoice_id = h.id
INNER JOIN app.invoices_v2_item_breakdowns AS b ON b.item_id = i.id AND b.invoice_id = h.id
INNER JOIN app.amazon_marketplaces AS m ON m.id = h.marketplace_id
CROSS JOIN source_bounds AS bounds
WHERE h.source = 'amazon'
  AND i.amount_type = 'OurPricePrincipal'
  AND b.date BETWEEN bounds.as_of_date - 29 AND bounds.as_of_date
  AND b.quantity != 0
  AND coalesce(b.sku, '') != ''
  AND coalesce(m.amazon_marketplace_id, '') != ''
GROUP BY h.company_id, b.sku, m.amazon_marketplace_id
;

-- ===== 3. Fill both now, then wait until status = 'Finished' ====================================
SYSTEM REFRESH VIEW etl.sku_avg_fees_new;
SYSTEM REFRESH VIEW etl.sku_sales_velocity_30d_new;
SYSTEM WAIT VIEW etl.sku_avg_fees_new;
SYSTEM WAIT VIEW etl.sku_sales_velocity_30d_new;

-- ===== 4. Sanity check (expect > 0 rows; velocity as_of_date should be recent) ==================
SELECT 'sku_avg_fees_new' AS t, count() AS n, uniqExact(company_id) AS companies, NULL AS as_of FROM etl.sku_avg_fees_new
UNION ALL
SELECT 'sku_sales_velocity_30d_new', count(), uniqExact(company_id), max(as_of_date) FROM etl.sku_sales_velocity_30d_new;

-- ===== 5. Grants, then atomic swap (old objects kept as *_old until you drop them) ===============
GRANT SELECT ON etl.sku_avg_fees_new TO bi_admin, bi_internal;
RENAME TABLE
    etl.sku_avg_fees TO etl.sku_avg_fees_old,
    etl.sku_avg_fees_new TO etl.sku_avg_fees,
    etl.sku_sales_velocity_30d TO etl.sku_sales_velocity_30d_old,
    etl.sku_sales_velocity_30d_new TO etl.sku_sales_velocity_30d;

-- ===== 6. After a day of verification (these two were the last readers of the lines tables) =====
-- DROP VIEW etl.sku_avg_fees_old SYNC;
-- DROP VIEW etl.sku_sales_velocity_30d_old SYNC;
