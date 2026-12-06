# NeonPanel MCP Server — Tool Smoke-Test Protocol

- **Date:** 2026-12-05
- **Target:** deployed NeonPanel MCP connector (production)
- **Test company:** 106 — 5 Stars United LLC (5SU), USD, America/Los_Angeles
- **Scope:** all 141 tools in 18 groups. Read-only tools were executed. Tools that create, update, write, upload, save or start jobs were **not** called (SKIPPED) to protect production data.
- **Status legend:** PASS = sensible data · WARN = succeeded but empty / suspicious · FAIL = error · SKIPPED = write/job tool not executed

## Summary

| Group(s) | Tools | PASS | WARN | FAIL | SKIPPED |
|---|---|---|---|---|---|
| account, advertising, catalog, customer_orders, projects, search, shopify, import | 22 | 13 | 4 | 2 | 3 |
| brand_analytics | 23 | 7 | 8 | 1 | 7 |
| financials | 18 | 16 | 1 | 0 | 1 |
| cogs, inventory, inventory_valuation, forecasting | 24 | 17 | 3 | 0 | 4 |
| supply_chain, delivery_monitor | 23 | 14 | 3 | 0 | 6 |
| project_management | 31 | 14 | 3 | 0 | 14 |
| **Total** | **141** | **81** | **22** | **3** | **35** |

## Failures

1. **projects_list_recent_activity:** `TABLE_NOT_FOUND: Table 'awsdatacatalog.neonpanel_iceberg.activity_log' does not exist`. This is a server-side bug: the tool queries a table that does not exist.
2. **brand_analytics_get_competitive_landscape:** ClickHouse `MEMORY_LIMIT_EXCEEDED` (Code 241, 4 GiB) on `staging.ba_search_terms`. It fails even with one search term and `periods_back=1`.
3. **account_get_report_details:** HTTP 403 `no_permission` for report ids 182 and 100. This is probably a user permission issue rather than a code bug.

## Notable warnings / suspected bugs

- **brand_analytics_get_search_term_momentum:** hits the same ClickHouse memory limit when no term filter is given. It works when a term filter is set.
- **financials_get_revenue_and_cogs:** returns revenue 0 for Nov 2026 and narrows the period to 11-17..11-30, while the P&L shows about 1.6M revenue for the month.
- **supply_chain_list_fba_replenishment_candidates / list_po_placement_candidates:** the due date is today (2026-12-05), yet `*_due_in_days` is -71 / -170 days overdue. The date and the day counts are inconsistent.
- **project_management_list_vendors:** returns only 1 vendor, while bills and inventory orders reference many other vendor ids. This looks like a scope or filter bug.
- **project_management_list_shipments / list_bills:** output is too large (about 55k characters for 20 shipments) and there is no page-size parameter.
- **inventory_valuation_audit_inventory_balances:** with default params it picks today's date, which has no source data, so every row is `missing_actual_data`.
- **customer_orders_analyze_amazon_sales_performance / list_top_performance_on_amazon:** some marketplaces show currency UNKNOWN and 0 revenue, and `limit` applies per marketplace group.
- **brand_analytics:** click and purchase share values come back as percentages (5.04), not the fractions the schema describes. Catalog performance and cross-sell outputs contain unknown, null or duplicated rows.
- **supply_chain_analyze_fba_inventory_ledger:** about 28k units fall into the "Unknown" region because FC codes are missing from the dictionary (XDA4, XLB5, YYC8, …).
- **financials_analyze_amazon_statement:** the filter key is `settlement_ids`, while `list_amazon_statements` exposes `statement_ids`. Callers naturally pass the wrong key.
- **Rate limiting:** parallel bursts of more than 10 calls get "connector's server is rate-limiting requests". All succeeded on retry.

## Detailed results by group


