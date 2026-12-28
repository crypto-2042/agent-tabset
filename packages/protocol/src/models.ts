import { AdapterIdSchema, DigestSchema } from './adapter.js';
import {
  MAX_TASK_DESCRIPTION_LENGTH,
  MAX_TASK_PLAN_STEPS,
  MAX_TASK_PLAN_STEP_LENGTH,
  PAUSE_REASONS,
} from '@agent-tabset/domain';
import * as v from 'valibot';
import { ProtocolErrorSchema } from './errors.js';
import {
  ConnectionIdSchema,
  JsonObjectSchema,
  OriginSchema,
  RuntimeIdSchema,
  TaskIdSchema,
  TimestampSchema,
  TitleSchema,
  ToolIdSchema,
  WebUrlSchema,
} from './primitives.js';

export const CLIENT_TYPES = [
  'claude-code',
  'codex',
  'cursor',
  'dsh',
  'gemini',
  'antigravity',
  'windsurf',
  'copilot',
  'cline',
  'roo-code',
  'zed',
  'opencode',
  'codebuddy',
  'workbuddy',
  'zcode',
  'qoder',
  'aider',
  'amp',
  'kiro',
  'trae',
  'qwen',
  'augment',
  'jetbrains',
  'continue',
  'goose',
  'warp',
  'manus',
  'openclaw',
  'unknown',
] as const;
export type ClientType = (typeof CLIENT_TYPES)[number];

export function inferClientType(name: string | undefined): ClientType {
  const value = name?.toLowerCase() ?? '';
  if (!value) return 'unknown';
  if (/work[ _-]?buddy/.test(value)) return 'workbuddy';
  if (/code[ _-]?buddy/.test(value)) return 'codebuddy';
  if (/(?:^|[^a-z])z[ _-]?code(?:$|[^a-z])/.test(value)) return 'zcode';
  if (value.includes('qoder')) return 'qoder';
  if (/open[ _-]?code/.test(value)) return 'opencode';
  if (value.includes('antigravity')) return 'antigravity';
  if (value.includes('claude') || value.includes('anthropic'))
    return 'claude-code';
  if (
    value.includes('codex') ||
    value.includes('openai') ||
    value.includes('chatgpt')
  )
    return 'codex';
  if (value.includes('cursor')) return 'cursor';
  if (value.includes('dsh') || value.includes('deepseek')) return 'dsh';
  if (value.includes('gemini')) return 'gemini';
  if (value.includes('windsurf') || value.includes('codeium'))
    return 'windsurf';
  if (
    value.includes('copilot') ||
    value.includes('vscode') ||
    value.includes('visual studio code')
  )
    return 'copilot';
  if (
    value.includes('roo-code') ||
    value.includes('roo code') ||
    value.includes('roocode')
  )
    return 'roo-code';
  if (value.includes('cline')) return 'cline';
  if (/(?:^|[^a-z])zed(?:$|[^a-z])/.test(value)) return 'zed';
  if (value.includes('aider')) return 'aider';
  if (
    value.includes('ampcode') ||
    value.includes('sourcegraph') ||
    /(?:^|[^a-z])amp(?:$|[^a-z])/.test(value)
  )
    return 'amp';
  if (value.includes('kiro')) return 'kiro';
  if (/(?:^|[^a-z])trae(?:$|[^a-z])/.test(value)) return 'trae';
  if (value.includes('qwen') || value.includes('tongyi')) return 'qwen';
  if (value.includes('augment')) return 'augment';
  if (
    value.includes('jetbrains') ||
    value.includes('junie') ||
    value.includes('intellij') ||
    value.includes('webstorm') ||
    value.includes('pycharm') ||
    value.includes('goland')
  )
    return 'jetbrains';
  if (/(?:^|[^a-z])continue(?:$|[^a-z])/.test(value)) return 'continue';
  if (/(?:^|[^a-z])goose(?:$|[^a-z])/.test(value)) return 'goose';
  if (/(?:^|[^a-z])warp(?:$|[^a-z])/.test(value)) return 'warp';
  if (/(?:^|[^a-z])manus(?:$|[^a-z])/.test(value)) return 'manus';
  if (
    value.includes('openclaw') ||
    value.includes('clawd') ||
    value.includes('moltbot')
  )
    return 'openclaw';
  return 'unknown';
}

