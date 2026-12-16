-- Tool: financials_list_financial_transaction_services (Athena / lakehouse)
-- Purpose: Catalog of the SERVICES (fee/charge line types) observed in a company's Amazon
--          financial transactions -- what each service is, which transactions it comes from,
--          and how it classifies into summary classes.
--
-- Source: Invoice V2 (lh_aurora.invoices_v2 / _items / _item_breakdowns), one row per breakdown. A
-- "service" == the classification key (match_key): the Amazon amount_type, or a composite
-- '<type>:<description>' for ambiguous leaves. The CASE below MUST stay in sync with
-- financials_analyze_financial_transactions. Coverage is limited to Invoice V2 companies/periods.
-- Rules: lh_marts.amazon_profitability_class_map (copy of ClickHouse staging.financial_transaction_class_map).
--
-- No amounts are returned -- this is a metadata catalog (line/transaction counts only).

WITH
src AS (
    SELECT
        CASE
            WHEN regexp_replace(lower(trim(coalesce(s.name, ''))),
                     '^(amazon mcf |non-amazon |amazon |shopify )', '')
                 IN ('principal chargeback refund', 'commission chargeback refund', 'refundcommission chargeback refund')
                THEN 'ChargebackRefund:' || i.amount_type
            WHEN i.amount_type IN ('Base', 'BaseTax', 'Promo')
                THEN i.amount_type || ':' || COALESCE(i.description, '')
            WHEN i.amount_type = 'FBADisposalFee' AND b."date" < DATE '2026-06-19'
                THEN 'FBADisposalFee:legacy'
            WHEN i.amount_type = 'Tax'
                 AND (i.description = 'Adjustment'
                      OR lower(trim(coalesce(s.name, ''))) LIKE '% adjustment')
                THEN i.amount_type || ':' || COALESCE(i.description, '')
            ELSE i.amount_type
        END                                        AS service_key,
        'breakdown'                                AS line_kind,
        coalesce(s.name, '')                       AS transaction_type,
        i.description                              AS description,
        CASE WHEN lower(trim(coalesce(s.name, ''))) LIKE 'non-amazon %' THEN 'MFN'
             WHEN lower(trim(coalesce(s.name, ''))) LIKE 'amazon mcf %' THEN 'MCF'
             ELSE 'AFN' END                        AS fulfillment_network,
        date_format(b."date", '%Y-%m')             AS posted_month,
        h.id                                       AS transaction_id,
        CAST(b.amount AS double)                   AS amount
    FROM lh_aurora.invoices_v2 h
    INNER JOIN lh_aurora.invoices_v2_items i ON i.invoice_id = h.id
    INNER JOIN lh_aurora.invoices_v2_item_breakdowns b ON b.item_id = i.id AND b.invoice_id = h.id
    LEFT JOIN lh_aurora.services s ON s.id = i.service_id
    WHERE h.source = 'amazon'
      AND h.deleted_at IS NULL
      AND h.company_id = {{company_id}}
      AND {{report_months_filter}}
      AND b.amount <> 0
),
agg AS (
    SELECT
        service_key,
        arbitrary(line_kind)                                                           AS line_kind,
        array_join(slice(array_agg(DISTINCT transaction_type), 1, 6), ', ')            AS origin_transaction_types,
        array_join(slice(array_agg(DISTINCT COALESCE(description, '')), 1, 6), ' | ')  AS origin_descriptions,
        min(posted_month)                                                              AS first_month,
        max(posted_month)                                                              AS last_month,
        count(*)                                                                       AS line_count,
        count(DISTINCT transaction_id)                                                 AS transaction_count,
        max(CASE WHEN amount > 0 THEN 1 ELSE 0 END)                                    AS has_pos,
        max(CASE WHEN amount < 0 THEN 1 ELSE 0 END)                                    AS has_neg,
        array_join(array_agg(DISTINCT COALESCE(fulfillment_network, '')), ', ')        AS fulfillment_networks
    FROM src
    GROUP BY service_key
),
cls AS (
    SELECT match_key, sign, fulfillment, summary_class, summary_subclass
    FROM lh_marts.amazon_profitability_class_map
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
WHERE {{search_filter}}
  AND ({{only_unclassified}} = FALSE
       OR (a.has_pos = 1 AND cp.match_key IS NULL AND cfp.match_key IS NULL)
       OR (a.has_neg = 1 AND cn.match_key IS NULL AND cfn.match_key IS NULL))
ORDER BY a.line_count DESC, a.service_key ASC
LIMIT {{limit_top_n}}
