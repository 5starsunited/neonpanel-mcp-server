-- Tool: cogs_analyze_landed_cost_components
-- Purpose: landed cost per unit split by cost category (purchase price, freight, customs/duty,
--          inspection, FBA inbound/3PL, ...) for stock RECEIVED into a warehouse, averaged over a
--          window and for the latest order, in one query.
--
-- Data sources:
--   lh_compat.fifo_transactions_snapshot              receipts (quantity > 0, not invoices) + dimensions
--   lh_compat.inventory_transaction_landed_cost_details  cost lines per FIFO transaction (amount_type)
--   lh_compat.inventory_landed_cost_details            fallback amount_type for a cost line
--
-- Per-unit cost of a cost line = main_amount / quantity, exactly as fifo_transactions_snapshot computes
-- item_landed_cost, so total_landed_per_unit reconciles with item_landed_cost. Amounts are in the
-- company's main (base) currency. Averages are weighted by units received.
--
-- An "order" (batch) is the source batch of the units: the inventory order (IO), else the assembly
-- order (AO), else the batch document. batch_mode selects all orders in the window or only the latest
-- N per group; latest_* columns always describe the single latest order per group.

WITH params AS (
  SELECT
    {{company_ids_array}} AS company_ids,
    DATE {{start_date}} AS start_date,
    DATE {{end_date}} AS end_date,
    {{date_basis}} AS date_basis,
    {{exclude_adjustments}} AS exclude_adjustments,
    {{exclude_zero_cost}} AS exclude_zero_cost,
    {{skus_array}} AS skus,
    {{inventory_ids_array}} AS inventory_ids,
    {{brands_array}} AS brands,
    {{product_families_array}} AS product_families,
    {{child_asins_array}} AS child_asins,
    {{parent_asins_array}} AS parent_asins,
    {{vendors_array}} AS vendors,
    {{marketplaces_array}} AS marketplaces,
    {{countries_array}} AS countries,
    {{revenue_abcd_classes_array}} AS revenue_abcd_classes,
    {{pareto_abc_classes_array}} AS pareto_abc_classes,
    {{destination_warehouses_array}} AS destination_warehouses,
    {{origin_warehouses_array}} AS origin_warehouses,
    {{io_batch_ids_array}} AS io_batch_ids
),

receipts AS (
  SELECT
    ft.transaction_id,
    ft.company_id,
    ft.inventory_id,
    ft.sku,
    ft.fnsku,
    ft.brand,
    ft.product_family,
    ft.child_asin,
    ft.parent_asin,
    ft.vendor,
    ft.marketplace,
    ft.country,
    ft.marketplace_currency,
    COALESCE(ft.revenue_abcd_class, 'unclassified') AS revenue_abcd_class,
    COALESCE(ft.pareto_abc_class, 'unclassified') AS pareto_abc_class,
    ft.destination_warehouse,
    ft.origin_warehouse,
    CASE
      WHEN ft.io_batch_id IS NOT NULL THEN CONCAT('IO-', CAST(ft.io_batch_id AS VARCHAR))
      WHEN ft.ao_batch_id IS NOT NULL THEN CONCAT('AO-', CAST(ft.ao_batch_id AS VARCHAR))
      ELSE CONCAT(COALESCE(ft.batch_document_type, 'Batch'), '-', CAST(ft.batch_document_id AS VARCHAR))
    END AS batch_key,
    COALESCE(ft.io_batch_name, ft.ao_batch_name, ft.batch_document_name) AS batch_name,
    COALESCE(ft.io_batch_ref_number, ft.ao_batch_ref_number, ft.batch_document_ref_number) AS batch_ref_number,
    ft.document_type AS receipt_document_type,
    CAST(ft.document_date AS DATE) AS transaction_date,
    CAST(COALESCE(ft.received_date, ft.assembled_date) AS DATE) AS source_received_date,
    CAST(ft.quantity AS DOUBLE) AS units,
    CAST(COALESCE(ft.item_landed_cost, 0) AS DOUBLE) AS item_landed_cost,
    (
      ft.document_type = 'Adjustment'
      OR regexp_like(
        upper(concat_ws(' ', ft.io_batch_name, ft.io_batch_ref_number, ft.batch_document_name, ft.batch_document_ref_number)),
        'LOST20[0-9][0-9]|(^|[^A-Z])ACQ([^A-Z]|$)'
      )
    ) AS is_adjustment
  FROM awsdatacatalog.lh_compat.fifo_transactions_snapshot ft
  CROSS JOIN params p
  WHERE contains(p.company_ids, ft.company_id)
    AND ft.quantity > 0
    AND ft.document_type <> 'Invoice'
    AND (cardinality(p.skus) = 0 OR contains(p.skus, ft.sku))
    AND (cardinality(p.inventory_ids) = 0 OR contains(p.inventory_ids, ft.inventory_id))
    AND (cardinality(p.brands) = 0 OR contains(p.brands, ft.brand))
    AND (cardinality(p.product_families) = 0 OR contains(p.product_families, ft.product_family))
    AND (cardinality(p.child_asins) = 0 OR contains(p.child_asins, ft.child_asin))
    AND (cardinality(p.parent_asins) = 0 OR contains(p.parent_asins, ft.parent_asin))
    AND (cardinality(p.vendors) = 0 OR contains(p.vendors, ft.vendor))
    AND (cardinality(p.marketplaces) = 0 OR contains(p.marketplaces, ft.marketplace))
    AND (cardinality(p.countries) = 0 OR contains(p.countries, ft.country) OR contains(p.countries, ft.market_country_code))
    AND (cardinality(p.revenue_abcd_classes) = 0 OR contains(p.revenue_abcd_classes, upper(ft.revenue_abcd_class)))
    AND (cardinality(p.pareto_abc_classes) = 0 OR contains(p.pareto_abc_classes, upper(ft.pareto_abc_class)))
    AND (cardinality(p.destination_warehouses) = 0 OR contains(p.destination_warehouses, ft.destination_warehouse))
    AND (cardinality(p.origin_warehouses) = 0 OR contains(p.origin_warehouses, ft.origin_warehouse))
    AND (cardinality(p.io_batch_ids) = 0 OR contains(p.io_batch_ids, ft.io_batch_id))
),

