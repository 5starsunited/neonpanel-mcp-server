import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeToolCallArguments, unwrapToolArguments } from '../src/mcp';

test('unwrapToolArguments unwraps a single params wrapper', () => {
  const input = {
    params: {
      planning_base: 'actively_sold_only',
      company_id: 106,
      marketplaces: ['US'],
      limit: 100,
    },
  };

  const unwrapped = unwrapToolArguments(input) as any;
  assert.equal(unwrapped.planning_base, 'actively_sold_only');
  assert.equal(unwrapped.company_id, 106);
  assert.deepEqual(unwrapped.marketplaces, ['US']);
  assert.equal(unwrapped.limit, 100);
});

test('unwrapToolArguments unwraps nested params wrappers (bounded)', () => {
  const input = { params: { params: { a: 1 } } };
  const unwrapped = unwrapToolArguments(input) as any;
  assert.deepEqual(unwrapped, { a: 1 });
});

test('unwrapToolArguments leaves normal objects unchanged', () => {
  const input = { planning_base: 'actively_sold_only' };
  const unwrapped = unwrapToolArguments(input);
  assert.deepEqual(unwrapped, input);
});

test('unwrapToolArguments parses JSON-stringified arguments', () => {
  const input = '{"planning_base":"actively_sold_only","company_id":106,"marketplaces":["US"],"limit":100}';
  const unwrapped = unwrapToolArguments(input);
  assert.deepEqual(unwrapped, {
    planning_base: 'actively_sold_only',
    company_id: 106,
    marketplaces: ['US'],
    limit: 100,
  });
});

test('normalizeToolCallArguments wraps flattened query fields from input schema', () => {
  const inputSchema = {
    type: 'object',
    properties: {
      query: {
        type: 'object',
        properties: {
          filters: { type: 'object' },
          time: { type: 'object' },
          periodicity: { type: 'string' },
          group_by_company: { type: 'integer' },
        },
      },
      debug_sql: { type: 'boolean' },
    },
  };

  const normalized = normalizeToolCallArguments(
    {
      filters: { company_id: 230 },
      time: { start_date: '2026-02-01', end_date: '2026-04-30' },
      periodicity: 'month',
      group_by_company: 1,
      debug_sql: true,
    },
    inputSchema,
  ) as any;

  assert.deepEqual(normalized, {
    query: {
      filters: { company_id: 230 },
      time: { start_date: '2026-02-01', end_date: '2026-04-30' },
      periodicity: 'month',
      group_by_company: 1,
    },
    debug_sql: true,
  });
});

test('parseJsonStringArguments parses JSON text only where the schema expects array/object', async () => {
  const { parseJsonStringArguments } = await import('../src/mcp/index');
  const schema = {
    type: 'object',
    properties: {
      rows: { type: 'array', items: { type: 'object' } },
      changes: { anyOf: [{ type: 'object' }, { type: 'null' }] },
      search: { type: 'string' },
    },
  };
  const out = parseJsonStringArguments(
    { rows: '[{"service_id":1}]', changes: '{"delete":[5]}', search: '[literal]', other: '[1]' },
    schema,
  ) as Record<string, unknown>;
  assert.deepEqual(out.rows, [{ service_id: 1 }]);
  assert.deepEqual(out.changes, { delete: [5] });
  assert.equal(out.search, '[literal]');
  assert.equal(out.other, '[1]');
  assert.equal((parseJsonStringArguments({ rows: '[broken' }, schema) as any).rows, '[broken');
});

test('create_invoice accepts rows sent as JSON text end to end through the registry schema', async () => {
  const { parseJsonStringArguments } = await import('../src/mcp/index');
  const { ToolRegistry } = await import('../src/tools/types');
  const { registerProjectManagementTools } = await import('../src/tools/project_management');
  const { createInvoiceInputSchema, updateInvoiceInputSchema } = await import('../src/tools/project_management/schemas');
  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);

  const created = createInvoiceInputSchema.parse(parseJsonStringArguments(
    { company_id: 82, ref_number: 'X', rows: '[{"service_id":46766,"quantity":1,"amount":5}]' },
    registry.getInputJsonSchema('project_management_create_invoice'),
  ));
  assert.equal(created.rows?.[0]?.service_id, 46766);

  const updated = updateInvoiceInputSchema.parse(parseJsonStringArguments(
    { company_id: 82, invoice_id: 1, rows: '{"delete":[5]}' },
    registry.getInputJsonSchema('project_management_update_invoice'),
  ));
  assert.deepEqual(updated.rows?.delete, [5]);
});

test('parseJsonStringArguments turns "true"/"false"/"null" into booleans/null only for boolean fields', async () => {
  const { parseJsonStringArguments } = await import('../src/mcp/index');
  const { ToolRegistry } = await import('../src/tools/types');
  const { registerProjectManagementTools } = await import('../src/tools/project_management');
  const { updateInvoiceInputSchema } = await import('../src/tools/project_management/schemas');
  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);

  const out = updateInvoiceInputSchema.parse(parseJsonStringArguments(
    { company_id: 82, invoice_id: 1, services_closed_at: 'true', info_closed_at: 'null', name: 'true' },
    registry.getInputJsonSchema('project_management_update_invoice'),
  ));
  assert.equal(out.services_closed_at, true);
  assert.equal(out.info_closed_at, null);
  assert.equal(out.name, 'true');
});
