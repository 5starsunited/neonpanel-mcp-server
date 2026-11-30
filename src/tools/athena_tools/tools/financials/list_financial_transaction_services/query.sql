-- Tool: financials_list_financial_transaction_services
-- Purpose: Catalog of the SERVICES (fee/charge line types) observed in a company's Amazon
--          financial transactions -- what each service is, which transactions it comes from,
--          and how it classifies into summary classes.
--
-- Source: Invoice V2 (app.invoices_v2 / _items / _item_breakdowns), one row per breakdown. A
-- "service" == the classification key (match_key): the Amazon amount_type, or a composite
-- '<type>:<description>' for ambiguous leaves. The CASE below MUST stay in sync with
-- financials_analyze_financial_transactions. Coverage is limited to Invoice V2 companies/periods.
--
-- No amounts are returned -- this is a metadata catalog (line/transaction counts only).

WITH params AS (
    SELECT
        toInt64({{company_id}}) AS company_id,
        {{report_months_array}} AS report_months,
        {{search}} AS search,
        {{only_unclassified}} AS only_unclassified,
        {{limit_top_n}} AS limit_top_n
),
src AS (
    SELECT
        CASE
            WHEN replaceRegexpOne(lowerUTF8(trimBoth(coalesce(s.name, ''))),
                     '^(amazon mcf |non-amazon |amazon |shopify )', '')
                 IN ('principal chargeback refund', 'commission chargeback refund', 'refundcommission chargeback refund')
                THEN 'ChargebackRefund:' || i.amount_type
            WHEN i.amount_type IN ('Base', 'BaseTax', 'Promo')
                THEN i.amount_type || ':' || COALESCE(i.description, '')
            WHEN i.amount_type = 'FBADisposalFee' AND toDate(b.date) < toDate('2026-06-19')
                THEN 'FBADisposalFee:legacy'
            WHEN i.amount_type = 'Tax'
                 AND (i.description = 'Adjustment'
                      OR endsWith(lowerUTF8(trimBoth(coalesce(s.name, ''))), ' adjustment'))
                THEN i.amount_type || ':' || COALESCE(i.description, '')
            ELSE i.amount_type
        END                                        AS service_key,
        'breakdown'                                AS line_kind,
        coalesce(s.name, '')                       AS transaction_type,
        i.description                              AS description,
        multiIf(startsWith(lowerUTF8(trimBoth(coalesce(s.name, ''))), 'non-amazon '), 'MFN',
                startsWith(lowerUTF8(trimBoth(coalesce(s.name, ''))), 'amazon mcf '), 'MCF', 'AFN')
                                                   AS fulfillment_network,
        formatDateTime(toDate(b.date), '%Y-%m')    AS posted_month,
        h.id                                       AS transaction_id,
        toFloat64(b.amount)                        AS amount
    FROM app.invoices_v2 h
    INNER JOIN app.invoices_v2_items i ON i.invoice_id = h.id
    INNER JOIN app.invoices_v2_item_breakdowns b ON b.item_id = i.id AND b.invoice_id = h.id
    LEFT JOIN app.services s ON toInt64(s.id) = toInt64(i.service_id)
    CROSS JOIN params p
    WHERE h.source = 'amazon'
      AND h.deleted_at IS NULL
      AND toInt64(h.company_id) = p.company_id
      AND (length(p.report_months) = 0 OR has(p.report_months, formatDateTime(toDate(b.date), '%Y-%m')))
      AND b.amount <> 0
),
agg AS (
    SELECT
        service_key,
        any(line_kind)                                                                 AS line_kind,
        arrayStringConcat(arraySlice(groupUniqArray(transaction_type), 1, 6), ', ')     AS origin_transaction_types,
        arrayStringConcat(arraySlice(groupUniqArray(COALESCE(description, '')), 1, 6), ' | ') AS origin_descriptions,
        min(posted_month)                                                              AS first_month,
        max(posted_month)                                                              AS last_month,
        count(*)                                                                       AS line_count,
        uniqExact(transaction_id)                                                      AS transaction_count,
        max(CASE WHEN amount > 0 THEN 1 ELSE 0 END)                                    AS has_pos,
        max(CASE WHEN amount < 0 THEN 1 ELSE 0 END)                                    AS has_neg,
        arrayStringConcat(groupUniqArray(COALESCE(fulfillment_network, '')), ', ')     AS fulfillment_networks
    FROM src
    GROUP BY service_key
),
cls AS (
    SELECT match_key, sign, fulfillment, summary_class, summary_subclass
    FROM staging.financial_transaction_class_map
)
SELECT
    a.service_key,
    a.line_kind,
    a.origin_transaction_types,
    a.origin_descriptions,
    a.first_month,
    a.last_month,
    a.line_count,
    a.transaction_count,
    CASE WHEN a.has_pos = 1 AND a.has_neg = 1 THEN 'POS,NEG'
         WHEN a.has_pos = 1 THEN 'POS' ELSE 'NEG' END                                  AS signs_seen,
    a.fulfillment_networks,
    cp.summary_class    AS pos_summary_class,
    cp.summary_subclass AS pos_summary_subclass,
    cn.summary_class    AS neg_summary_class,
    cn.summary_subclass AS neg_summary_subclass,
    CASE WHEN cf.match_key IS NOT NULL THEN 1 ELSE 0 END                               AS has_fulfillment_specific_rules,
    CASE WHEN (a.has_pos = 1 AND cp.match_key IS NULL AND cfp.match_key IS NULL)
           OR (a.has_neg = 1 AND cn.match_key IS NULL AND cfn.match_key IS NULL)
         THEN 1 ELSE 0 END                                                             AS is_unclassified
FROM agg a
LEFT JOIN cls cp  ON cp.match_key = a.service_key AND cp.sign = 'POS' AND cp.fulfillment = '*'
LEFT JOIN cls cn  ON cn.match_key = a.service_key AND cn.sign = 'NEG' AND cn.fulfillment = '*'
LEFT JOIN (SELECT DISTINCT match_key FROM cls WHERE fulfillment <> '*') cf  ON cf.match_key = a.service_key
LEFT JOIN (SELECT DISTINCT match_key FROM cls WHERE fulfillment <> '*' AND sign = 'POS') cfp ON cfp.match_key = a.service_key
LEFT JOIN (SELECT DISTINCT match_key FROM cls WHERE fulfillment <> '*' AND sign = 'NEG') cfn ON cfn.match_key = a.service_key
CROSS JOIN params p
WHERE (p.search IS NULL OR lower(a.service_key) LIKE '%' || lower(p.search) || '%')
  AND (p.only_unclassified = FALSE
       OR (a.has_pos = 1 AND cp.match_key IS NULL AND cfp.match_key IS NULL)
       OR (a.has_neg = 1 AND cn.match_key IS NULL AND cfn.match_key IS NULL))
ORDER BY a.line_count DESC, a.service_key ASC
LIMIT {{limit_top_n}}