### account_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| account_list_companies | PASS | perPage=10 | 10 companies; 106=5SU USD LA tz confirmed |
| account_list_permissions | PASS | none | ~150 permission strings |
| account_get_companies_with_permission | PASS | permission=view:pages.reports, companyUuids=[106 uuid] | returned 5SU |
| account_list_reports | PASS | none | 57 reports |
| account_get_report_details | FAIL | reportId=182, retry 100 | 403 no_permission "You are not authorized to view this report." (both ids; likely user permission, not a bug) |
| account_lookup_asin_catalog | PASS (after retry) | 1st: company_id=106,limit=5 -> error "At least one filter is required: asin, parent_asin, sku, brand, or product_family". Retry: asin=[B0B61478T9], marketplace=US | 1 row, hero ASIN, units_30d 7192, revenue_30d ~222k |

Summary: Works except report details returning 403 (permission). Catalog lookup requires a filter (documented guard).

### advertising_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| advertising_analyze_campaign_performance | PASS | company 106, 2026-11-01..11-30, limit 5 | 5 rows; row 1 is an unlabeled total-like row (all dims null, spend 78k, ROAS 2.91) ranked #1 - slightly odd |
| advertising_analyze_search_terms | PASS | company 106, same window, limit 5 | 5 rows; top term spend ~20k; campaign/match_type/avg_revenue_share null with default group_by |

Summary: Both return plausible data.

### catalog_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| catalog_get_product_thumbnails | PASS | company 106, asin B0B61478T9 US, size 48 | status ok, base64 JPEG returned |

Summary: Works.

### customer_orders_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| customer_orders_list_amazon_customer_orders | PASS | 106, Nov 2026, limit 5 | 5 orders |
| customer_orders_get_amazon_customer_order_details | PASS | order 113-3562845-1529840 | 1 item row. Note: proceeds_total 28.22 vs order_total 25.91 |
| customer_orders_analyze_amazon_sales_performance | WARN | 106, week granularity, Nov, limit 10 | Data fine (US ~346k week of 11-23) but several marketplaces with currency UNKNOWN / gross_revenue 0 |
| customer_orders_compare_amazon_sales_velocity | PASS | 106, group_by asin, week, limit 5 | 5 rows with 1d/7d/30d/365d comparisons |
| customer_orders_list_top_performance_on_amazon | WARN | 106, Nov, limit 5 | Returned 30 rows (5 per marketplace, limit applied per group); some UNKNOWN currency/0 revenue rows with title "-" |

Summary: All functional; minor data quirks (UNKNOWN currency marketplaces, per-group limit).

### projects_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| projects_list_recent_activity | FAIL | company_ids=[106], days_back=30 limit 5; retry days_back=7 event_types=[task_status_changed] | Both: "Athena query failed ... TABLE_NOT_FOUND: Table 'awsdatacatalog.neonpanel_iceberg.activity_log' does not exist" (server-side bug) |

Summary: Broken - missing Athena table.

### search_neonpanel_project_url
| Tool | Status | Params | Notes |
|---|---|---|---|
| search_neonpanel_project_url | PASS | company_id=[106], search=FBA | 100 rows (meta row_count 100, likely capped); FBA shipments and bills with URLs; Shipment-type rows have null url |

Summary: Works.

### shopify_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| shopify_list_inventory_balances | WARN | company_id 106, limit 5 | empty items (company may have no Shopify) |
| shopify_list_orders | WARN | company_id 106, Nov 2026, limit 5 | empty items |

Summary: No errors, no data (likely no Shopify integration for 5SU).

### import_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| import_get_instructions | PASS | type=bill | attribute schema returned |
| import_check_status | SKIPPED | - | needs a requestId from a prior create call (write tools not allowed) |
| import_create_documents | SKIPPED | - | write tool |
| import_create_documents_by_pdf | SKIPPED | - | write tool |

Summary: Read-only instruction tool works; the rest skipped.

### brand_analytics