windowed AS (
  SELECT
    r.*,
    CASE WHEN p.date_basis = 'received_date' THEN COALESCE(r.source_received_date, r.transaction_date) ELSE r.transaction_date END AS basis_date,
    date_format(
      CASE WHEN p.date_basis = 'received_date' THEN COALESCE(r.source_received_date, r.transaction_date) ELSE r.transaction_date END,
      '%Y-%m'
    ) AS receipt_month
  FROM receipts r
  CROSS JOIN params p
  WHERE (CASE WHEN p.date_basis = 'received_date' THEN COALESCE(r.source_received_date, r.transaction_date) ELSE r.transaction_date END)
        BETWEEN p.start_date AND p.end_date
    AND (NOT p.exclude_adjustments OR NOT r.is_adjustment)
    AND (NOT p.exclude_zero_cost OR r.item_landed_cost > 0)
),

cost_lines AS (
  SELECT
    itlc.transaction_id,
    COALESCE(NULLIF(trim(itlc.amount_type), ''), ilcd.amount_type, 'Unknown') AS cost_type,
    SUM(itlc.main_amount / NULLIF(itlc.quantity, 0)) AS per_unit
  FROM awsdatacatalog.lh_compat.inventory_transaction_landed_cost_details itlc
  LEFT JOIN awsdatacatalog.lh_compat.inventory_landed_cost_details ilcd
    ON ilcd.id = itlc.landed_cost_id
  WHERE itlc.transaction_id IN (SELECT transaction_id FROM windowed)
  GROUP BY 1, 2
),

cost_lines_categorized AS (
  SELECT
    cl.transaction_id,
    cl.cost_type,
    {{category_case}} AS cost_category,
    COALESCE(cl.per_unit, 0) AS per_unit
  FROM cost_lines cl
),

