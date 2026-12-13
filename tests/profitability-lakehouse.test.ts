import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DuckDBInstance } from '@duckdb/node-api';
import { ToolRegistry } from '../src/tools/types';
import { allocationBreakdown, registerProfitabilityGetDataCoverageTool } from '../src/tools/athena_tools/tools/profitability/get_data_coverage/register';
import {
  assertExpectedSnapshotAt,
  buildPreparedCompanyPrefix,
  parsePreparedSnapshotManifest,
} from '../src/clients/lakehouse';
import { expandMarketplaces } from '../src/tools/athena_tools/runtime/marketplaces';
import { renderSqlTemplate } from '../src/tools/athena_tools/runtime/render-sql';
import {
  allocationMetadata,
  commonFiltersSchema,
  buildReportFilters,
  normalizeLakehouseTimestamp,
  resolveMonthRange,
} from '../src/tools/athena_tools/tools/profitability/_shared';
import {
  buildAnalyzePnlSql,
  normalizePnlRow,
  registerProfitabilityAnalyzePnlTool,
} from '../src/tools/athena_tools/tools/profitability/analyze_pnl/register';
import {
  buildListProductProfitabilitySql,
  normalizeProductRow,
  registerProfitabilityListProductProfitabilityTool,
} from '../src/tools/athena_tools/tools/profitability/list_product_profitability/register';

const profitabilityRoot = path.join(
  process.cwd(),
  'src/tools/athena_tools/tools/profitability',
);

test('tools/list preserves profitability mode and exclusion guidance in client descriptions', () => {
  const registry = new ToolRegistry();
  registerProfitabilityAnalyzePnlTool(registry);
  registerProfitabilityListProductProfitabilityTool(registry);
  registerProfitabilityGetDataCoverageTool(registry);
  const tools = registry.list();
  assert.equal(tools.length, 3);
  for (const tool of tools) {
    assert.doesNotMatch(tool.description, /…$/);
    if (tool.name === 'profitability_get_data_coverage') {
      assert.match(tool.description, /allocation_breakdown.*net_income\.unallocated/);
      continue;
    }
    assert.match(tool.description, /Original.*Allocated.*Fully Loaded/);
    assert.match(tool.description, /include_unallocated.*inventory_id.*partial margin/);
  }
});

test('Original without unallocated rows warns against reporting company margin', () => {
  const filters = commonFiltersSchema.parse({
    company_ids: [106], amount_view: 'Original', include_unallocated: false,
  });
  assert.match(allocationMetadata(filters).allocation_warning ?? '', /all Ads and storage/);
  assert.equal(allocationMetadata({ ...filters, include_unallocated: true }).allocation_warning, undefined);
});

test('default profitability range is the last full month and bounded to 25 months', () => {
  assert.deepEqual(
    resolveMonthRange(undefined, 1, new Date('2026-12-12T18:00:00.000Z')),
    { start: '2026-11', end: '2026-11' },
  );
  assert.deepEqual(
    resolveMonthRange(undefined, 25, new Date('2026-12-12T18:00:00.000Z')),
    { start: '2024-11', end: '2026-11' },
  );
  assert.throws(() => resolveMonthRange({ start: '2026-12', end: '2026-01' }));
  assert.throws(() => resolveMonthRange({ start: '2024-10', end: '2026-11' }));
});

test('marketplace country aliases expand to a marketplace name and selling ID', () => {
  assert.deepEqual(expandMarketplaces(['us']), ['us', 'US', 'Amazon.com', 'ATVPDKIKX0DER']);
  assert.deepEqual(expandMarketplaces(['A1F83G8C2ARO7P']), [
    'A1F83G8C2ARO7P',
    'GB',
    'Amazon.co.uk',
  ]);
});

