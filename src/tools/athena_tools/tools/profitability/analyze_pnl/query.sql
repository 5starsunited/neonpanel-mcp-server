WITH latest_snapshot AS (
  SELECT max(snapshot_at) AS snapshot_at
  FROM lh_marts.amazon_profitability_checks
),
filtered AS (
  SELECT
    f.snapshot_at,
    {{period_expression}} AS period,
    {{group_expression}} AS group_value,
    {{currency_expression}} AS currency,
    f.currency_rate,
    f.net_revenue,
    f.sales_product,
    f.sales_shipping_gift_wrap,
    f.refunded_amount,
    f.promo_discounts,
    f.reimbursments,
    f.cogs,
    f.gross_margin_cm1,
    f.amazon_fees,
    f.amazon_referral_fees,
    f.fba_fulfilment_fees,
    f.amazon_other_fees,
    f.contribution_margin_2_cm2,
    f.amazon_ads,
    f.ads_expenses_paid_by_card,
    f.contribution_margin_3_cm3,
    f.fulfilment_cost,
    f.fba_storage_fee,
    f.three_pl_storage_fee,
    f.forwarding_services,
    f.other_expenses,
    f.operating_expenses_other,
    f.net_income,
    f.margin_before_ads,
    f.net_sold_units,
    f.sold_units,
    f.refunded_units,
    f.ppc_sales,
    f.organic_sales
  FROM lh_marts.amazon_profitability AS f
  CROSS JOIN latest_snapshot AS latest
  WHERE f.snapshot_at = latest.snapshot_at
    AND {{where_clause}}
),
aggregated AS (
  SELECT
    CAST(snapshot_at AS varchar) AS snapshot_at,
    period,
    group_value,
    currency,
    {{aggregate_expressions}}
  FROM filtered
  GROUP BY snapshot_at, period, group_value, currency
)
SELECT *
FROM aggregated
ORDER BY period, group_value, currency
LIMIT {{limit_plus_one}}
