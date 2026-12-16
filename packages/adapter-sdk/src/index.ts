import type { JsonValue, AdapterV3Definition } from '@agent-tabset/protocol';

export {
  parseAdapterBundle,
  serializeAdapterBundle,
  MAX_ADAPTER_PACKAGE_BYTES,
  AdapterManifestSchema,
  AdapterManifestV1Schema,
  AdapterManifestV2Schema,
  AdapterManifestV3Schema,
  AdapterV3ToolSchema,
  matchAdapterRoute,
  AdapterOriginSchema,
  AdapterPathSchema,
  parseAdapterPath,
  applicableAdapterTools,
  adapterChanges,
  adapterDigests,
  adapterPermissionPatterns,
  JsonObjectSchema,
  JsonValueSchema,
  WebUrlSchema,
  AdapterPackageSchema,
  parse,
  safeParse,
} from '@agent-tabset/protocol';
export type {
  AdapterManifest,
  AdapterV3Tool,
  AdapterV3Definition,
  AdapterPackage,
  AdapterRisk,
  AdapterToolDeclaration,
} from '@agent-tabset/protocol';

export type AdapterTool = AdapterV3Definition & {
  execute: (
    arguments_: Record<string, JsonValue>,
    context: { signal: AbortSignal },
  ) => JsonValue | Promise<JsonValue>;
};
export interface AdapterContext {
  registerTool(tool: Pick<AdapterTool, 'name' | 'execute'>): void;
}
export type DefineTool = (tool: AdapterTool) => void;
