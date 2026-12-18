import type { JsonSchema } from '@valibot/to-json-schema';
import { toJsonSchema } from '@valibot/to-json-schema';
import { operationSchemas } from './rpc.js';
import { TaskIdSchema, ToolIdSchema, JsonObjectSchema } from './primitives.js';

// Ordered for model ergonomics: the acquisition/call path comes first, then
// lifecycle and tab controls. The list is also the tools/list order.
export const MCP_METHODS = [
  'browser_task_create',
  'browser_tab_open',
  'browser_webmcp_discover',
  'browser_webmcp_call',
  'browser_task_set_next_step',
  'browser_task_get',
  'browser_task_list',
  'browser_adapter_list',
  'browser_task_pause',
  'browser_task_resume',
  'browser_task_complete',
  'browser_tab_list',
  'browser_tab_focus',
  'browser_tab_close',
] as const;
export type McpMethod = (typeof MCP_METHODS)[number];
const schemaCache = new Map<McpMethod, JsonSchema & { type: 'object' }>();

export function mcpInputSchema(
  method: McpMethod,
): JsonSchema & { type: 'object' } {
  const cached = schemaCache.get(method);
  if (cached) return cached;
  const schema = toJsonSchema(operationSchemas[method].params, {
    typeMode: 'input',
    ignoreActions: ['check'],
    overrideSchema: ({ valibotSchema }) => {
      if (valibotSchema === TaskIdSchema)
        return { type: 'string', format: 'uuid' };
      if (valibotSchema === ToolIdSchema)
        return {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          pattern: '^[a-zA-Z0-9._:-]+$',
        };
      if (valibotSchema === JsonObjectSchema)
        return { type: 'object', additionalProperties: true };
      return undefined;
    },
  });
  if (schema.type !== 'object') throw new Error('MCP input must be an object.');
  const normalized = { ...schema, type: 'object' as const };
  schemaCache.set(method, normalized);
  return normalized;
}
