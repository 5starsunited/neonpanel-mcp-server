-- Tool: financials_analyze_financial_transactions (Athena / lakehouse)
-- Source: Invoice V2 (lh_aurora.invoices_v2 / _items / _item_breakdowns, the Aurora CDC copies),
-- the processed invoice layer that replaced the retired SP-API financial transaction lines.
-- Classification uses lh_marts.amazon_profitability_class_map (match_key x sign x fulfillment) with
-- the lh_marts.amazon_profitability_service_class_map service fallback, as the Amazon Profitability
-- mart (lh_marts.amazon_profitability_invoice_lines) does. Both maps are row-for-row copies of the
-- ClickHouse staging.financial_transaction_class_map / staging.service_summary_class_map.
-- Coverage is limited to companies/periods loaded into Invoice V2. Amounts are native currency.
-- The optional {{period_expr}} adds day/week/month/quarter/year time buckets;
-- periodicity='none' preserves the class/subclass/currency report shape.
-- Port of the ClickHouse query: unmatched LEFT JOINs give NULL (Trino), so the COALESCE chain and
-- the fx_missing flag work as written.
WITH
rates AS (
    -- native -> USD per currency and rate date (max rate when a date repeats)
    SELECT lower(currency) AS currency_key, "date" AS rate_date, max(CAST(rate AS double)) AS rate
    FROM lh_aurora.currency_rates
    WHERE "date" IS NOT NULL
    GROUP BY lower(currency), "date"
),
fx AS (
    -- one row per currency and calendar day: the latest rate on or before that day
    -- (the ClickHouse ASOF JOIN fx.rate_date <= posted day)
    SELECT r.currency_key, d.day AS rate_date, r.rate
    FROM (
        SELECT currency_key, rate_date, rate,
               lead(rate_date) OVER (PARTITION BY currency_key ORDER BY rate_date) AS next_date
        FROM rates
    ) AS r
    CROSS JOIN UNNEST(sequence(r.rate_date,
        coalesce(date_add('day', -1, r.next_date), greatest(r.rate_date, date_add('year', 3, current_date))),
        INTERVAL '1' DAY)) AS d (day)
),
v2_lines AS (
    SELECT
        h.company_id                                                 AS company_id,
        date_format(b."date", '%Y-%m')                               AS posted_month,
        b."date"                                                     AS posted_date_day,
        coalesce(m.amazon_marketplace_id, '')                        AS marketplace_id,
        coalesce(m.name, '')                                         AS marketplace_name,
        i.amount_type                                                AS breakdown_type,
        i.description                                                AS description,
        lower(trim(coalesce(s.name, '')))                            AS service_name,
        upper(h.currency)                                            AS currency,
        CAST(b.amount AS double)                                     AS amount
    FROM lh_aurora.invoices_v2 h
    INNER JOIN lh_aurora.invoices_v2_items i ON i.invoice_id = h.id
    INNER JOIN lh_aurora.invoices_v2_item_breakdowns b ON b.item_id = i.id AND b.invoice_id = h.id
    LEFT JOIN lh_aurora.services s ON s.id = i.service_id
    LEFT JOIN lh_aurora.amazon_marketplaces m ON m.id = h.marketplace_id
    WHERE h.source = 'amazon'
      AND h.deleted_at IS NULL
      AND h.company_id = {{company_id}}
),
source_rows AS (
    SELECT r.*
    FROM v2_lines r
    WHERE {{report_months_filter}}
      AND {{marketplaces_filter}}
      AND {{start_date_filter}}
      AND {{end_date_filter}}
),
keyed_lines AS (
    SELECT
        r.*,
        regexp_replace(r.service_name, '^(amazon mcf |non-amazon |amazon |shopify )', '') AS service_key
    FROM source_rows r
    WHERE r.amount <> 0
),
all_lines AS (
    SELECT
        CASE
            WHEN service_key IN ('principal chargeback refund', 'commission chargeback refund',
                                 'refundcommission chargeback refund')
                THEN 'ChargebackRefund:' || breakdown_type
            WHEN breakdown_type IN ('Base', 'BaseTax', 'Promo')
                THEN breakdown_type || ':' || COALESCE(description, '')
            WHEN breakdown_type = 'FBADisposalFee' AND posted_date_day < DATE '2026-06-19'
                THEN 'FBADisposalFee:legacy'
            -- Tax Amazon charges on the ad invoice is an advertising cost, not sales tax
            -- (clickhouse_etl migration 0098, as in the Amazon Profitability adapter).
            WHEN breakdown_type = 'Tax' AND description = 'ProductAdsPayment'
                THEN 'Tax:ProductAdsPayment'
            WHEN breakdown_type = 'Tax'
                 AND (description = 'Adjustment' OR service_name LIKE '% adjustment')
                THEN breakdown_type || ':' || COALESCE(description, '')
            ELSE breakdown_type
        END                    AS match_key,
        CASE WHEN service_name LIKE 'non-amazon %' THEN 'MFN'
             WHEN service_name LIKE 'amazon mcf %' THEN 'MCF'
             ELSE 'AFN' END    AS fulfillment_network,
        service_key,
        regexp_replace(service_key, ' (order|refund|other-transaction|liquidations)$', '') AS service_token,
        currency,
        posted_date_day,
        amount
    FROM keyed_lines
),
priced_lines AS (
    SELECT
        l.match_key,
        l.fulfillment_network,
        l.service_key,
        l.service_token,
        COALESCE(l.currency, 'UNKNOWN') AS currency,
        l.posted_date_day,
        l.amount,
        CASE WHEN {{consolidation_currency}} IS NOT NULL
                  AND fr.rate IS NOT NULL AND fc.rate IS NOT NULL AND fc.rate <> 0
             THEN l.amount * fr.rate / fc.rate
        END AS amount_consolidated,
        CASE WHEN {{consolidation_currency}} IS NOT NULL
                  AND (fr.rate IS NULL OR fc.rate IS NULL OR fc.rate = 0)
             THEN 1 ELSE 0
        END AS fx_missing
    FROM all_lines l
    LEFT JOIN fx fr
      ON fr.currency_key = lower(l.currency)
     AND fr.rate_date = l.posted_date_day
    LEFT JOIN fx fc
      ON fc.currency_key = lower({{consolidation_currency}})
     AND fc.rate_date = l.posted_date_day
),
transaction_class_map AS (
    SELECT match_key, sign, fulfillment, summary_class, summary_subclass, class_order, subclass_order
    FROM lh_marts.amazon_profitability_class_map
),
service_class_map AS (
    -- one rule per service_key (ClickHouse: ORDER BY service_key, summary_class, summary_subclass LIMIT 1 BY service_key)
    SELECT service_key, summary_class, summary_subclass, class_order, subclass_order
    FROM (
        SELECT m.*, row_number() OVER (PARTITION BY service_key ORDER BY summary_class, summary_subclass) AS rn
        FROM lh_marts.amazon_profitability_service_class_map m
    )
    WHERE rn = 1
),
resolved AS (
    SELECT
        l.match_key           AS match_key,
        l.currency            AS currency,
        l.posted_date_day     AS posted_date_day,
        l.amount              AS amount,
        l.amount_consolidated AS amount_consolidated,
        l.fx_missing          AS fx_missing,
        COALESCE(ms.summary_class,    mw.summary_class,    sc.summary_class,    st.summary_class)    AS summary_class,
        COALESCE(ms.summary_subclass, mw.summary_subclass, sc.summary_subclass, st.summary_subclass) AS summary_subclass,
        COALESCE(ms.class_order,      mw.class_order,      sc.class_order,      st.class_order)      AS class_order,
        COALESCE(ms.subclass_order,   mw.subclass_order,   sc.subclass_order,   st.subclass_order)   AS subclass_order
    FROM priced_lines l
    LEFT JOIN transaction_class_map ms
      ON ms.match_key = l.match_key
     AND ms.sign = CASE WHEN l.amount >= 0 THEN 'POS' ELSE 'NEG' END
     AND ms.fulfillment = l.fulfillment_network
    LEFT JOIN transaction_class_map mw
      ON mw.match_key = l.match_key
     AND mw.sign = CASE WHEN l.amount >= 0 THEN 'POS' ELSE 'NEG' END
     AND mw.fulfillment = '*'
    LEFT JOIN service_class_map sc ON sc.service_key = l.service_key
    LEFT JOIN service_class_map st ON st.service_key = l.service_token
),
combined AS (
    SELECT
        COALESCE(summary_class, 'Unclassified')               AS summary_class,
        COALESCE(summary_subclass, 'Unmapped: ' || match_key) AS summary_subclass,
        COALESCE(class_order, 9)                              AS class_order,
        COALESCE(subclass_order, 999)                         AS subclass_order,
        currency,
        -- Time bucket over the marketplace-local posted day. {{period_expr}} is
        -- CAST(NULL AS date) when periodicity='none' (single group, period=NULL),
        -- else date_trunc('day'|'week'|'month'|'quarter'|'year', posted_date_day).
        {{period_expr}}                                       AS period,
        amount,
        amount_consolidated,
        fx_missing
    FROM resolved
),
subclass_summary AS (
    SELECT
        summary_class,
        summary_subclass,
        currency,
        period,
        MIN(class_order) AS class_order,
        MIN(subclass_order) AS subclass_order,
        SUM(CASE WHEN amount < 0 THEN amount ELSE 0 END) AS debits,
        SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) AS credits,
        SUM(amount) AS net_amount,
        SUM(amount_consolidated) AS net_amount_consolidated,
        SUM(fx_missing) AS fx_missing_lines,
        COUNT(*) AS line_count
    FROM combined
    GROUP BY summary_class, summary_subclass, currency, period
),
final_rows AS (
    SELECT s.*
    FROM subclass_summary s
    WHERE {{summary_classes_filter}}
      AND {{summary_subclasses_filter}}
)
SELECT
    CAST(f.period AS varchar) AS period,
    f.class_order,
    f.subclass_order,
    f.summary_class,
    f.summary_subclass,
    f.currency,
    round(f.debits, 2)  AS debits,
    round(f.credits, 2) AS credits,
    round(f.net_amount, 2) AS net_amount,
    {{consolidation_currency}} AS consolidation_currency,
    round(f.net_amount_consolidated, 2) AS net_amount_consolidated,
    f.fx_missing_lines,
    f.line_count
FROM final_rows f
-- period leads the ordering so time-series results come back chronologically;
-- when periodicity='none' every period is NULL, so this leading key is a no-op.
ORDER BY f.period ASC, {{sort_column}} {{sort_direction}}, f.class_order ASC, f.subclass_order ASC, f.currency ASC
LIMIT {{limit_top_n}}