test('profitability filters safely constrain tenant, month, channel, and marketplace', () => {
  const where = buildReportFilters({
    companyIds: [106, 107],
    months: { start: '2026-01', end: '2026-02' },
    channels: ["Amazon' OR 1=1 --"],
    marketplaces: ['US'],
    brands: ["Brand' OR 1=1 --"],
    productFamilies: ['Kitchen'],
    skus: ['SKU-1'],
    childAsins: ['B012345678'],
    parentAsins: ['B087654321'],
    amountView: 'Original',
    includeUnallocated: false,
  });

  assert.match(where, /f\.company_id IN \(106, 107\)/);
  assert.match(where, /f\.amount_view = 'Original'/);
  assert.match(where, /f\.channel IN \('Amazon'' OR 1=1 --'\)/);
  assert.match(where, /f\.brand IN \('Brand'' OR 1=1 --'\)/);
  assert.match(where, /f\.product_family IN \('Kitchen'\)/);
  assert.match(where, /f\.sku IN \('SKU-1'\)/);
  assert.match(where, /f\.child_asin IN \('B012345678'\)/);
  assert.match(where, /f\.parent_asin IN \('B087654321'\)/);
  assert.match(where, /f\.transaction_date < DATE '2026-03-01'/);
  assert.match(where, /f\.inventory_id IS NOT NULL AND f\.inventory_id <> 0/);
  assert.match(where, /Amazon\.com/);
});

test('P&L SQL reads one Lakehouse snapshot and only allowlisted group expressions', () => {
  const sql = buildAnalyzePnlSql({
    companyIds: [106],
    months: { start: '2026-11', end: '2026-11' },
    channels: ['Amazon'],
    amountView: 'Allocated',
    includeUnallocated: true,
    groupBy: 'channel',
    periodicity: 'month',
    currency: 'usd',
    limit: 20,
    includeRevenueBreakdown: false,
  });

  assert.match(sql, /lh_marts\.amazon_profitability/);
  assert.match(sql, /f\.is_profitability = 1/);
  assert.match(sql, /f\.amount_view = 'Allocated'/);
  assert.match(sql, /coalesce\(f\.channel, '\(unknown\)'\) AS group_value/);
  assert.match(sql, /'USD' AS currency/);
  assert.match(sql, /LIMIT 21/);
  assert.match(sql, /count_if\(currency_rate IS NULL OR currency_rate = 0\) AS fx_incomplete_rate_rows/);
  assert.doesNotMatch(sql, /\{\{.*?\}\}/);
  assert.doesNotMatch(sql, /clickhouse|analytics\./i);
});

test('P&L measure basis selects totals, per-unit values, or both and flags missing FX', () => {
  const row = {
    period: '2026-11',
    group_value: 'all',
    currency: 'USD',
    net_revenue: '100',
    cogs: '30',
    gross_margin: '70',
    net_income: '20',
    net_sold_units: '10',
    sold_units: '10',
    refunded_units: '0',
    fx_incomplete_rate_rows: '0',
  };
  const shared = {
    currency: 'usd' as const,
    includeRevenueBreakdown: false,
    minUnitsForPerUnit: 5,
  };
  const total = normalizePnlRow(row, { ...shared, measureBasis: 'total' });
  const perUnit = normalizePnlRow(row, { ...shared, measureBasis: 'per_unit' });
  const both = normalizePnlRow(row, { ...shared, measureBasis: 'both' });

  assert.equal(total.net_revenue, 100);
  assert.equal('net_revenue_per_unit' in total, false);
  assert.equal('net_revenue' in perUnit, false);
  assert.equal(perUnit.net_revenue_per_unit, 10);
  assert.equal(both.net_revenue, 100);
  assert.equal(both.net_revenue_per_unit, 10);

  const incompleteFx = normalizePnlRow(
    { ...row, fx_incomplete_rate_rows: '1' },
    { ...shared, currency: 'native', measureBasis: 'both' },
  );
  assert.equal(incompleteFx.net_revenue, null);
  assert.equal(incompleteFx.net_revenue_per_unit, null);
  assert.equal(incompleteFx.net_sold_units, 10);
});

