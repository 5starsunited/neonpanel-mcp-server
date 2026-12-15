import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// The Athena inventory planning snapshot (config.athena.tables.inventoryPlanningSnapshot,
// inventory_planning_snapshot_iceberg) stopped refreshing on 2026-07-29 when the snapshot moved
// to ClickHouse. Tools that kept reading it silently returned month-old data. The live source is
// ClickHouse etl.inventory_planning_snapshot (a view over etl.inventory_planning_core), or for the
// tools moved to the lakehouse lh_marts.inventory_planning_core (rebuilt hourly).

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

const clickHouseTools = [
  { dir: 'forecasting/run_sales_forecast_job', sql: null },
];

const lakehouseTools = [
  { dir: 'supply_chain/inspect_inventory_sku_snapshot', sql: 'query.sql' },
  { dir: 'supply_chain/list_product_logistics_parameters', sql: 'query.sql' },
  { dir: 'supply_chain/analyze_sales_velocity', sql: 'query.sql' },
  { dir: 'supply_chain/list_fba_replenishment_candidates', sql: 'query.sql' },
  { dir: 'supply_chain/list_po_placement_candidates', sql: 'query.sql' },
];

const read = (tool: { dir: string; sql: string | null }) => {
  const register = fs.readFileSync(path.join(toolsRoot, tool.dir, 'register.ts'), 'utf8');
  return tool.sql ? [register, fs.readFileSync(path.join(toolsRoot, tool.dir, tool.sql), 'utf8')].join('\n') : register;
};

for (const tool of clickHouseTools) {
  test(`${tool.dir} reads the live ClickHouse snapshot`, () => {
    const combined = read(tool);
    assert.match(combined, /runClickHouseQuery/);
    assert.match(combined, /FROM etl\.inventory_planning_snapshot AS pil/);
  });
}

for (const tool of lakehouseTools) {
  test(`${tool.dir} reads the lakehouse planning snapshot`, () => {
    const combined = read(tool);
    assert.match(combined, /runLakehouse(String)?Query/);
    assert.doesNotMatch(combined, /runClickHouseQuery|etl\.inventory_planning_snapshot AS pil/);
    assert.match(combined, /FROM lh_marts\.inventory_planning_core AS pil/);
  });
}

test('snapshot SQL keeps the company authorization filter on every read', () => {
  for (const tool of [...clickHouseTools, ...lakehouseTools]) {
    const combined = read(tool);
    const reads = combined.match(/FROM (?:etl\.inventory_planning_snapshot|lh_marts\.inventory_planning_core) AS pil[\s\S]*?(?:LIMIT|$)/g) ?? [];
    assert.ok(reads.length > 0, `${tool.dir} has no snapshot reads`);
    for (const r of reads) {
      assert.match(
        r,
        /has\(\{\{company_ids_array\}\}, toUInt64\(pil\.company_id\)\)|toUInt64\(pil\.company_id\) = \$\{Math\.trunc\(companyId\)\}|contains\((?:\{\{company_ids_array\}\}|p\.company_ids), CAST\(pil\.company_id AS bigint\)\)/,
        `${tool.dir}: snapshot read without a company filter:\n${r}`,
      );
    }
  }
});