| Tool | Status | Params | Notes |
|---|---|---|---|
| analyze_repeat_purchases | PASS | company 106, limit 5 | 5 rows (Nov 1-22 window); repeat pct <2% (ring adjusters/donut pillow) |
| analyze_search_catalog_performance | WARN | company 106, 4 wks, limit 5 | 5 rows but all non-US marketplaces (amazon.sa/nl), many null purchase rate; one duplicated row (B094NVQ2PF amazon.nl) |
| analyze_search_query_performance | PASS | company 106, 4 wks, limit 5 | 1st call rate-limited; retry OK, 5 rows (amazon.ca/com/co.uk), A_visibility |
| cluster_search_terms | SKIPPED (write tool) | - | opens an audit trail (persists) |
| create_user_intent_cluster | SKIPPED (write tool) | - | |
| get_competitive_landscape | FAIL | company 106, US; retried with search_terms=[knee pillow for side sleepers], periods_back=1 | ClickHouse HTTP 500 Code 241 MEMORY_LIMIT_EXCEEDED (4 GiB) reading staging.ba_search_terms; same error on both attempts |
| get_conversion_leak_analysis | PASS | company 106, US, asin B0B61478T9 | 1 row, funnel + scenario A_visibility |
| get_cross_sell_opportunities | WARN | company 106, limit 5 | 1st call rate-limited; retry OK; 5 rows all DE marketplace, brand/family "unknown", combination pct = 1 (suspicious) |
| get_keyword_funnel_metrics | PASS | company 106, US, limit 5 | 5 rows (gaming chair, rings, ring...); freshness 2026-11-22 |
| get_search_term_momentum | WARN | no-term call: FAIL; retry company 106, US, search_terms=[knee pillow for side sleepers], 2 wks | Unfiltered call: ClickHouse 500 MEMORY_LIMIT_EXCEEDED (Code 241). Retry returned 3 rows OK. Click shares appear as percent (5.82) not fractions |
| growth_machine_diagnosis | PASS | company 106, 2026-10-25..2026-11-22, limit 5, use_tracked_search_terms=false | 5 rows, prescriptions NEGATIVE_EXACT/INJECT_INTO_SEO; sqp_*share values in percent scale (e.g. 5.04) |
| list_analytics_watchlist | WARN | company 106 | empty (no watchlists); 1st call rate-limited |
| list_competitor_asins | WARN | company 106 | empty; 1st call rate-limited |
| list_ryg_thresholds | PASS | company 106, tool=growth_machine | 12 default rows |
| list_sqp_query_details_uploads | WARN | company 106 | empty |
| list_tracked_search_terms | WARN | company 106 | empty |
| list_user_intent_clusters | WARN | company 106 | empty (total_count 0); 1st call rate-limited |
| run_watchlist | PASS | company 106, US, dry_run=true, nonexistent name | read-only dry run; returned found=false (no watchlists exist) |
| upload_sqp_query_details | SKIPPED (write tool) | - | |
| write_analytics_watchlist | SKIPPED (write tool) | - | |
| write_competitor_asins | SKIPPED (write tool) | - | |
| write_ryg_thresholds | SKIPPED (write tool) | - | |
| write_tracked_search_terms | SKIPPED (write tool) | - | |

Summary: Core analysis tools work, but get_competitive_landscape and unfiltered get_search_term_momentum hit ClickHouse 4 GiB memory limit; config tables (watchlist, competitors, tracked terms, clusters, uploads) are empty for company 106. Intermittent "rate-limiting" errors occurred on parallel bursts (resolved on retry).

### financials

