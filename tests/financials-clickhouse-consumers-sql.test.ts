import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { renderSqlTemplate } from '../src/tools/athena_tools/runtime/render-sql';

const financialsRoot = path.join(
  process.cwd(),
  'src/tools/athena_tools/tools/financials',
);

const cases = [
  {
    tool: 'list_financial_transaction_class_map',
    vars: {
      search: 'CAST(NULL AS Nullable(String))',
      summary_classes_array: 'CAST([] AS Array(String))',
      limit_top_n: 500,
    },
  },
  {
    tool: 'list_financial_transaction_services',
    vars: {
      company_id: 106,
      report_months_array: "['2026-08']",
      search: 'CAST(NULL AS Nullable(String))',
      only_unclassified: 'FALSE',
      limit_top_n: 200,
    },
  },
] as const;

test('financial transaction consumers render with ClickHouse sources only', () => {
  for (const { tool, vars } of cases) {
    const sql = fs.readFileSync(path.join(financialsRoot, tool, 'query.sql'), 'utf8');
    const rendered = renderSqlTemplate(sql, vars);

    assert.doesNotMatch(rendered, /\{\{.*?\}\}/, `${tool} has an unresolved token`);
    assert.doesNotMatch(rendered, /neonpanel_iceberg|financial_transaction_lines_v1\"/i);
    assert.match(rendered, /staging\.financial_transaction_class_map/);
    if (tool === 'list_financial_transaction_services') {
      assert.match(rendered, /app\.invoices_v2_item_breakdowns/);
      assert.doesNotMatch(rendered, /financial_transaction_lines_v1/);
    }
  }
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
