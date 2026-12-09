import { neonPanelRequest } from '../../clients/neonpanel-api';
import { resolveCompanyUuid } from '../neonpanel-common';
import type { ToolRegistry } from '../types';
import { documentStagesInputSchema, passthroughOutputSchema } from './schemas';

function stagesPath(companyUuid: string, type?: string, slug?: string) {
  const base = `/api/v1/companies/${encodeURIComponent(companyUuid)}/document-stages`;
  return type && slug ? `${base}/${encodeURIComponent(type)}/${encodeURIComponent(slug)}` : base;
}

export function registerDocumentStagesTool(registry: ToolRegistry) {
  registry.register({
    name: 'project_management_document_stages',
    description:
      'List and manage document stages (board columns) for a company with one tool (NeonPanel: /api/v1/companies/{uuid}/document-stages). ' +
      'Stages are configured per company, so never guess slugs: read them with action=list. ' +
      'action=list (optional type filter) returns { data: [{ type, editable, stages: [{ slug, name, color }] }] }. ' +
      'action=create needs type and name (color optional: gray|primary|orange|green|red); the stage is appended and its slug is generated from the name. ' +
      'action=update needs type and slug plus name, color and/or position (1-based); the slug never changes. ' +
      'action=delete needs type and slug and only works on a stage without documents: first move its documents to another stage with the document update tool (stage field). ' +
      'Writable types: inventoryOrder, assemblyOrder, bill, shipment, manualInvoice, adjustment. amazonShipment, amazonInvoice, shopifyInvoice, contract and payment are read-only. ' +
      'To change a document\'s stage use its update tool with { stage: "<slug>" }.',
    isConsequential: true,
    inputSchema: documentStagesInputSchema,
    outputSchema: passthroughOutputSchema,
    examples: [
      { name: 'List manual invoice stages', arguments: { company_id: 230, action: 'list', type: 'manualInvoice' } },
      { name: 'Add a stage', arguments: { company_id: 230, action: 'create', type: 'bill', name: 'Waiting for approval', color: 'orange' } },
      { name: 'Move a stage first', arguments: { company_id: 230, action: 'update', type: 'bill', slug: 'waiting_for_approval', position: 1 } },
    ],
    execute: async (args, context) => {
      const parsed = documentStagesInputSchema.parse(args);
      const companyUuid = await resolveCompanyUuid(parsed, context.userToken);
      const token = context.userToken;

      switch (parsed.action) {
        case 'list': {
          const response = await neonPanelRequest<{ data?: Array<{ type?: string }> }>({ token, path: stagesPath(companyUuid) });
          if (parsed.type && response && Array.isArray(response.data)) {
            return { ...response, data: response.data.filter((group) => group.type === parsed.type) };
          }
          return response;
        }
        case 'create':
          return neonPanelRequest({
            token,
            path: stagesPath(companyUuid),
            method: 'POST',
            body: { type: parsed.type, name: parsed.name, ...(parsed.color !== undefined ? { color: parsed.color } : {}) },
          });
        case 'update': {
          const body: Record<string, unknown> = {};
          if (parsed.name !== undefined) body.name = parsed.name;
          if (parsed.color !== undefined) body.color = parsed.color;
          if (parsed.position !== undefined) body.position = parsed.position;
          return neonPanelRequest({ token, path: stagesPath(companyUuid, parsed.type, parsed.slug), method: 'PUT', body });
        }
        case 'delete':
          await neonPanelRequest({ token, path: stagesPath(companyUuid, parsed.type, parsed.slug), method: 'DELETE' });
          return { deleted: true, type: parsed.type, slug: parsed.slug };
      }
    },
  });
}