test('product profitability SQL isolates unallocated rows, allowlists sorting, and caps results', () => {
  const sql = buildListProductProfitabilitySql({
    companyIds: [106],
    months: { start: '2026-11', end: '2026-11' },
    brands: ["Brand' OR 1=1 --"],
    amountView: 'Allocated',
    includeUnallocated: true,
    groupBy: 'sku',
    currency: 'native',
    sortField: 'net_income_per_unit',
    sortDirection: 'desc',
    minUnitsForPerUnit: 5,
    minNetRevenue: 10,
    minUnits: 2,
    limit: 50,
    snapshotAt: '2026-12-12 18:04:19.679000',
  });

  assert.match(sql, /TIMESTAMP '2026-12-12 18:04:19\.679000'/);
  assert.match(sql, /f\.brand IN \('Brand'' OR 1=1 --'\)/);
  assert.match(sql, /THEN '\(unallocated\)'/);
  assert.match(sql, /HAVING sum\(coalesce\(CAST\(f\.net_revenue AS double\), 0e0\)\) >= 10 AND sum\(coalesce\(CAST\(f\.net_sold_units AS double\), 0e0\)\) >= 2/);
  assert.match(sql, /PARTITION BY currency/);
  assert.match(sql, /net_sold_units >= 5/);
  assert.match(sql, /LIMIT 51/);
  assert.doesNotMatch(sql, /\{\{.*?\}\}/);

  const noUnallocatedSql = buildListProductProfitabilitySql({
    companyIds: [106],
    months: { start: '2026-11', end: '2026-11' },
    amountView: 'Original',
    includeUnallocated: false,
    groupBy: 'brand',
    currency: 'usd',
    sortField: 'net_income',
    sortDirection: 'asc',
    minUnitsForPerUnit: 5,
    limit: 10,
    snapshotAt: '2026-12-12 18:04:19.679000',
  });
  assert.match(noUnallocatedSql, /f\.inventory_id IS NOT NULL AND f\.inventory_id <> 0/);
});

test('product profitability normalizes rankings, per-unit values, COGS gaps, and FX warnings', () => {
  const row = {
    rank: '1',
    group_value: '123|SKU-1|Amazon.com',
    currency: 'USD',
    inventory_id: '123',
    sku: 'SKU-1',
    child_asin: 'B012345678',
    parent_asin: 'B087654321',
    title: 'Product',
    brand: 'Brand',
    product_family: 'Kitchen',
    marketplace: 'Amazon.com',
    net_revenue: '100',
    cogs: '0',
    referral_fees: '10',
    fba_fulfilment_fees: '5',
    other_amazon_fees: '1',
    amazon_ads: '20',
    fba_storage_fees: '2',
    other_expenses: '1',
    net_income: '61',
    margin_before_ads: '81',
    net_sold_units: '10',
    fx_incomplete_rate_rows: '0',
    _net_revenue_usd: '100',
    _cogs_usd: '0',
  };
  const product = normalizeProductRow(row, {
    currency: 'usd',
    measureBasis: 'both',
    minUnitsForPerUnit: 5,
    groupBy: 'sku',
  });

  assert.equal(product.rank, 1);
  assert.equal(product.inventory_id, 123);
  assert.equal(product.net_income, 61);
  assert.equal(product.net_income_per_unit, 6.1);
  assert.equal(product.cogs_missing, true);

  const incompleteFx = normalizeProductRow(
    { ...row, fx_incomplete_rate_rows: '1' },
    {
      currency: 'native',
      measureBasis: 'total',
      minUnitsForPerUnit: 5,
      groupBy: 'sku',
    },
  );
  assert.equal(incompleteFx.net_revenue, null);
  assert.equal(incompleteFx.cogs_missing, true);
});

