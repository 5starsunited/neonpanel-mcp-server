WITH latest_snapshot AS (
  SELECT {{snapshot_expression}} AS snapshot_at
),
requested_companies AS (
  SELECT unnest([{{company_ids_sql}}]) AS company_id
),
requested_months AS (
  SELECT month_start
  FROM generate_series(
    DATE '{{start_month}}-01',
    DATE '{{end_exclusive_month}}-01' - INTERVAL 1 MONTH,
    INTERVAL 1 MONTH
  ) AS months(month_start)
),
facts AS (
  SELECT f.*
  FROM lh_marts.amazon_profitability AS f
  CROSS JOIN latest_snapshot AS latest
  WHERE f.snapshot_at = latest.snapshot_at
    AND f.company_id IN ({{company_ids_sql}})
    AND f.amount_view = 'Original'
    AND f.is_profitability = 1
    AND f.transaction_date >= DATE '{{start_month}}-01'
    AND f.transaction_date < DATE '{{end_exclusive_month}}-01'
),
document_lines AS (
  SELECT
    company_id,
    date_trunc('month', transaction_date) AS month_start,
    document_type,
    document_id,
    inventory_id,
    sum(coalesce(net_revenue, 0e0)) AS revenue,
    sum(coalesce(cogs, 0e0)) AS cogs
  FROM facts
  WHERE document_type IN ('Invoice V2', 'Bill')
  GROUP BY
    company_id,
    date_trunc('month', transaction_date),
    document_type,
    document_id,
    inventory_id
),
documents AS (
  SELECT
    company_id,
    month_start,
    document_type,
    document_id,
    sum(revenue) AS revenue,
    sum(cogs) AS cogs
  FROM document_lines
  GROUP BY company_id, month_start, document_type, document_id
),
monthly_documents AS (
  SELECT
    company_id,
    month_start,
    count_if(document_type = 'Invoice V2') AS invoice_count,
    count_if(document_type = 'Bill') AS bill_count
  FROM documents
  GROUP BY company_id, month_start
),
monthly_cogs_coverage AS (
  SELECT
    company_id,
    month_start,
    100.0 * sum(IF(document_type = 'Invoice V2' AND revenue > 0 AND cogs <> 0, revenue, 0e0))
      / nullif(sum(IF(document_type = 'Invoice V2' AND revenue > 0, revenue, 0e0)), 0e0)
      AS cogs_coverage_pct
  FROM document_lines
  GROUP BY company_id, month_start
),
company_documents AS (
  SELECT
    company_id,
    min(IF(document_type = 'Invoice V2', month_start, CAST(NULL AS timestamp))) AS first_invoice_month,
    max(IF(document_type = 'Invoice V2', month_start, CAST(NULL AS timestamp))) AS last_invoice_month,
    sum(IF(document_type = 'Invoice V2', 1, 0)) AS invoice_count,
    sum(IF(document_type = 'Bill', 1, 0)) AS bill_count
  FROM documents
  GROUP BY company_id
),
company_cogs_coverage AS (
  SELECT
    company_id,
    100.0 * sum(IF(document_type = 'Invoice V2' AND revenue > 0 AND cogs <> 0, revenue, 0e0))
      / nullif(sum(IF(document_type = 'Invoice V2' AND revenue > 0, revenue, 0e0)), 0e0)
      AS cogs_coverage_pct
  FROM document_lines
  GROUP BY company_id
),
channel_first_month AS (
  SELECT
    company_id,
    channel,
    min(date_trunc('month', transaction_date)) AS first_month
  FROM facts
  WHERE document_type = 'Invoice V2' AND channel IS NOT NULL AND channel <> ''
  GROUP BY company_id, channel
),
channel_maps AS (
  SELECT
    company_id,
    to_json(map(list(channel), list(strftime(first_month, '%Y-%m')))) AS channels_json
  FROM channel_first_month
  GROUP BY company_id
),
monthly_exceptions AS (
  SELECT
    company_id,
    date_trunc('month', try_cast(issue_date AS date)) AS month_start,
    count(*) AS exceptions_count
  FROM lh_marts.amazon_profitability_exceptions
  WHERE company_id IN ({{company_ids_sql}})
    AND try_cast(issue_date AS date) >= DATE '{{start_month}}-01'
    AND try_cast(issue_date AS date) < DATE '{{end_exclusive_month}}-01'
  GROUP BY company_id, date_trunc('month', try_cast(issue_date AS date))
),
company_exceptions AS (
  SELECT company_id, sum(exceptions_count) AS exceptions_count
  FROM monthly_exceptions
  GROUP BY company_id
),
storage_postings AS (
  SELECT f.company_id, date_trunc('month', f.transaction_date) AS posted_month,
    sum(CAST(f.fba_storage_fee AS DECIMAL(24,6))) AS posted,
    sum(CAST(f.fba_storage_fee AS DECIMAL(24,6))) FILTER (
      WHERE f.fee_type IN ('storage', 'long_term_storage')
    ) AS shifted
  FROM lh_marts.amazon_profitability AS f
  CROSS JOIN latest_snapshot AS latest
  WHERE f.snapshot_at = latest.snapshot_at AND f.company_id IN ({{company_ids_sql}})
    AND f.amount_view = 'Original' AND f.is_profitability = 1
    AND f.transaction_date >= DATE '{{start_month}}-01'
    AND f.transaction_date < DATE '{{end_exclusive_month}}-01' + INTERVAL 1 MONTH
    AND f.fba_storage_fee <> 0
  GROUP BY f.company_id, date_trunc('month', f.transaction_date)
),
storage_timing AS (
  SELECT c.company_id, strftime(m.month_start, '%Y-%m') AS month,
    sum(coalesce(p.posted, 0)) AS posted_storage_usd,
    sum(coalesce(p.shifted, 0)) AS shifted_to_previous_month_usd,
    sum(coalesce(n.shifted, 0)) AS received_from_next_month_usd
  FROM requested_companies c CROSS JOIN requested_months m
  LEFT JOIN storage_postings p ON p.company_id = c.company_id AND p.posted_month = m.month_start
  LEFT JOIN storage_postings n ON n.company_id = c.company_id AND n.posted_month = m.month_start + INTERVAL 1 MONTH
  GROUP BY GROUPING SETS ((c.company_id, m.month_start), (c.company_id))
),
allocated_facts AS (
  SELECT f.*
  FROM lh_marts.amazon_profitability AS f
  CROSS JOIN latest_snapshot AS latest
  WHERE f.snapshot_at = latest.snapshot_at
    AND f.company_id IN ({{company_ids_sql}})
    AND f.amount_view = 'Allocated'
    AND f.is_profitability = 1
    AND f.transaction_date >= DATE '{{start_month}}-01'
    AND f.transaction_date < DATE '{{end_exclusive_month}}-01'
),
allocation_rollup AS (
  SELECT
    company_id,
    date_trunc('month', transaction_date) AS month_start,
    sum(coalesce(CAST(COLUMNS('^(net_revenue|net_sold_units|amazon_fees|amazon_referral_fees|fba_fulfilment_fees|amazon_other_fees|fba_storage_fee|three_pl_storage_fee|forwarding_services|operating_expenses_other|other_expenses|net_income)$') AS double), 0e0)) AS "total_\1",
    sum(coalesce(CAST(COLUMNS('^(net_revenue|net_sold_units|amazon_fees|amazon_referral_fees|fba_fulfilment_fees|amazon_other_fees|fba_storage_fee|three_pl_storage_fee|forwarding_services|operating_expenses_other|other_expenses|net_income)$') AS double), 0e0)) FILTER (WHERE coalesce(inventory_id, 0) = 0) AS "unallocated_\1",
    sum(IF(fee_type = 'advertising' AND allocation_method = 'unallocated', abs(CAST(main_amount AS double)), 0e0)) AS method_unallocated_ads_usd,
    sum(coalesce(CAST(amazon_ads AS double), 0e0)) AS total_ads_usd,
    sum(IF(coalesce(inventory_id, 0) = 0, coalesce(CAST(amazon_ads AS double), 0e0), 0e0)) AS unallocated_ads_usd
  FROM allocated_facts
  GROUP BY GROUPING SETS ((company_id, date_trunc('month', transaction_date)), (company_id))
),
monthly_allocations AS (
  SELECT * FROM allocation_rollup WHERE month_start IS NOT NULL
),
allocations AS (
  SELECT * FROM allocation_rollup WHERE month_start IS NULL
),
check_summary AS (
  SELECT
    count(*) AS check_count,
    coalesce(sum(checks.violations), 0) AS check_violations
  FROM lh_marts.amazon_profitability_checks AS checks
  CROSS JOIN latest_snapshot AS latest
  WHERE checks.snapshot_at = latest.snapshot_at
),
global_freshness AS (
  SELECT
    CAST(latest.snapshot_at AS varchar) AS snapshot_at,
    CAST(max(f.transaction_date) AS varchar) AS data_through
  FROM latest_snapshot AS latest
  LEFT JOIN facts AS f ON true
  GROUP BY latest.snapshot_at
),
coverage_months AS (
  SELECT
    companies.company_id,
    months.month_start,
    CASE
      WHEN coalesce(d.invoice_count, 0) > 0 THEN 'invoice_present'
      WHEN coalesce(d.bill_count, 0) > 0 THEN 'bills_only'
      ELSE 'none'
    END AS coverage_status,
    coalesce(d.invoice_count, 0) AS invoice_count,
    coalesce(d.bill_count, 0) AS bill_count,
    c.cogs_coverage_pct,
    coalesce(e.exceptions_count, 0) AS exceptions_count,
    a.* EXCLUDE (company_id, month_start)
  FROM requested_companies AS companies
  CROSS JOIN requested_months AS months
  LEFT JOIN monthly_documents AS d
    ON d.company_id = companies.company_id AND d.month_start = months.month_start
  LEFT JOIN monthly_cogs_coverage AS c
    ON c.company_id = companies.company_id AND c.month_start = months.month_start
  LEFT JOIN monthly_exceptions AS e
    ON e.company_id = companies.company_id AND e.month_start = months.month_start
  LEFT JOIN monthly_allocations AS a
    ON a.company_id = companies.company_id AND a.month_start = months.month_start
),
company_rows AS (
  SELECT
    'company' AS row_type,
    requested.company_id,
    CAST(NULL AS varchar) AS month,
    CAST(NULL AS varchar) AS coverage_status,
    coalesce(d.invoice_count, 0) AS invoice_count,
    coalesce(d.bill_count, 0) AS bill_count,
    strftime(d.first_invoice_month, '%Y-%m') AS first_invoice_month,
    strftime(d.last_invoice_month, '%Y-%m') AS last_invoice_month,
    cogs.cogs_coverage_pct,
    coalesce(e.exceptions_count, 0) AS exceptions_count,
    coalesce(ch.channels_json, '{}') AS channels_json,
    a.* EXCLUDE (company_id, month_start)
  FROM requested_companies AS requested
  LEFT JOIN company_documents AS d ON d.company_id = requested.company_id
  LEFT JOIN company_cogs_coverage AS cogs ON cogs.company_id = requested.company_id
  LEFT JOIN company_exceptions AS e ON e.company_id = requested.company_id
  LEFT JOIN channel_maps AS ch ON ch.company_id = requested.company_id
  LEFT JOIN allocations AS a ON a.company_id = requested.company_id
),
output_rows AS (
  SELECT
    'month' AS row_type,
    company_id,
    strftime(month_start, '%Y-%m') AS month,
    coverage_status,
    invoice_count,
    bill_count,
    CAST(NULL AS varchar) AS first_invoice_month,
    CAST(NULL AS varchar) AS last_invoice_month,
    cogs_coverage_pct,
    exceptions_count,
    CAST(NULL AS varchar) AS channels_json,
    * EXCLUDE (company_id, month_start, coverage_status, invoice_count, bill_count, cogs_coverage_pct, exceptions_count)
  FROM coverage_months
  UNION ALL BY NAME
  SELECT * FROM company_rows
)
SELECT
  rows.*,
  rows.total_ads_usd - rows.unallocated_ads_usd AS allocated_ads_usd,
  rows.unallocated_ads_usd / nullif(rows.total_ads_usd, 0e0) AS unallocated_ads_share,
  coalesce(rows.total_fba_storage_fee, 0e0) AS total_storage_usd,
  coalesce(rows.unallocated_fba_storage_fee, 0e0) AS unallocated_storage_usd,
  total_storage_usd - unallocated_storage_usd AS allocated_storage_usd,
  unallocated_storage_usd / nullif(total_storage_usd, 0e0) AS unallocated_storage_share,
  timing.posted_storage_usd,
  timing.shifted_to_previous_month_usd,
  timing.received_from_next_month_usd,
  CAST(coalesce(rows.total_fba_storage_fee, 0) AS DECIMAL(24,6)) AS service_month_storage_usd,
  service_month_storage_usd - timing.posted_storage_usd AS timing_difference_usd,
  timing_difference_usd + timing.shifted_to_previous_month_usd
    - timing.received_from_next_month_usd AS unexplained_difference_usd,
  freshness.snapshot_at,
  freshness.data_through,
  checks.check_count,
  checks.check_violations
FROM output_rows AS rows
JOIN storage_timing AS timing ON timing.company_id = rows.company_id
  AND timing.month IS NOT DISTINCT FROM rows.month
CROSS JOIN global_freshness AS freshness
CROSS JOIN check_summary AS checks
ORDER BY rows.company_id, row_type, rows.month