| Tool | Status | Params | Notes |
|---|---|---|---|
| financials_analyze_amazon_statement | PASS | company_id=106, filters.settlement_ids=[28349527572], limit 5 | First try with filters.statement_ids failed: "Unrecognized key(s) in object: 'statement_ids'" (correct key is settlement_ids). Retry returned 5 rows (ItemPrice 42,791.25 GBP etc.). |
| financials_analyze_financial_transactions | PASS | company_id=106, report_months=[2026-11], limit 10 | 10 rows; USD Product sales 1,407,997.97 (2636 lines); one blank-class row (-3147.30 USD, 1 line) is minor oddity. |
| financials_analyze_general_ledger | PASS | company_id=106, 2026-11-01..30, limit 5 | 5 accounts; top AR 851,607.98 net. |
| financials_analyze_profit_and_loss | PASS | company_id=106, 2026-11, total | revenue 1,626,659.50, CM1 1,312,462.95, EBITDA 71,343.71. |
| financials_analyze_service_coa_mapping | PASS | company_id=106, limit 5 | 5 rows, mix of mapped/unmapped. |
| financials_classify_amazon_statement_transactions | PASS | company_id=106, 2026-11, limit 5 (read-only analysis) | 5 rows; 51040 FBA fees -440,666.75. Note: totals look like all-time, not Nov only (91k lines). |
| financials_get_bookkeeping_sync_register | PASS | company_id=106, 2026-11, limit 3 | 3 rows, all Synced. |
| financials_get_journal_entry_details | PASS | company_id=106, doc_numbers=[5SU202611301964837] | 2 balanced lines (25.00). |
| financials_get_revenue_and_cogs | WARN | companyUuids=[ceb890f2...], 2026-11-01..30 | Succeeded but revenue_amount=0, cogs 1,340.75, period reported as 11-17..11-30; suspicious vs P&L revenue 1.6M. |
| financials_list_account_transactions | PASS | company_id=106, account_numbers=[51040], 2026-11, limit 3 | 3 rows with running balance. |
| financials_list_amazon_statements | PASS | company_id=106, limit 3 | 3 statements (US 64,913.08 USD; AU; UK). |
| financials_list_chart_of_accounts | PASS | company_id=106, active=1, limit 5 | 5 rows (many have blank account_number/type, e.g. Channel sales). |
| financials_list_financial_transaction_class_map | PASS | limit 5 | 5 rules + classification_rules text. |
| financials_list_financial_transaction_services | PASS | company_id=106, limit 5 | 5 services (OurPricePrincipal, Commission, ...). |
| financials_list_journal_entries | PASS | company_id=106, 2026-11, limit 3 | 3 JEs (largest 174,104.10 bill). |
| financials_list_transaction_reconciliations | PASS | company_id=106, limit 3 | 2 saved reconciliations (Mar, Jun 2026). |
| financials_list_unmapped_statement_transactions | PASS | company_id=106, limit 5 (default coa mode, default 3-month range) | 5 unmapped Non-Amazon liquidation services. |
| financials_save_financial_transaction_reconciliation_result | SKIPPED | - | Write tool. |

Summary: 16 PASS, 1 WARN, 0 FAIL (1 initial param error retried OK), 1 SKIPPED. Only concern is get_revenue_and_cogs returning zero revenue for Nov.


Note: first batch of 12 parallel calls was all rate-limited ("connector's server is rate-limiting requests"); re-run sequentially in small batches, all succeeded.

### cogs_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| cogs_analyze_fifo_cogs | PASS | company 106, 2026-11-01..11-30, group_by sku, limit 5 | 5 rows; top SKU 5SU-MFP-DPH-BLCK-LARGE COGS 590.04, 95 units, 100% quality |
| cogs_export_unit_costs | SKIPPED | company 106, Nov 2026, limit 5 | Description says "Export ... for uploading" though it returns a table. I called it once before reading carefully; the auto-mode classifier DENIED it (no data returned, nothing written). Not retried. |
| cogs_get_inventory_cogs | PASS | inventoryId 8886 then 8891, Nov 2026 | 8886 and 8939: empty (amount 0, details []) -> retry with 8891: COGS 162.70, qty 28, batch details present |
| cogs_get_inventory_landed_cost | PASS | inventoryId 8891, FBA US wh uuid, Nov 2026 | 2 pages; total 73,147.12 / 11,969 units, batches with purchase price + freight. (8886 for Jan-Nov returned empty) |
| cogs_list_fifo_transactions | PASS | company 106, Nov 2026, limit 5 | 5 rows (Disposal-11-2026-US invoice lines) |
| cogs_list_lost_batches | PASS | company 106, Nov 2026, limit 5 | 5 rows; largest lost 605.44 CAD (CAN-5SU-KP-WHT) |

