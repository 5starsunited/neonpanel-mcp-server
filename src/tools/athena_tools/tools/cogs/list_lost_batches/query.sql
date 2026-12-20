-- Tool: cogs_list_lost_batches
-- Lists FIFO transactions with a cost-tracking problem, valued by what is MISSING,
-- not by the cost that is present.
--
-- issue modes ({{issue_filter}}):
--   missing_cost    : item_landed_cost is 0/NULL (default; the real "lost COGS")
--   no_source_batch : neither an IO (purchase) nor an AO (assembly) source batch
--   all             : either of the above
--
-- Amounts:
--   carried_cost_total     = |quantity| × item_landed_cost (cost that IS there)
--   estimated_missing_cost = |quantity| × reference cost, only for missing-cost rows
--   Reference cost: own purchase price, else the same inventory item's quantity-weighted
--   landed cost across the whole company, else the same SKU's.
-- Window totals (total_*) cover every matching row, not just the returned page.

WITH date_range AS (
  SELECT
    {{start_date}} AS start_date,
    {{end_date}} AS end_date
),

ref_cost_inventory AS (
  SELECT
    ft.company_id,
    ft.inventory_id,
    SUM(ABS(ft.quantity) * ft.item_landed_cost) / NULLIF(SUM(ABS(ft.quantity)), 0) AS ref_unit_cost
  FROM lh_compat.fifo_transactions_snapshot ft
  WHERE ft.company_id IN ({{company_id_list}})
    AND COALESCE(ft.item_landed_cost, 0) > 0
    AND COALESCE(ft.quantity, 0) <> 0
    AND ft.inventory_id IS NOT NULL
  GROUP BY ft.company_id, ft.inventory_id
),

ref_cost_sku AS (
  SELECT
    ft.company_id,
    ft.sku,
    SUM(ABS(ft.quantity) * ft.item_landed_cost) / NULLIF(SUM(ABS(ft.quantity)), 0) AS ref_unit_cost
  FROM lh_compat.fifo_transactions_snapshot ft
  WHERE ft.company_id IN ({{company_id_list}})
    AND COALESCE(ft.item_landed_cost, 0) > 0
    AND COALESCE(ft.quantity, 0) <> 0
    AND ft.sku IS NOT NULL
  GROUP BY ft.company_id, ft.sku
),

flagged AS (
  SELECT
    ft.transaction_id,
    ft.company_id,
    ft.document_type,
    ft.document_id,
    ft.document_name,
    ft.document_ref_number,
    ft.document_date,
    ft.sku,
    ft.inventory_id,
    ft.marketplace,
    ft.market_country_code AS country,
    ft.marketplace_currency,
    ft.origin_warehouse,
    ft.destination_warehouse,
    ft.io_batch_id,
    ft.ao_batch_id,
    CASE
      WHEN ft.io_batch_id IS NOT NULL THEN 'IO'
      WHEN ft.ao_batch_id IS NOT NULL THEN 'AO'
    END AS source_batch_type,
    ft.quantity,
    ft.item_purchase_price,
    ft.item_landed_cost - ft.item_purchase_price AS item_logistics_cost,
    ft.item_landed_cost,
    CASE WHEN COALESCE(ft.item_landed_cost, 0) > 0 THEN 'has_cost' ELSE 'missing_cost' END AS cost_status,
    ABS(ft.quantity) * COALESCE(ft.item_landed_cost, 0) AS carried_cost_total,
    CASE WHEN COALESCE(ft.item_landed_cost, 0) = 0 THEN
      COALESCE(NULLIF(ft.item_purchase_price, 0), rci.ref_unit_cost, rcs.ref_unit_cost)
    END AS reference_unit_cost,
    CASE
      WHEN COALESCE(ft.item_landed_cost, 0) > 0 THEN NULL
      WHEN COALESCE(ft.item_purchase_price, 0) > 0 THEN 'own_purchase_price'
      WHEN rci.ref_unit_cost IS NOT NULL THEN 'inventory_item_avg'
      WHEN rcs.ref_unit_cost IS NOT NULL THEN 'sku_avg'
      ELSE 'none'
    END AS estimate_basis
  FROM lh_compat.fifo_transactions_snapshot ft
  CROSS JOIN date_range dr
  LEFT JOIN ref_cost_inventory rci
    ON rci.company_id = ft.company_id AND rci.inventory_id = ft.inventory_id
  LEFT JOIN ref_cost_sku rcs
    ON rcs.company_id = ft.company_id AND rcs.sku = ft.sku
  WHERE ft.company_id IN ({{company_id_list}})
    AND COALESCE(ft.quantity, 0) <> 0
    AND ft.document_date >= dr.start_date
    AND ft.document_date <= dr.end_date
    AND ({{issue_filter}})
    AND ({{sku_filter}})
    AND ({{inventory_filter}})
    AND ({{marketplace_filter}})
    AND ({{country_filter}})
    AND ({{revenue_abcd_class_filter}})
    AND ({{pareto_abc_class_filter}})
    AND ({{document_type_filter}})
    AND ({{warehouse_filter}})
),

valued AS (
  SELECT
    f.*,
    CASE WHEN f.cost_status = 'missing_cost'
      THEN ABS(f.quantity) * COALESCE(f.reference_unit_cost, 0) ELSE 0 END AS estimated_missing_cost
  FROM flagged f
)

SELECT
  transaction_id,
  company_id,
  document_type,
  document_id,
  document_name,
  document_ref_number,
  CAST(document_date AS VARCHAR) AS document_date,
  sku,
  inventory_id,
  marketplace,
  country,
  marketplace_currency,
  origin_warehouse,
  destination_warehouse,
  io_batch_id,
  ao_batch_id,
  source_batch_type,
  quantity,
  ROUND(item_purchase_price, 4) AS item_purchase_price,
  ROUND(item_logistics_cost, 4) AS item_logistics_cost,
  ROUND(item_landed_cost, 4) AS item_landed_cost,
  cost_status,
  ROUND(carried_cost_total, 2) AS carried_cost_total,
  ROUND(reference_unit_cost, 4) AS reference_unit_cost,
  estimate_basis,
  ROUND(estimated_missing_cost, 2) AS estimated_missing_cost,
  -- Back-compat: lost_amount_total now means the estimated MISSING cost (was qty × present cost)
  ROUND(estimated_missing_cost, 2) AS lost_amount_total,
  COUNT(*) OVER () AS total_rows,
  SUM(CASE WHEN cost_status = 'missing_cost' THEN ABS(quantity) ELSE 0 END) OVER () AS total_units_missing_cost,
  SUM(CASE WHEN cost_status = 'missing_cost' AND reference_unit_cost IS NULL THEN ABS(quantity) ELSE 0 END) OVER () AS total_units_unestimated,
  ROUND(SUM(estimated_missing_cost) OVER (), 2) AS total_estimated_missing_cost,
  ROUND(SUM(carried_cost_total) OVER (), 2) AS total_carried_cost
FROM valued
ORDER BY estimated_missing_cost DESC, ABS(quantity) DESC, transaction_id
OFFSET {{offset}}
LIMIT {{limit}}