cost_wide AS (
  SELECT
    transaction_id,
    SUM(IF(cost_category = 'purchase_price', per_unit, 0)) AS purchase_price_u,
    SUM(IF(cost_category = 'assembled_cost', per_unit, 0)) AS assembled_cost_u,
    SUM(IF(cost_category = 'freight', per_unit, 0)) AS freight_u,
    SUM(IF(cost_category = 'customs_duty', per_unit, 0)) AS customs_duty_u,
    SUM(IF(cost_category = 'inspection', per_unit, 0)) AS inspection_u,
    SUM(IF(cost_category = 'fba_inbound_3pl', per_unit, 0)) AS fba_inbound_3pl_u,
    SUM(IF(cost_category = 'packing_labeling', per_unit, 0)) AS packing_labeling_u,
    SUM(IF(cost_category = 'other', per_unit, 0)) AS other_u,
    SUM(per_unit) AS total_u,
    filter(array_agg(IF(cost_category = 'other', cost_type)), x -> x IS NOT NULL) AS other_cost_types
  FROM cost_lines_categorized
  GROUP BY transaction_id
),

receipt_costs AS (
  SELECT
    w.*,
    COALESCE(cw.purchase_price_u, 0) AS purchase_price_u,
    COALESCE(cw.assembled_cost_u, 0) AS assembled_cost_u,
    COALESCE(cw.freight_u, 0) AS freight_u,
    COALESCE(cw.customs_duty_u, 0) AS customs_duty_u,
    COALESCE(cw.inspection_u, 0) AS inspection_u,
    COALESCE(cw.fba_inbound_3pl_u, 0) AS fba_inbound_3pl_u,
    COALESCE(cw.packing_labeling_u, 0) AS packing_labeling_u,
    COALESCE(cw.other_u, 0) AS other_u,
    COALESCE(cw.total_u, w.item_landed_cost) AS total_u,
    COALESCE(cw.other_cost_types, CAST(ARRAY[] AS ARRAY(VARCHAR))) AS other_cost_types
  FROM windowed w
  LEFT JOIN cost_wide cw ON cw.transaction_id = w.transaction_id
),

batch_level AS (
  SELECT
    {{group_cols_select}}
    batch_key,
    max(batch_name) AS batch_name,
    max(batch_ref_number) AS batch_ref_number,
    max(basis_date) AS batch_date,
    min(basis_date) AS batch_first_date,
    COUNT(*) AS receipts_count,
    SUM(units) AS units,
    SUM(IF(total_u <= 0, units, 0)) AS units_missing_cost,
    SUM(units * purchase_price_u) AS purchase_price_amt,
    SUM(units * assembled_cost_u) AS assembled_cost_amt,
    SUM(units * freight_u) AS freight_amt,
    SUM(units * customs_duty_u) AS customs_duty_amt,
    SUM(units * inspection_u) AS inspection_amt,
    SUM(units * fba_inbound_3pl_u) AS fba_inbound_3pl_amt,
    SUM(units * packing_labeling_u) AS packing_labeling_amt,
    SUM(units * other_u) AS other_amt,
    SUM(units * total_u) AS total_amt,
    array_distinct(flatten(array_agg(other_cost_types))) AS other_cost_types
  FROM receipt_costs
  GROUP BY {{batch_group_by}}
),

ranked AS (
  SELECT
    b.*,
    ROW_NUMBER() OVER ({{partition_clause}} ORDER BY b.batch_date DESC, b.batch_key DESC) AS batch_rank
  FROM batch_level b
),

selected AS (
  SELECT * FROM ranked WHERE batch_rank <= {{batch_limit}}
),

agg AS (
  SELECT
    {{agg_cols_select}}
    COUNT(*) AS batches_count,
    SUM(receipts_count) AS receipts_count,
    SUM(units) AS units_received,
    SUM(units_missing_cost) AS units_missing_cost,
    SUM(purchase_price_amt) AS purchase_price_amt,
    SUM(assembled_cost_amt) AS assembled_cost_amt,
    SUM(freight_amt) AS freight_amt,
    SUM(customs_duty_amt) AS customs_duty_amt,
    SUM(inspection_amt) AS inspection_amt,
    SUM(fba_inbound_3pl_amt) AS fba_inbound_3pl_amt,
    SUM(packing_labeling_amt) AS packing_labeling_amt,
    SUM(other_amt) AS other_amt,
    SUM(total_amt) AS total_amt,
    min(batch_first_date) AS first_receipt_date,
    max(batch_date) AS last_receipt_date,
    array_join(array_distinct(flatten(array_agg(other_cost_types))), '; ') AS other_cost_types
  FROM selected
  GROUP BY {{agg_group_by}}
),

latest AS (
  SELECT * FROM ranked WHERE batch_rank = 1
)

{{final_query}}