Summary: 5 PASS, 1 SKIPPED (export denied by classifier). Item-level tools return empty for inventory items without activity, which is valid.

### inventory_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| inventory_list_items | PASS | company 106, perPage 10 | 10 rows of 75 pages |
| inventory_list_warehouses | PASS | company 106, perPage 10 | 10 rows, 6 pages (Lost & Found, Amazon FBA US/CA/...) |
| inventory_get_details | WARN | inventoryId 8886 | Succeeded, but restock_data all zeros and balances_list empty (item likely inactive) |
| inventory_get_listing_details_by_asin | PASS | asin B08DJ65V3J, sync=false | 15 listings returned; 14 without bullets (documented in notes) |
| inventory_get_warehouse_balances | PASS | FBA US wh uuid, perPage 10 | 9 pages; 9 items with balances. Note: response field named "warehouse" actually holds the inventory item (naming oddity) |

Summary: 4 PASS, 1 WARN (empty data for chosen item).

### inventory_valuation_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| inventory_valuation_analyze_inventory_value | PASS | company 106, group_by sku, limit 5 | Top SKU 5SU-MFP-DPH-BLCK-LARGE qty 53,591, value 179,958 |
| inventory_valuation_analyze_3pl_inventory | PASS | Nov 2026, group_by source | sources amazon (4.85M units, 3393 rows) and awd (360) |
| inventory_valuation_analyze_shipment_discrepancy | PASS | 2026-09-01..11-30, limit 5 | 5 shipment rows, all not_received (3000 top) |
| inventory_valuation_audit_inventory_balances | WARN | company 106, defaults, limit 5 | Succeeded, but all top rows are missing_actual_data (audit date 2026-12-05 has no actual/source rows; latest-date logic picked today); company_name null |

Summary: 3 PASS, 1 WARN. Audit result is likely noise from the default latest date having no source data; try snapshot_date 2026-11-30.

### forecasting_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| forecasting_list_sales_forecasts | PASS | company 106, limit 5 | 5 runs (actual + "Growth 10", calc_period 2026-12 latest); scenario uuid be32ef0d-... |
| forecasting_get_company_settings | PASS | company 106 | status trial, lead_time 70, safety 60, ABC class params |
| forecasting_get_sales_forecast_details | PASS | scenario Growth 10, calc_period 2026-12, horizon 3, limit 3 | 3 SKU rows with series |
| forecasting_compare_sales_forecast_scenarios | PASS | company-wide group_by company, 2026-09..2027-03, latest_n 1 | 30 rows, actual vs forecast by currency; includes older manual:growth-10-20 scenario |
| forecasting_generate_sales_forecast | PASS | 6 synthetic months, horizon 3 | Stateless compute (description: returns predictions on user-provided data; no persistence). 3 periods returned |
| forecasting_check_sales_forecast_job_status | WARN | job_run_id "jr_smoketest_nonexistent" | No real job id available (did not start any job). Error "Job run not found for the given job name and runId." - expected for bogus id, shows the tool is reachable |
| forecasting_write_sales_forecast | SKIPPED | - | Writes data |
| forecasting_update_company_settings | SKIPPED | - | Modifies settings |
| forecasting_run_sales_forecast_job | SKIPPED | - | Starts a Glue job |

Summary: 5 PASS, 1 WARN, 3 SKIPPED (write tools), 0 FAIL.