test('coverage SQL binds the selected snapshot and requested month grid', () => {
  const template = fs.readFileSync(
    path.join(profitabilityRoot, 'get_data_coverage/query.sql'),
    'utf8',
  );
  const latestSnapshotSql = renderSqlTemplate(template, {
    snapshot_expression: '(SELECT max(snapshot_at) FROM lh_marts.amazon_profitability_checks)',
    company_ids_sql: '106',
    start_month: '2026-11',
    end_exclusive_month: '2026-12',
  });
  const sql = renderSqlTemplate(template, {
    snapshot_expression: "TIMESTAMP '2026-12-12 18:04:19.679000'",
    company_ids_sql: '106',
    start_month: '2026-11',
    end_exclusive_month: '2026-12',
  });

  assert.match(latestSnapshotSql, /SELECT max\(snapshot_at\) FROM lh_marts\.amazon_profitability_checks/);
  assert.match(sql, /TIMESTAMP '2026-12-12 18:04:19\.679000'/);
  assert.match(sql, /generate_series\(/);
  assert.match(sql, /unnest\(\[106\]\)/);
  assert.match(sql, /GROUP BY\s+company_id,\s+date_trunc\('month', transaction_date\),\s+document_type,\s+document_id,\s+inventory_id/);
  assert.match(sql, /monthly_allocations AS/);
  assert.match(sql, /unallocated_ads_share/);
  assert.match(sql, /lh_marts\.amazon_profitability_exceptions/);
  assert.doesNotMatch(sql, /\{\{.*?\}\}/);
});

test('DuckDB executes the coverage SQL and preserves the company/month grid', async () => {
  const template = fs.readFileSync(
    path.join(profitabilityRoot, 'get_data_coverage/query.sql'),
    'utf8',
  );
  const sql = renderSqlTemplate(template, {
    snapshot_expression: "TIMESTAMP '2026-12-12 18:04:19.679000'",
    company_ids_sql: '106',
    start_month: '2026-11',
    end_exclusive_month: '2026-12',
  });
  const instance = await DuckDBInstance.create(':memory:', { threads: '1' });
  const connection = await instance.connect();

  try {
    for (const statement of [
      'CREATE SCHEMA lh_marts',
      `CREATE TABLE lh_marts.amazon_profitability (
        snapshot_at TIMESTAMP, company_id BIGINT, amount_view VARCHAR, is_profitability INTEGER,
        transaction_date DATE, document_type VARCHAR, document_id VARCHAR, inventory_id BIGINT,
        net_revenue DOUBLE, cogs DOUBLE, channel VARCHAR, fee_type VARCHAR, main_amount DOUBLE,
        allocation_method VARCHAR, amazon_ads DOUBLE
      )`,
      `INSERT INTO lh_marts.amazon_profitability VALUES
        (TIMESTAMP '2026-12-12 18:04:19.679000', 106, 'Original', 1, DATE '2026-11-15',
         'Invoice V2', '4928', 42, 100, 50, 'Amazon', NULL, 0, NULL, 0)`,
      `INSERT INTO lh_marts.amazon_profitability
        SELECT TIMESTAMP '2026-12-12 18:04:19.679000', 106, 'Allocated', 1, DATE '2026-11-15',
          'Bill', '1', id, 0, 0, 'Amazon', fee, -ads, method, ads
        FROM (VALUES
          (42, 'advertising', 'report_weighted', 80),
          (NULL, 'advertising', 'unallocated', 15),
          (0, 'other', 'not_applicable', 8),
          (NULL, 'advertising', 'unallocated', -3)
        ) t(id, fee, method, ads)`,
      ...['net_sold_units', 'amazon_fees', 'amazon_referral_fees', 'fba_fulfilment_fees',
        'amazon_other_fees', 'fba_storage_fee', 'three_pl_storage_fee', 'forwarding_services',
        'operating_expenses_other', 'other_expenses', 'net_income'].map(
        column => `ALTER TABLE lh_marts.amazon_profitability ADD COLUMN ${column} DOUBLE`,
      ),
      `UPDATE lh_marts.amazon_profitability SET net_income = -amazon_ads`,
      `INSERT INTO lh_marts.amazon_profitability
        SELECT TIMESTAMP '2026-12-12 18:04:19.679000', 106, basis, 1, CAST(dt AS DATE),
          'Invoice V2', '4928', IF(kind = 'other', 0, 42), 0, 0, 'Amazon', kind, -fee, NULL, 0,
          0, 0, 0, 0, 0, fee, 0, 0, 0, 0, 0
        FROM (VALUES
          ('Original', '2026-11-02', 'storage', 100),
          ('Original', '2026-11-03', 'long_term_storage', 5),
          ('Original', '2026-11-04', 'other', 2),
          ('Original', '2026-12-02', 'storage', 80),
          ('Original', '2026-12-03', 'other', 99),
          ('Allocated', '2026-11-30', 'storage', 79),
          ('Allocated', '2026-11-04', 'other', 2)
        ) t(basis, dt, kind, fee)`,
      `INSERT INTO lh_marts.amazon_profitability
        (snapshot_at, company_id, amount_view, is_profitability, transaction_date, inventory_id,
         net_revenue, net_sold_units, operating_expenses_other, net_income)
        VALUES
          (TIMESTAMP '2026-12-12 18:04:19.679000', 106, 'Allocated', 1, DATE '2026-11-01', 42, 200, 5, 0, 200),
          (TIMESTAMP '2026-12-12 18:04:19.679000', 106, 'Allocated', 1, DATE '2026-11-02', NULL, 10, 1, 40, -30)`,
      'CREATE TABLE lh_marts.amazon_profitability_exceptions (company_id BIGINT, issue_date VARCHAR)',
      `CREATE TABLE lh_marts.amazon_profitability_checks (
        snapshot_at TIMESTAMP, violations BIGINT
      )`,
      `INSERT INTO lh_marts.amazon_profitability_checks
        SELECT TIMESTAMP '2026-12-12 18:04:19.679000', 0 FROM range(6)`,
    ]) {
      const statementResult = await connection.run(statement);
      statementResult.closeSync();
    }

    const result = await connection.run(sql);
    try {
      const rows = await result.getRowObjectsJson();
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.row_type, 'company');
      assert.equal(rows[0]?.company_id, 106);
      assert.equal(rows[0]?.invoice_count, '1');
      assert.equal(rows[0]?.channels_json, '{"Amazon":"2026-11"}');
      assert.equal(rows[1]?.row_type, 'month');
      assert.equal(rows[1]?.month, '2026-11');
      assert.equal(rows[1]?.coverage_status, 'invoice_present');
      for (const row of rows) {
        assert.equal(row.total_ads_usd, 100);
        assert.equal(row.allocated_ads_usd, 80);
        assert.equal(row.unallocated_ads_usd, 20);
        assert.equal(row.unallocated_ads_share, 0.2);
        assert.equal(row.method_unallocated_ads_usd, 18);
        assert.equal(row.total_storage_usd, 81);
        assert.equal(row.allocated_storage_usd, 79);
        assert.equal(row.unallocated_storage_usd, 2);
        assert.equal(row.unallocated_storage_share, 2 / 81);
        assert.equal(Number(row.posted_storage_usd), 107);
        assert.equal(Number(row.shifted_to_previous_month_usd), 105);
        assert.equal(Number(row.received_from_next_month_usd), 80);
        assert.equal(Number(row.service_month_storage_usd), 81);
        assert.equal(Number(row.timing_difference_usd), -26);
        assert.equal(Number(row.unexplained_difference_usd), -1);
        const breakdown = allocationBreakdown(row);
        assert.equal(breakdown.net_revenue.unallocated, 10);
        assert.equal(breakdown.net_sold_units.unallocated, 1);
        assert.equal(breakdown.operating_expenses_other.unallocated, 40);
        assert.equal(breakdown.net_income.unallocated, -50);
        assert.equal(breakdown.net_income.allocated, 120);
        assert.equal(breakdown.other_expenses.unallocated_share, null);
        assert.equal('cogs' in breakdown, false);
      }
    } finally {
      result.closeSync();
    }
  } finally {
    connection.disconnectSync();
    instance.closeSync();
  }
});

