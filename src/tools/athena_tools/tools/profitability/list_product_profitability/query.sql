WITH filtered AS (
  SELECT
    f.snapshot_at,
    f.company_id,
    f.inventory_id,
    CASE WHEN lower(trim(f.sku)) NOT IN ('', 'undefined') THEN trim(f.sku) END AS sku,
    CASE WHEN lower(trim(f.child_asin)) NOT IN ('', 'undefined') THEN trim(f.child_asin) END AS child_asin,
    CASE WHEN lower(trim(f.parent_asin)) NOT IN ('', 'undefined') THEN trim(f.parent_asin) END AS parent_asin,
    f.title,
    f.brand,
    f.product_family,
    f.marketplace,
    f.currency,
    f.currency_rate,
    f.net_revenue,
    f.cogs,
    f.amazon_referral_fees,
    f.fba_fulfilment_fees,
    f.amazon_other_fees,
    f.amazon_ads,
    f.fba_storage_fee,
    f.three_pl_storage_fee,
    f.forwarding_services,
    f.operating_expenses_other,
    f.other_expenses,
    f.net_income,
    f.margin_before_ads,
    f.net_sold_units,
    f.transaction_date
  FROM {{profitability_source}} AS f
  WHERE f.snapshot_at = TIMESTAMP '{{snapshot_at}}'
    AND {{where_clause}}
),
grouped AS (
  SELECT
    {{group_value_expression}} AS group_value,
    {{group_basis_expression}} AS grouping_basis,
    {{currency_expression}} AS currency{{key_select_clause}},
    {{aggregate_expressions}},
    sum(coalesce(CAST(f.net_revenue AS double), 0e0)) AS _net_revenue_usd,
    sum(coalesce(CAST(f.cogs AS double), 0e0)) AS _cogs_usd
  FROM filtered AS f
  GROUP BY group_value, grouping_basis, {{currency_expression}}
  HAVING {{having_clause}}
),
ranked AS (
  SELECT
    row_number() OVER (
      PARTITION BY currency
      ORDER BY {{sort_expression}} {{sort_direction}} NULLS LAST, group_value ASC, grouping_basis ASC
    ) AS rank,
    grouped.*
  FROM grouped
)
SELECT *
FROM ranked
ORDER BY currency, rank
LIMIT {{limit_plus_one}}
