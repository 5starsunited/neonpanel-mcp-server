import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { renderSqlTemplate } from '../src/tools/athena_tools/runtime/render-sql';
import {
  buildTemplateData,
  PERIOD_EXPR,
  registerFinancialsAnalyzeFinancialTransactionsTool,
  type TemplateInput,
} from '../src/tools/athena_tools/tools/financials/analyze_financial_transactions/register';
import { ToolRegistry } from '../src/tools/types';

const toolRoot = path.join(
  process.cwd(),
  'src/tools/athena_tools/tools/financials/analyze_financial_transactions',
);

const sql = fs.readFileSync(path.join(toolRoot, 'query.sql'), 'utf8');
const register = fs.readFileSync(path.join(toolRoot, 'register.ts'), 'utf8');
const toolSpec = JSON.parse(fs.readFileSync(path.join(toolRoot, 'tool.json'), 'utf8')) as {
  name: string;
  description: string;
  inputSchema: {
    properties: {
      query: {
        properties: {
          filters: {
            properties: { report_months: { minItems?: number } };
            anyOf?: Array<{ required?: string[] }>;
          };
        };
      };
    };
  };
};
const registry = fs.readFileSync(
  path.join(process.cwd(), 'src/tools/athena_tools/index.ts'),
  'utf8',
);

// The Athena date-bucket expressions the register maps each periodicity to.
// 'none' collapses to a single NULL bucket.
const PERIOD_EXPRS = [
  'CAST(NULL AS date)',
  'posted_date_day',
  "date_trunc('week', posted_date_day)",
  "date_trunc('month', posted_date_day)",
  "date_trunc('quarter', posted_date_day)",
  "date_trunc('year', posted_date_day)",
];

const PERIODICITIES = ['none', 'day', 'week', 'month', 'quarter', 'year'] as const;

function baseInput(periodicity: (typeof PERIODICITIES)[number]): TemplateInput {
  return {
    companyId: 103,
    reportMonths: [],
    marketplaces: ['Amazon.com'],
    startDate: '2026-06-01',
    endDate: '2026-06-30',
    summaryClasses: [],
    summarySubclasses: [],
    periodicity,
    limitTopN: 200,
    sortField: 'class_order',
    sortDirection: 'asc',
  };
}

test('query.sql threads posted_date_day forward and buckets it into period', () => {
  // posted_date_day must survive the CTE chain so the period bucket can reference it.
  assert.match(sql, /priced_lines[\s\S]*?l\.posted_date_day/);
  assert.match(sql, /resolved[\s\S]*?l\.posted_date_day\s+AS\s+posted_date_day/);
  // period is computed via the template expr, grouped, and selected out.
  assert.match(sql, /\{\{period_expr\}\}\s+AS\s+period/);
  assert.match(sql, /GROUP BY summary_class, summary_subclass, currency, period/);
  assert.match(sql, /SELECT\s+CAST\(f\.period AS varchar\) AS period,/);
  assert.match(sql, /ORDER BY f\.period ASC/);
});

test('register.ts exposes periodicity and the full Athena bucket set', () => {
  assert.match(register, /const PERIODICITIES = \['none', 'day', 'week', 'month', 'quarter', 'year'\]/);
  assert.match(register, /period_expr: PERIOD_EXPR\[input\.periodicity\]/);
  assert.deepEqual(PERIODICITIES.map((p) => PERIOD_EXPR[p]), PERIOD_EXPRS);
});

test('canonical tool uses the report-aligned lakehouse source and marketplace scope', () => {
  assert.equal(toolSpec.name, 'financials_analyze_financial_transactions');
  assert.doesNotMatch(`${register}\n${registry}\n${toolSpec.description}`, /financials_analyze_financial_transactions_ch/);
  assert.match(sql, /FROM lh_aurora\.invoices_v2 h/);
  assert.doesNotMatch(sql.replace(/--.*$/gm, ''), /\bapp\.|staging\.|\{\{database\}\}|toInt64|toFloat64|ASOF/);
  assert.match(sql, /FROM lh_marts\.amazon_profitability_class_map/);
  assert.match(sql, /FROM lh_marts\.amazon_profitability_service_class_map/);
  assert.doesNotMatch(sql, /financial_transaction_lines_v1/);
  assert.doesNotMatch(register, /MCF_MARKETPLACES|A2ZV50J4W1RKNI/);
  assert.match(toolSpec.description, /do not include Non-Amazon\/MCF/);
  const data = buildTemplateData(baseInput('none'));
  assert.equal(data.start_date_filter, "r.posted_date_day >= DATE '2026-06-01'");
  assert.equal(data.end_date_filter, "r.posted_date_day <= DATE '2026-06-30'");
  assert.equal(
    data.marketplaces_filter,
    "(lower(r.marketplace_name) IN ('amazon.com') OR r.marketplace_id IN ('Amazon.com'))",
  );
  assert.equal(data.company_id, 103);
  assert.match(sql, /h\.company_id = \{\{company_id\}\}/);
});

