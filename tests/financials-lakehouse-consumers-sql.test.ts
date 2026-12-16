import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { renderSqlTemplate } from '../src/tools/athena_tools/runtime/render-sql';
import { buildTemplateData as buildClassMapData } from '../src/tools/athena_tools/tools/financials/list_financial_transaction_class_map/register';
import { buildTemplateData as buildServicesData } from '../src/tools/athena_tools/tools/financials/list_financial_transaction_services/register';

const financialsRoot = path.join(
  process.cwd(),
  'src/tools/athena_tools/tools/financials',
);

test('financial transaction consumers render with lakehouse sources only', () => {
  const cases = [
    {
      tool: 'list_financial_transaction_class_map',
      vars: buildClassMapData({ search: "o'x", summaryClasses: ['Income'], limitTopN: 500 }),
    },
    {
      tool: 'list_financial_transaction_services',
      vars: buildServicesData({ companyId: 106, reportMonths: ['2026-08'], search: 'fee', onlyUnclassified: true, limitTopN: 200 }),
    },
  ];
  for (const { tool, vars } of cases) {
    const sql = fs.readFileSync(path.join(financialsRoot, tool, 'query.sql'), 'utf8');
    const rendered = renderSqlTemplate(sql, vars);

    assert.doesNotMatch(rendered, /\{\{.*?\}\}/, `${tool} has an unresolved token`);
    assert.doesNotMatch(rendered.replace(/--.*$/gm, ''), /neonpanel_iceberg|financial_transaction_lines_v1|staging\.|\bapp\.|Nullable|toInt64/i);
    assert.match(rendered, /lh_marts\.amazon_profitability_class_map/);
    if (tool === 'list_financial_transaction_services') {
      assert.match(rendered, /lh_aurora\.invoices_v2_item_breakdowns/);
      assert.match(rendered, /h\.company_id = 106/);
      assert.match(rendered, /date_format\(b\."date", '%Y-%m'\) IN \('2026-08'\)/);
      assert.match(rendered, /lower\(a\.service_key\) LIKE '%' \|\| lower\('fee'\) \|\| '%'/);
      assert.match(rendered, /\(TRUE = FALSE/);
    } else {
      assert.match(rendered, /lower\(m\.match_key\) LIKE '%' \|\| lower\('o''x'\) \|\| '%'/);
      assert.match(rendered, /lower\(m\.summary_class\) IN \('income'\)/);
    }
  }
  const unfiltered = buildServicesData({ companyId: 1, reportMonths: [], limitTopN: 10 });
  assert.equal(unfiltered.report_months_filter, 'TRUE');
  assert.equal(unfiltered.search_filter, 'TRUE');
  assert.equal(buildClassMapData({ summaryClasses: [], limitTopN: 10 }).search_filter, 'TRUE');
});

test('Invoice V2 financial queries match the Amazon Profitability adapter rules', () => {
  for (const tool of ['analyze_financial_transactions', 'list_financial_transaction_services']) {
    const sql = fs.readFileSync(path.join(financialsRoot, tool, 'query.sql'), 'utf8');
    // Deleted invoices are excluded, as in etl.amazon_profitability_invoice_source.
    assert.match(sql, /h\.source = 'amazon'\s+AND h\.deleted_at IS NULL/, `${tool} keeps deleted invoices`);
  }
  const analyze = fs.readFileSync(
    path.join(financialsRoot, 'analyze_financial_transactions', 'query.sql'), 'utf8');
  // Tax on an Amazon Ads invoice is an advertising cost (clickhouse_etl migration 0098).
  assert.match(analyze, /breakdown_type = 'Tax' AND description = 'ProductAdsPayment'\s+THEN 'Tax:ProductAdsPayment'/);
  // Native currency is the invoice header currency, as in the profitability adapter.
  assert.match(analyze, /upper\(h\.currency\)\s+AS currency/);
  assert.doesNotMatch(analyze, /financial_transaction_lines_v1/);
});