test('prepared file prefixes are scoped to one validated company partition', () => {
  assert.equal(
    buildPreparedCompanyPrefix(
      's3://lakehouse-bucket/prepared/lh_marts/',
      'snapshot-20261212T200349Z',
      'amazon_profitability',
      106,
    ),
    's3://lakehouse-bucket/prepared/lh_marts/snapshots/snapshot-20261212T200349Z/amazon_profitability/company_id=106/',
  );
  assert.throws(() =>
    buildPreparedCompanyPrefix(
      's3://lakehouse-bucket/prepared/lh_marts',
      'snapshot-20261212',
      'amazon_profitability',
      0,
    ),
  );
});

test('prepared snapshot manifests validate version, ID, and UTC snapshot time', () => {
  assert.deepEqual(
    parsePreparedSnapshotManifest(
      JSON.stringify({
        schema_version: 1,
        snapshot_id: 'snapshot-20261212T200349Z',
        snapshot_at: '2026-12-12T20:03:49.827Z',
      }),
    ),
    {
      snapshotId: 'snapshot-20261212T200349Z',
      snapshotAt: '2026-12-12T20:03:49.827Z',
    },
  );
  assert.throws(() =>
    parsePreparedSnapshotManifest(
      JSON.stringify({
        schema_version: 1,
        snapshot_id: '../not-a-snapshot',
        snapshot_at: '2026-12-12T20:03:49.827Z',
      }),
    ),
  );
  assert.throws(() =>
    parsePreparedSnapshotManifest(
      JSON.stringify({
        schema_version: 1,
        snapshot_id: 'snapshot-invalid-date',
        snapshot_at: '2026-02-31T20:03:49.827Z',
      }),
    ),
  );
});