### supply_chain_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| supply_chain_analyze_fba_inventory_ledger | PASS | company_id=106, 2026-11-28..2026-12-04, limit 5 | 5 region rows (Central/West/East/Unknown/Non-US). "Unknown" region large (28k units, 158 FCs) - FC dictionary gaps (XDA4, XLB5, YYC8...). |
| supply_chain_analyze_sales_velocity | PASS | company_id=106, sku=[5SU-MFKP-WH] | 2 rows (US inv 8909: 30d 138.5/d, weighted 156.75; EU inv 43935: all zeros, info diagnostic). |
| supply_chain_inspect_inventory_sku_snapshot | PASS | company_id=106, sku=5SU-MFKP-WH, marketplace=US, limit=1 (also sample mode: no sku, limit 3) | Full snapshot row, partition 2026-12-05, scenario "Growth 10". Sample mode returned 3 US rows. |
| supply_chain_list_bom_planning_items | PASS | company_id=106, limit=5 | 5 rows; 1 ASSEMBLE (UK donut pillow), rest PURCHASE. |
| supply_chain_list_component_buy_plan | PASS | company_id=106, limit=5 | 1 row (component 15089 donut pillow, net requirement 0). |
| supply_chain_list_fba_replenishment_candidates | WARN | company_id=106, limit=5 | 5 critical CA items. Inconsistency: shipment_due_date=2026-12-05 but shipment_due_in_days=-71 / days_overdue=71 (date vs days mismatch). |
| supply_chain_list_po_placement_candidates | WARN | company_id=106, limit=5 | 5 critical CA items. Same inconsistency: po_due_date=2026-12-05 but po_due_in_days=-170 / overdue 170. |
| supply_chain_list_product_logistics_parameters | PASS | company_id=106, sku=5SU-MFKP-WH, limit=3 | 2 rows (US, EU); vendor Ningbo Kaiweida, MOQ 500, box qty 32. |
| supply_chain_list_stock_replenishment_risk_items | PASS | company_id=106, limit=5 | 5 items all high/high risk; includes inbound shipment JSON. |
| supply_chain_shipment_arrival_oracle | WARN | company_id=106, limit=5 | 5 shipments, all delayed/overdue. First row (ref 5SU202507221400739, REGULAR) has origin==destination, shipped 2025-02-14, 659 days in transit - stale/odd record. Others FBA inbound with lane-history ETAs. |
| supply_chain_write_company_planning_defaults | SKIPPED | - | write tool |
| supply_chain_write_inventory_planning_parameters | SKIPPED | - | write tool |

Summary: 10 read tools return sensible data (7 PASS, 3 WARN); no errors. WARNs are data-quality oddities (due_in_days vs due_date mismatch; stale 2025 shipment in oracle). 2 write tools skipped.

### delivery_monitor_*
| Tool | Status | Params | Notes |
|---|---|---|---|
| delivery_monitor_get_asin_history | PASS | company_ids=[106], asin=[B07HD3CRG2], 2026-11-28..2026-12-05 | 17 daily rows across US EAST/CENTRAL/WEST and UK London/Manchester. Note: no history rows before 12-02 despite 7-day window (tracking added 12-02). |
| delivery_monitor_get_daily_digest | PASS | company_ids=[106] | 74 region rows (8 red/25 yellow/41 green); 0 new_red, 8 persistent_red, 4 recovered; data_complete true. |
| delivery_monitor_get_run_status | PASS | company_ids=[106] | 25 runs, 31 active tracked ASINs, MTD spend $0.50; a few "partial" runs 12-04/12-02 with unknown tasks. |
| delivery_monitor_list_regions | PASS | company_ids=[106] | 31 regions (7 in_use). |
| delivery_monitor_list_ryg_thresholds | PASS | company_ids=[106] | Default tier signals and cutoffs 1/2/5. |
| delivery_monitor_list_signals | PASS | company_ids=[106], limit=5 | total_matching 31 ASINs (4 red/14 yellow/13 green), 5 returned. |
| delivery_monitor_list_tracked_asins | PASS | company_ids=[106], limit=5 | 5 rows, count 5 (limit hit). |
| delivery_monitor_run_check | SKIPPED | - | live check/job tool |
| delivery_monitor_write_regions | SKIPPED | - | write tool |
| delivery_monitor_write_ryg_thresholds | SKIPPED | - | write tool |
| delivery_monitor_write_tracked_asins | SKIPPED | - | write tool |

