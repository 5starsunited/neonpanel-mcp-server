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
allocations AS (
  SELECT
    company_id,
    sum(IF(fee_type = 'advertising', abs(CAST(main_amount AS double)), 0e0)) AS allocated_ads_usd,
    sum(IF(fee_type = 'advertising' AND allocation_method = 'unallocated', abs(CAST(main_amount AS double)), 0e0)) AS unallocated_ads_usd,
    sum(IF(fee_type IN ('storage', 'long_term_storage'), abs(CAST(main_amount AS double)), 0e0)) AS allocated_storage_usd,
    sum(IF(fee_type IN ('storage', 'long_term_storage') AND allocation_method = 'unallocated', abs(CAST(main_amount AS double)), 0e0)) AS unallocated_storage_usd
  FROM allocated_facts
  GROUP BY company_id
),
monthly_allocations AS (
  SELECT
    company_id,
    date_trunc('month', transaction_date) AS month_start,
    sum(IF(fee_type = 'advertising', abs(CAST(main_amount AS double)), 0e0)) AS allocated_ads_usd,
    sum(IF(fee_type = 'advertising' AND allocation_method = 'unallocated', abs(CAST(main_amount AS double)), 0e0)) AS unallocated_ads_usd,
    sum(IF(fee_type IN ('storage', 'long_term_storage'), abs(CAST(main_amount AS double)), 0e0)) AS allocated_storage_usd,
    sum(IF(fee_type IN ('storage', 'long_term_storage') AND allocation_method = 'unallocated', abs(CAST(main_amount AS double)), 0e0)) AS unallocated_storage_usd
  FROM allocated_facts
  GROUP BY company_id, date_trunc('month', transaction_date)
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
    coalesce(a.allocated_ads_usd, 0e0) AS allocated_ads_usd,
    coalesce(a.unallocated_ads_usd, 0e0) AS unallocated_ads_usd,
    a.unallocated_ads_usd / nullif(a.allocated_ads_usd, 0e0) AS unallocated_ads_share,
    coalesce(a.allocated_storage_usd, 0e0) AS allocated_storage_usd,
    coalesce(a.unallocated_storage_usd, 0e0) AS unallocated_storage_usd,
    a.unallocated_storage_usd / nullif(a.allocated_storage_usd, 0e0) AS unallocated_storage_share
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
    coalesce(a.allocated_ads_usd, 0e0) AS allocated_ads_usd,
    coalesce(a.unallocated_ads_usd, 0e0) AS unallocated_ads_usd,
    a.unallocated_ads_usd / nullif(a.allocated_ads_usd, 0e0) AS unallocated_ads_share,
    coalesce(a.allocated_storage_usd, 0e0) AS allocated_storage_usd,
    coalesce(a.unallocated_storage_usd, 0e0) AS unallocated_storage_usd,
    a.unallocated_storage_usd / nullif(a.allocated_storage_usd, 0e0) AS unallocated_storage_share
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
    allocated_ads_usd,
    unallocated_ads_usd,
    unallocated_ads_share,
    allocated_storage_usd,
    unallocated_storage_usd,
    unallocated_storage_share
  FROM coverage_months
  UNION ALL
  SELECT
    row_type, company_id, month, coverage_status, invoice_count, bill_count,
    first_invoice_month, last_invoice_month, cogs_coverage_pct, exceptions_count,
    channels_json, allocated_ads_usd, unallocated_ads_usd, unallocated_ads_share,
    allocated_storage_usd, unallocated_storage_usd, unallocated_storage_share
  FROM company_rows
)
SELECT
  rows.*,
  freshness.snapshot_at,
  freshness.data_through,
  checks.check_count,
  checks.check_violations
FROM output_rows AS rows
CROSS JOIN global_freshness AS freshness
CROSS JOIN check_summary AS checks
ORDER BY company_id, row_type, month