export const ClientIdentitySchema = v.strictObject({
  type: v.picklist(CLIENT_TYPES),
  name: v.exactOptional(TitleSchema),
  version: v.exactOptional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
});
export const TaskStateSchema = v.variant('status', [
  v.strictObject({ status: v.literal('CREATED') }),
  v.strictObject({ status: v.literal('RUNNING') }),
  v.strictObject({
    status: v.literal('PAUSED'),
    reason: v.picklist(PAUSE_REASONS),
  }),
  v.strictObject({ status: v.literal('COMPLETED') }),
  v.strictObject({ status: v.literal('FAILED'), error: ProtocolErrorSchema }),
]);
export const TaskNextStepSchema = v.pipe(
  v.string(),
  v.check((value) => {
    const length = value.trim().length;
    return length >= 1 && length <= 200;
  }),
);
export const TaskSummarySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(500),
  v.check((value) => value.trim().length > 0),
);
export const TaskSchema = v.strictObject({
  id: TaskIdSchema,
  title: TitleSchema,
  // Optional human-facing context supplied by the agent. The UI shows these in the
  // normal task view; they are not part of lifecycle or authorization.
  description: v.exactOptional(
    v.pipe(v.string(), v.maxLength(MAX_TASK_DESCRIPTION_LENGTH)),
  ),
  plan: v.exactOptional(
    v.pipe(
      v.array(
        v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(MAX_TASK_PLAN_STEP_LENGTH),
          v.check((value) => value.trim().length > 0),
        ),
      ),
      v.maxLength(MAX_TASK_PLAN_STEPS),
    ),
  ),
  nextStep: v.exactOptional(TaskNextStepSchema),
  summary: v.exactOptional(TaskSummarySchema),
  owner: v.strictObject({
    connectionId: ConnectionIdSchema,
    client: ClientIdentitySchema,
  }),
  state: TaskStateSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export const TaskTabSchema = v.strictObject({
  taskId: TaskIdSchema,
  tabId: RuntimeIdSchema,
  url: v.exactOptional(WebUrlSchema),
  title: v.exactOptional(v.pipe(v.string(), v.maxLength(200))),
});
const toolEntries = {
  documentId: v.exactOptional(
    v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  ),
  id: ToolIdSchema,
  taskId: TaskIdSchema,
  tabId: RuntimeIdSchema,
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  description: v.exactOptional(v.pipe(v.string(), v.maxLength(4096))),
  origin: OriginSchema,
  title: v.exactOptional(v.pipe(v.string(), v.maxLength(4096))),
  outputSchema: v.exactOptional(JsonObjectSchema),
  inputSchema: JsonObjectSchema,
  annotations: v.exactOptional(
    v.strictObject({
      debugging: v.exactOptional(v.boolean()),
      readOnlyHint: v.exactOptional(v.boolean()),
      consequentialHint: v.exactOptional(v.boolean()),
      untrustedContentHint: v.exactOptional(v.boolean()),
    }),
  ),
  discoveredAt: TimestampSchema,
};
export const ToolDescriptorSchema = v.variant('source', [
  v.strictObject({ ...toolEntries, source: v.literal('native') }),
  v.strictObject({
    ...toolEntries,
    source: v.literal('adapter'),
    adapterId: AdapterIdSchema,
    adapterRevision: v.pipe(v.string(), v.uuid()),
    packageDigest: DigestSchema,
  }),
]);
export type ClientIdentity = v.InferOutput<typeof ClientIdentitySchema>;
export type TaskStateDto = v.InferOutput<typeof TaskStateSchema>;
export type TaskDto = v.InferOutput<typeof TaskSchema>;
export type TaskTabDto = v.InferOutput<typeof TaskTabSchema>;
export type ToolDescriptor = v.InferOutput<typeof ToolDescriptorSchema>;

export function toolRisk(
  tool: Pick<ToolDescriptor, 'annotations'>,
): 'READ' | 'WRITE' | 'CONSEQUENTIAL' {
  return tool.annotations?.consequentialHint
    ? 'CONSEQUENTIAL'
    : tool.annotations?.readOnlyHint === true
      ? 'READ'
      : 'WRITE';
}