Summary: all 7 read tools PASS with consistent, fresh data (captures 2026-12-05). 4 write/job tools skipped.

### project_management

| Tool | Status | Params | Notes |
|---|---|---|---|
| list_adjustments | WARN | company_id=106, 2026-11-01..2026-12-05 | Empty. Retry with 2026-01-01..12-05 also empty; with no dates returned 1 row (2025-08). Valid, but the test window was empty. |
| get_adjustment | PASS | adjustment_id=28 | Returned 1 line item |
| list_assembly_orders | WARN | company_id=106, 2026-11-01..2026-12-05 | Empty. Retry with 2025-01-01..2026-12-05 returned 1 row. |
| get_assembly_order | PASS | assembly_order_id=220 | 1 item |
| list_bills | PASS | company_id=106, 2026-11-01..2026-12-05 | 20 rows on page 1 of 3. Response is large (about 20 rows with long details). |
| get_bill | PASS | bill_id=9839 | Details and payment_requests returned |
| list_inventory_orders | PASS | company_id=106, per_page=3 | 3 rows, last_page=153 |
| get_inventory_order | PASS | inventory_order_id=835 | 4 line items |
| list_invoices | PASS | company_id=106, 2026-11-01..2026-12-05 | 7 rows (no pagination) |
| get_invoice | PASS | invoice_id=57903 | Matches list row |
| list_shipments | PASS | company_id=106, 2026-11-01..2026-12-05 | 20 rows on page 1 of 3. Output about 55k chars, which exceeded the tool-output limit (saved to file). There is no per_page param to shrink it. |
| get_shipment | PASS | shipment_id=66216 | 2 items, warehouses present |
| list_payment_requests | PASS | company_id=106, due 2026-11-01..2026-12-31 | 20 rows on page 1 of 3 |
| list_payment_terms | PASS | company_id=106 | 12 system terms |
| list_sales_channels | PASS | none | 29 channels |
| list_services | PASS | company_id=106, per_page=3 | 3 rows, last_page=48 |
| list_vendors | WARN | company_id=106, per_page=3 and per_page=50 | Only 1 vendor (a "WITHDRAWAL" QBO vendor), last_page=1. Bills and inventory orders reference many other vendor IDs (for example 3401, 937, 3355) that are not listed. Likely a vendor-list scope or filter issue. |
| create_adjustment | SKIPPED | n/a | write tool |
| create_assembly_order | SKIPPED | n/a | write tool |
| create_bill | SKIPPED | n/a | write tool |
| create_inventory_order | SKIPPED | n/a | write tool |
| create_invoice | SKIPPED | n/a | write tool |
| create_shipment | SKIPPED | n/a | write tool |
| update_adjustment | SKIPPED | n/a | write tool |
| update_assembly_order | SKIPPED | n/a | write tool |
| update_bill | SKIPPED | n/a | write tool |
| update_inventory_order | SKIPPED | n/a | write tool |
| update_invoice | SKIPPED | n/a | write tool |
| update_payment_request | SKIPPED | n/a | write tool |
| update_shipment | SKIPPED | n/a | write tool |
| record_payment | SKIPPED | n/a | write tool |

Summary: all 17 read tools work (11 list and 6 get). No errors. Three WARNs: list_adjustments and list_assembly_orders were empty in the Nov 2026 window (data exists in other ranges), and list_vendors returns only 1 vendor despite many vendor IDs on bills and orders. The list_shipments and list_bills payloads are very large.

