import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// The Athena inventory planning snapshot (config.athena.tables.inventoryPlanningSnapshot,
// inventory_planning_snapshot_iceberg) stopped refreshing on 2026-07-29 when the snapshot moved
// to ClickHouse. Tools that kept reading it silently returned month-old data. The live source is
// ClickHouse etl.inventory_planning_snapshot (a view over etl.inventory_planning_core).

const toolsRoot = path.join(process.cwd(), 'src/tools/athena_tools/tools');

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(ts|sql)$/.test(entry.name) ? [full] : [];
  });
}

const staleSnapshotSource = new RegExp([
  'tables\\.inventoryPlanningSnapshot',
  'inventory_planning_snapshot_iceberg',
  'inventory_planning_snapshot_legacy',
].join('|'));

test('no tool reads a frozen copy of the inventory planning snapshot', () => {
  const offenders = walk(toolsRoot)
    .filter((file) => staleSnapshotSource.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(process.cwd(), file));

  assert.deepEqual(offenders, []);
});

const migratedTools = [
  { dir: 'supply_chain/inspect_inventory_sku_snapshot', sql: 'query.sql' },
  { dir: 'supply_chain/list_product_logistics_parameters', sql: 'query.sql' },
  { dir: 'forecasting/run_sales_forecast_job', sql: null },
];

const athenaDialect = new RegExp([
  'runAthenaQuery',
  'config\\.athena',
  '\\{\\{catalog\\}\\}',
  '\\{\\{database\\}\\}',
  '\\{\\{table\\}\\}',
  '\\bcontains\\s*\\(',
  '\\bregexp_replace\\s*\\(',
  '\\bVARCHAR\\b',
  '\\bBIGINT\\b',
  '\\bARRAY\\[',
].join('|'));

for (const tool of migratedTools) {
  test(`${tool.dir} reads the live ClickHouse snapshot`, () => {
    const register = fs.readFileSync(path.join(toolsRoot, tool.dir, 'register.ts'), 'utf8');
    assert.match(register, /runClickHouseQuery/);

    const sources = [register];
    if (tool.sql) sources.push(fs.readFileSync(path.join(toolsRoot, tool.dir, tool.sql), 'utf8'));
    const combined = sources.join('\n');

    assert.match(combined, /FROM etl\.inventory_planning_snapshot AS pil/);
    assert.doesNotMatch(combined, athenaDialect);
  });
}

test('snapshot SQL keeps the company authorization filter on every read', () => {
  for (const tool of migratedTools) {
    const register = fs.readFileSync(path.join(toolsRoot, tool.dir, 'register.ts'), 'utf8');
    const sources = tool.sql
      ? [register, fs.readFileSync(path.join(toolsRoot, tool.dir, tool.sql), 'utf8')]
      : [register];
    const combined = sources.join('\n');

    const reads = combined.match(/FROM etl\.inventory_planning_snapshot AS pil[\s\S]*?(?:LIMIT|$)/g) ?? [];
    assert.ok(reads.length > 0, `${tool.dir} has no snapshot reads`);
    for (const read of reads) {
      assert.match(
        read,
        /has\(\{\{company_ids_array\}\}, toUInt64\(pil\.company_id\)\)|toUInt64\(pil\.company_id\) = \$\{Math\.trunc\(companyId\)\}/,
        `${tool.dir}: snapshot read without a company filter:\n${read}`,
      );
    }
  }
});