test('filters render as Athena literals and quotes are escaped', () => {
  const data = buildTemplateData({
    ...baseInput('none'),
    reportMonths: ['2026-05', '2026-06'],
    summaryClasses: ['Expenses'],
    summarySubclasses: ["seller's fee", 'ads'],
    consolidationCurrency: 'EUR',
  });
  assert.equal(data.report_months_filter, "r.posted_month IN ('2026-05', '2026-06')");
  assert.equal(data.summary_classes_filter, "lower(s.summary_class) IN ('expenses')");
  assert.equal(
    data.summary_subclasses_filter,
    "(lower(s.summary_subclass) LIKE '%' || 'seller''s fee' || '%' OR lower(s.summary_subclass) LIKE '%' || 'ads' || '%')",
  );
  assert.equal(data.consolidation_currency, "CAST('EUR' AS varchar)");
  const none = buildTemplateData({ ...baseInput('none'), marketplaces: [], startDate: undefined, endDate: undefined });
  assert.equal(none.marketplaces_filter, 'TRUE');
  assert.equal(none.start_date_filter, 'TRUE');
  assert.equal(none.consolidation_currency, 'CAST(NULL AS varchar)');
});

test('currency consolidation uses the latest available rate on or before the posted day', () => {
  // fx is expanded to one row per calendar day carrying the latest rate on or before it
  // (the ClickHouse ASOF JOIN), so the join is an equality on the posted day.
  assert.match(sql, /FROM lh_aurora\.currency_rates/);
  assert.match(sql, /lead\(rate_date\) OVER \(PARTITION BY currency_key ORDER BY rate_date\) AS next_date/);
  assert.match(sql, /sequence\(r\.rate_date,\s+coalesce\(date_add\('day', -1, r\.next_date\)/);
  assert.match(sql, /LEFT JOIN fx fr\s+ON fr\.currency_key = lower\(l\.currency\)\s+AND fr\.rate_date = l\.posted_date_day/);
  assert.match(sql, /LEFT JOIN fx fc\s+ON fc\.currency_key = lower\(\{\{consolidation_currency\}\}\)\s+AND fc\.rate_date = l\.posted_date_day/);
});

test('canonical tool rejects unbounded financial queries', () => {
  assert.match(register, /A bounded time scope is required/);
  assert.match(register, /start_date and end_date must be provided together/);

  const filters = toolSpec.inputSchema.properties.query.properties.filters;
  assert.equal(filters.properties.report_months.minItems, 1);
  assert.deepEqual(filters.anyOf, [
    { required: ['report_months'] },
    { required: ['start_date', 'end_date'] },
  ]);
});

test('tools/list advertises the detailed flat consolidation filter', () => {
  const registry = new ToolRegistry();
  registerFinancialsAnalyzeFinancialTransactionsTool(registry);

  const listed = registry.list().find((tool) => tool.name === toolSpec.name);
  assert.ok(listed);

  const properties = listed.inputSchema.properties as Record<string, Record<string, unknown>>;
  const filters = properties.filters;
  const filterProperties = filters.properties as Record<string, Record<string, unknown>>;

  assert.equal(properties.query, undefined);
  assert.equal(filterProperties.consolidation_currency.type, 'string');
  assert.equal(filterProperties.consolidation_currency.pattern, '^[A-Za-z]{3}$');
  assert.deepEqual(listed.inputSchema.required, ['filters']);
});

test('query.sql renders with no missing template variables for every periodicity', () => {
  for (const periodicity of PERIODICITIES) {
    const expr = PERIOD_EXPR[periodicity];
    const rendered = renderSqlTemplate(sql, buildTemplateData(baseInput(periodicity)));
    assert.doesNotMatch(rendered, /\{\{.*?\}\}/, `unresolved token for ${expr}`);
    // The template pads whitespace between the expr and `AS period`.
    const injected = new RegExp(`${expr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+AS period`);
    assert.match(rendered, injected, `period expr not injected for ${expr}`);
  }
});