## Retest after fixes (2026-12-05, local code against prod ClickHouse as `bi_service`)

Not yet deployed. The tools were run locally via the real tool code; only the NeonPanel permission API was mocked (company 106).

| Tool | Call | Before | After |
|---|---|---|---|
| brand_analytics_get_competitive_landscape | search_terms=["knee pillow for side sleepers"] | FAIL (MEMORY_LIMIT_EXCEEDED) | PASS, 1 row, 1.0s |
| brand_analytics_get_competitive_landscape | no filters, limit 5 | FAIL (MEMORY_LIMIT_EXCEEDED) | PASS, 5 rows, 29s |
| brand_analytics_get_competitive_landscape | group_by=["marketplace"] | FAIL (MEMORY_LIMIT_EXCEEDED) | PASS, aggregations returned, 16s |
| brand_analytics_get_search_term_momentum | no filters, limit 5 | WARN (MEMORY_LIMIT_EXCEEDED) | PASS, 5 rows, 2.3s |
| brand_analytics_get_search_term_momentum | search_terms=["knee pillow"] | PASS | PASS, 5 rows, 1.3s |

**Root cause:** `etl.ba_search_terms_current` dedups with a window partitioned by (report_scope_key, row_key) and no company_id, so the company filter can't be applied below it. Every call windowed every company's latest week. Even one large seller's week (4.2M rows, 1.29M terms for company 106) exceeds 4 GiB in a window sort.

**Fix:**
- **competitive_landscape:** reads `staging.ba_search_terms` company- and term-scoped, and dedups with a streaming `argMax` GROUP BY on the sort-key prefix (`optimize_aggregation_in_order`).
- **momentum:** its top-3 lookup is limited to the company's SQP terms when no term filter is given.

**projects_list_recent_activity: tool removed.** `activity_log` is not replicated anywhere in the data lake:
- It is not in Iceberg.
- It is not in the ClickHouse `raw` / `app` CDC tables.
- The only catalog entry is a Glue JDBC entry over live MySQL.

Rather than adding the table to the CDC pipe, the tool was deleted from the server (folder and registration removed).

## Production verification after deploy (PR #43, deploy run 47577107351, 2026-12-05)

Called through the live NeonPanel MCP connector, company 106.

| Tool | Call | Result |
|---|---|---|
| brand_analytics_get_competitive_landscape | search_terms=["knee pillow for side sleepers"] | PASS: 1 row (period 2026-11-16, top 3 returned) |
| brand_analytics_get_competitive_landscape | search_terms=[…], marketplaces=["US"] | PASS (empty is correct; see note) |
| brand_analytics_get_competitive_landscape | no filters, limit 3 | PASS: 3 rows |
| brand_analytics_get_competitive_landscape | group_by=["marketplace"] | PASS: 5 marketplace aggregations |
| brand_analytics_get_search_term_momentum | no filters, limit 5 | PASS: 5 rows |
| projects_list_recent_activity | any | Removed: server returns "Tool not found" |

**Correction: this was a tool bug, not a data gap.** Amazon Top Search Terms data is identical for every seller in a marketplace. The pipeline stores each marketplace once, under whichever company loaded it:
- US is stored under company 61.
- UK, CA and others are stored under company 81.
- DE, IT, ES, AU and SE are stored under company 106.

The tools filtered by the caller's company_id, so company 106 "had no US".

**Fixed in the follow-up PR.** competitive_landscape and momentum now source search terms per marketplace:
- **Scope:** the `marketplaces` filter, or by default the caller's SQP marketplaces.
- **Loader:** the newest-export company per marketplace.

Verified on prod ClickHouse:
- "knee pillow" in US now returns 1 row.
- US with no filters returns 3 rows in 8s.
- momentum's US top-3 competitors are populated.
- Unfiltered grouped rollups are capped to the top 100,000 terms per marketplace and disclosed in `meta.term_universe`. They take 18s instead of 148s.
