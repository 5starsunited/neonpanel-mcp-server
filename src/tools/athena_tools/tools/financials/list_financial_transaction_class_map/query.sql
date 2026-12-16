-- Tool: financials_list_financial_transaction_class_map (Athena / lakehouse)
-- Purpose: The classification RULEBOOK -- how services (match_keys) map to summary classes and
--          subclasses. One row per (match_key, sign, fulfillment) rule.
-- Source: lh_marts.amazon_profitability_class_map, the org-level map (literal rows in the lakehouse
-- repo, merge/cdc_merge/marts_sql/amazon_profitability_class_map.sql), copied row for row from the
-- ClickHouse staging.financial_transaction_class_map this tool used to read. The same map drives
-- financials_analyze_financial_transactions and the Amazon Profitability marts.

SELECT
    m.match_key            AS service_key,
    m.sign,
    m.fulfillment,
    m.summary_class,
    m.summary_subclass,
    m.class_order,
    m.subclass_order
FROM lh_marts.amazon_profitability_class_map m
WHERE {{search_filter}}
  AND {{summary_classes_filter}}
ORDER BY m.class_order, m.subclass_order, m.match_key, m.sign, m.fulfillment
LIMIT {{limit_top_n}}
