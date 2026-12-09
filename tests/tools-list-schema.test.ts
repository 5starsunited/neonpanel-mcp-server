import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { ToolRegistry } from '../src/tools/types';

const CONNECTOR_TOOL_PREFIX = 'mcp_neonpanel_';
const MAX_CONNECTOR_TOOL_NAME_LENGTH = 64;

test('reconciliation list tool fits the connector name limit', () => {
  const toolName = 'financials_list_transaction_reconciliations';
  assert.ok(`${CONNECTOR_TOOL_PREFIX}${toolName}`.length <= MAX_CONNECTOR_TOOL_NAME_LENGTH);
});

test('tools/list entries do not include non-standard auth fields', () => {
  const registry = new ToolRegistry();

  registry.register({
    name: 'test.echo',
    description: 'Echo input',
    isConsequential: false,
    inputSchema: z.object({ message: z.string() }),
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args) => args,
  });

  const [entry] = registry.list();
  assert.ok(entry);

  const asAny = entry as any;
  assert.equal(asAny.auth, undefined);
  assert.equal(asAny.securitySchemes, undefined);

  // openai/visibility 'private' hid write tools from ChatGPT's model; it is no longer emitted
  assert.equal(entry._meta?.['openai/visibility'], undefined);
  assert.deepEqual(entry._meta?.securitySchemes, [{ type: 'oauth2', scopes: ['neonpanel.mcp'] }]);
});

test('write tools are not hidden and lean entries carry no legacy alias fields', async () => {
  const { registerProjectManagementTools } = await import('../src/tools/project_management');
  const registry = new ToolRegistry();
  registerProjectManagementTools(registry);
  const create = registry.list().find((t) => t.name === 'project_management_create_invoice')!;
  assert.equal(create._meta?.['openai/visibility'], undefined);
  assert.equal(create.annotations?.readOnlyHint, false);
  assert.equal(create.isConsequential, true);
  assert.equal((create as any).is_consequential, undefined);
  assert.equal((create as any)['x-openai-isConsequential'], undefined);
  assert.equal(create.annotations?.title, undefined);
  const descriptions: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'description' && typeof value === 'string') descriptions.push(value);
      else walk(value);
    }
  };
  for (const tool of registry.list()) walk(tool.inputSchema);
  assert.ok(descriptions.length > 50);
  assert.ok(Math.max(...descriptions.map((d) => d.length)) <= 252);
});