test('prepared snapshot reads reject a snapshot change between related tool queries', () => {
  const snapshot = {
    snapshotId: 'snapshot-20261212T200349Z',
    snapshotAt: '2026-12-12T20:03:49.827Z',
  };
  assert.doesNotThrow(() =>
    assertExpectedSnapshotAt(snapshot, '2026-12-12 20:03:49.827'),
  );
  assert.throws(() =>
    assertExpectedSnapshotAt(snapshot, '2026-12-12 21:03:49.827'),
  );
});

test('P&L and product ranking SQL execute on DuckDB', async () => {
  const instance = await DuckDBInstance.create(':memory:', { threads: '1' });
  const connection = await instance.connect();
  const profitabilitySchema = `CREATE TABLE lh_marts.amazon_profitability (
    snapshot_at TIMESTAMP, company_id BIGINT, amount_view VARCHAR, is_profitability INTEGER,
    transaction_date DATE, channel VARCHAR, brand VARCHAR, product_family VARCHAR, sku VARCHAR,
    child_asin VARCHAR, parent_asin VARCHAR, title VARCHAR, marketplace VARCHAR,
    marketplace_country VARCHAR, marketplace_id VARCHAR, inventory_id BIGINT, currency VARCHAR,
    currency_rate DOUBLE, net_revenue DOUBLE, sales_product DOUBLE, sales_shipping_gift_wrap DOUBLE,
    refunded_amount DOUBLE, promo_discounts DOUBLE, reimbursments DOUBLE, cogs DOUBLE,
    gross_margin_cm1 DOUBLE, amazon_fees DOUBLE, amazon_referral_fees DOUBLE,
    fba_fulfilment_fees DOUBLE, amazon_other_fees DOUBLE, contribution_margin_2_cm2 DOUBLE,
    amazon_ads DOUBLE, ads_expenses_paid_by_card DOUBLE, contribution_margin_3_cm3 DOUBLE,
    fulfilment_cost DOUBLE, fba_storage_fee DOUBLE, three_pl_storage_fee DOUBLE,
    forwarding_services DOUBLE, other_expenses DOUBLE, operating_expenses_other DOUBLE,
    net_income DOUBLE, margin_before_ads DOUBLE, net_sold_units DOUBLE, sold_units DOUBLE,
    refunded_units DOUBLE, ppc_sales DOUBLE, organic_sales DOUBLE, fee_type VARCHAR,
    main_amount DOUBLE, allocation_method VARCHAR, document_type VARCHAR, document_id VARCHAR
  )`;
  const pnlSql = buildAnalyzePnlSql({
    companyIds: [106],
    months: { start: '2026-11', end: '2026-11' },
    amountView: 'Allocated',
    includeUnallocated: true,
    groupBy: 'channel',
    periodicity: 'month',
    currency: 'usd',
    limit: 20,
    includeRevenueBreakdown: true,
  });
  const productSql = buildListProductProfitabilitySql({
    companyIds: [106],
    months: { start: '2026-11', end: '2026-11' },
    amountView: 'Allocated',
    includeUnallocated: true,
    groupBy: 'sku',
    currency: 'usd',
    sortField: 'net_income',
    sortDirection: 'desc',
    minUnitsForPerUnit: 5,
    limit: 20,
    snapshotAt: '2026-12-12 18:04:19.679000',
  });

  try {
    for (const statement of [
      'CREATE SCHEMA lh_marts',
      profitabilitySchema,
      'CREATE TABLE lh_marts.amazon_profitability_checks (snapshot_at TIMESTAMP, violations BIGINT)',
      `INSERT INTO lh_marts.amazon_profitability_checks
        VALUES (TIMESTAMP '2026-12-12 18:04:19.679000', 0)`,
    ]) {
      const statementResult = await connection.run(statement);
      statementResult.closeSync();
    }

    for (const query of [pnlSql, productSql]) {
      const result = await connection.run(query);
      try {
        assert.deepEqual(await result.getRowObjectsJson(), []);
      } finally {
        result.closeSync();
      }
    }

    const insert = await connection.run(`INSERT INTO lh_marts.amazon_profitability
      (snapshot_at, amount_view, is_profitability, company_id, transaction_date, inventory_id,
       sku, channel, currency, currency_rate, sales_product, net_revenue, operating_expenses_other,
       amazon_ads, net_income, margin_before_ads, net_sold_units)
      SELECT TIMESTAMP '2026-12-12 18:04:19.679000', 'Allocated', 1, company, CAST(dt AS DATE),
        id, sku, channel, currency, fx, sales, sales, expense, ads, sales-expense-ads, sales-expense, units
      FROM (VALUES
        (106,'2026-11-01',1,'A','Amazon','USD',1,300,0,0,3),
        (106,'2026-11-02',2,'B','Shopify','EUR',2,100,0,0,1),
        (106,'2026-11-03',NULL,NULL,NULL,'USD',1,0,40,0,0),
        (106,'2026-11-04',0,NULL,NULL,'USD',1,0,0,9,0),
        (106,'2026-11-05',0,NULL,NULL,'USD',1,0,7,0,1),
        (106,'2026-11-06',1,'A','Amazon','USD',1,0,5,0,0),
        (106,'2026-10-01',NULL,NULL,NULL,'USD',1,0,11,0,0),
        (107,'2026-11-01',NULL,NULL,NULL,'USD',1,0,12,0,0)
      ) t(company,dt,id,sku,channel,currency,fx,sales,expense,ads,units)`);
    insert.closeSync();
    const loaded = {
      months: { start: '2026-10', end: '2026-11' },
      amountView: 'Fully Loaded', includeUnallocated: true, currency: 'usd', limit: 20,
    } as const;
    const read = async (sql: string) => {
      const result = await connection.run(sql);
      try {
        return await result.getRowObjectsJson();
      } finally {
        result.closeSync();
      }
    };
    const products = await read(buildListProductProfitabilitySql({
      ...loaded, companyIds: [106, 107], groupBy: 'sku', sortField: 'net_income',
      sortDirection: 'desc', minUnitsForPerUnit: 1, snapshotAt: '2026-12-12 18:04:19.679000',
    }));
    const items = products.map(row => normalizeProductRow(row, {
      groupBy: 'sku', currency: 'usd', measureBasis: 'both', minUnitsForPerUnit: 1,
    }));
    assert.deepEqual(items.map(i => [i.sku, i.operating_expenses_other, i.net_income, i.amazon_ads]),
      [['A', 35, 265, 0], ['B', 10, 90, 0], [null, 30, -39, 9]]);
    assert.equal(items[1].operating_expenses_other_per_unit, 10);
    const pnl: Parameters<typeof buildAnalyzePnlSql>[0] = {
      ...loaded, companyIds: [106, 107], groupBy: 'none', periodicity: 'none',
      includeRevenueBreakdown: false,
    };
    const [allocated] = await read(buildAnalyzePnlSql({ ...pnl, amountView: 'Allocated' }));
    const [total] = await read(buildAnalyzePnlSql(pnl));
    assert.deepEqual(total, allocated);
    assert.equal(total.net_income, 316);
    assert.equal(total.margin_before_ads, 325);
    const filtered = { ...pnl, includeUnallocated: false, skus: ['A'], channels: ['Amazon'] };
    const [sku] = await read(buildAnalyzePnlSql(filtered));
    assert.equal(sku.net_income, 265);
    const [native] = await read(buildAnalyzePnlSql({ ...filtered, currency: 'native' }));
    assert.equal(native.net_income, 255);

    const variants = await connection.run(`INSERT INTO lh_marts.amazon_profitability
      (snapshot_at, company_id, amount_view, is_profitability, transaction_date, inventory_id,
       sku, child_asin, parent_asin, net_revenue)
      SELECT TIMESTAMP '2026-12-12 18:04:19.679000', 108, 'Allocated', 1, DATE '2026-11-01',
        id, sku, child, parent, revenue
      FROM (VALUES
        (1, 'A', 'C1', 'P', 10), (2, 'B', 'C2', 'P', 20),
        (3, 'C', 'C3', 'undefined', 30), (4, 'D', ' ', 'P4', 40),
        (5, 'C1', NULL, '', 50), (6, NULL, 'UNDEFINED', NULL, 60),
        (0, 'Z', 'C1', 'P', 70)
      ) t(id, sku, child, parent, revenue)`);
    variants.closeSync();
    for (const groupBy of ['child_asin', 'parent_asin'] as const) {
      const rows = await read(buildListProductProfitabilitySql({
        ...loaded, companyIds: [108], amountView: 'Allocated', groupBy, sortField: 'net_revenue',
        sortDirection: 'desc', minUnitsForPerUnit: 1, snapshotAt: '2026-12-12 18:04:19.679000',
      }));
      const groups = rows.map(row => normalizeProductRow(row, {
        groupBy, currency: 'usd', measureBasis: 'total', minUnitsForPerUnit: 1,
      }));
      assert.equal(groups[0].unallocated, true);
      assert.equal(groups[1].inventory_id, 6);
      assert.equal(groups[2].sku, 'C1');
      assert.equal(groups[2][groupBy], null);
      assert.equal(groups.length, groupBy === 'child_asin' ? 7 : 6);
      assert.equal(groups.find(g => g.group_value === 'P4')?.parent_asin, 'P4');
      assert.equal(groups.find(g => g.group_value === 'C3')?.child_asin, 'C3');
      if (groupBy === 'parent_asin') {
        assert.equal(groups.find(g => g.parent_asin === 'P')?.net_revenue, 30);
        assert.equal(groups.find(g => g.child_asin === 'C3')?.parent_asin, null);
      }
    }
  } finally {
    connection.disconnectSync();
    instance.closeSync();
  }
});

test('snapshot timestamps are normalized without changing their instant string', () => {
  assert.equal(
    normalizeLakehouseTimestamp('2026-12-12 18:04:19.679000'),
    '2026-12-12 18:04:19.679000',
  );
  assert.throws(() => normalizeLakehouseTimestamp('not-a-timestamp'));
});
