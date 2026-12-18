import { AdapterIdSchema, AdapterRiskSchema } from './adapter.js';
import * as v from 'valibot';
import {
  TraceIdSchema,
  ConnectionIdSchema,
  OriginSchema,
  RuntimeIdSchema,
  TaskIdSchema,
  TimestampSchema,
  TitleSchema,
  ToolIdSchema,
} from './primitives.js';
import type { JsonValue } from './primitives.js';
import { ErrorCodeSchema } from './errors.js';
import { DiscoveryReasonSchema } from './rpc.js';
export const MAX_TRACE_EVENTS = 200;
export const MAX_ACTIVITY_PAGE_ITEMS = 50;
export const MAX_TRACE_ARG_ENTRIES = 6;
export const MAX_TRACE_ARG_KEY_LENGTH = 64;
export const MAX_TRACE_ARG_VALUE_LENGTH = 80;

export const TraceArgEntrySchema = v.strictObject({
  key: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(MAX_TRACE_ARG_KEY_LENGTH),
  ),
  value: v.pipe(v.string(), v.maxLength(MAX_TRACE_ARG_VALUE_LENGTH)),
});
export type TraceArgEntry = v.InferOutput<typeof TraceArgEntrySchema>;

const SENSITIVE_KEY_WORD =
  /^(?:password|passwd|pass|secret|token|auth|authorization|cookie|cookies|credential|credentials|apikey|bearer|jwt|private|cvv|cvc|ssn|pin|seed|mnemonic|passphrase|session)$/;
const SENSITIVE_KEY_PHRASE =
  /\b(?:api key|private key|access key|secret key|session id|auth key|client secret)\b/;
function isSensitiveArgKey(key: string): boolean {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .toLowerCase();
  if (!spaced) return false;
  if (SENSITIVE_KEY_PHRASE.test(spaced)) return true;
  return spaced.split(' ').some((word) => SENSITIVE_KEY_WORD.test(word));
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 1)}…`;
}

// Persist input shape only. Tool schemas and argument names cannot establish
// that a caller-supplied value is safe to store.
function describeArgument(value: JsonValue): string {
  if (value === null) return '[null]';
  if (Array.isArray(value)) return '[array]';
  return `[${typeof value}]`;
}

export function summarizeTraceArguments(
  args: { [key: string]: JsonValue } | undefined,
): TraceArgEntry[] {
  if (!args) return [];
  const keys = Object.keys(args).filter((key) => key.trim().length > 0);
  if (!keys.length) return [];
  const limit =
    keys.length > MAX_TRACE_ARG_ENTRIES
      ? MAX_TRACE_ARG_ENTRIES - 1
      : MAX_TRACE_ARG_ENTRIES;
  const entries: TraceArgEntry[] = keys.slice(0, limit).map((rawKey) => {
    const key = truncateText(rawKey.trim(), MAX_TRACE_ARG_KEY_LENGTH);
    const value = isSensitiveArgKey(rawKey)
      ? '[redacted]'
      : describeArgument(args[rawKey] ?? null);
    return { key, value };
  });
  if (keys.length > MAX_TRACE_ARG_ENTRIES) {
    entries.push({
      key: '…',
      value: `+${keys.length - limit} more`,
    });
  }
  return entries;
}

// Page exceptions can contain credentials and page data. Keep only closed categories.
const ExceptionSchema = v.picklist([
  'Error',
  'TypeError',
  'ReferenceError',
  'SyntaxError',
  'RangeError',
  'AbortError',
  'TimeoutError',
  'SecurityError',
  'NotAllowedError',
  'Unknown',
]);
export const PageFaultSchema = v.strictObject({
  stage: v.picklist(['adapter_init', 'native_lookup', 'callback']),
  exception: v.fallback(ExceptionSchema, 'Unknown'),
});
const CallFailureSchema = v.strictObject({
  stage: v.union([
    PageFaultSchema.entries.stage,
    v.picklist([
      'activation',
      'provider_check',
      'script',
      'decode',
      'output',
      'recheck',
    ]),
  ]),
  reason: v.union([ErrorCodeSchema, v.literal('OUTPUT_SCHEMA_MISMATCH')]),
  exception: v.exactOptional(ExceptionSchema),
  tabActive: v.exactOptional(v.boolean()),
});
export type CallFailure = v.InferOutput<typeof CallFailureSchema>;

export const TraceEventSchema = v.strictObject({
  id: TraceIdSchema,
  timestamp: TimestampSchema,
  type: v.picklist([
    'TASK_CREATED',
    'TASK_STATUS_CHANGED',
    'TAB_OPENED',
    'TAB_CLOSED',
    'TAB_DETACHED',
    'ADAPTER_INSTALLED',
    'ADAPTER_UPDATED',
    'ADAPTER_ENABLED',
    'ADAPTER_DISABLED',
    'ADAPTER_REMOVED',
    'TOOLS_DISCOVERED',
    'TOOL_DISCOVERY_FAILED',
    'TOOL_CALL_STARTED',
    'TOOL_CALL_COMPLETED',
    'TOOL_CALL_FAILED',
    'TRANSPORT_CONNECTED',
    'TRANSPORT_ERROR',
  ]),
  taskId: v.exactOptional(TaskIdSchema),
  tabId: v.exactOptional(RuntimeIdSchema),
  toolId: v.exactOptional(ToolIdSchema),
  callId: v.exactOptional(TraceIdSchema),
  toolName: v.exactOptional(
    v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  ),
  origin: v.exactOptional(OriginSchema),
  pageTitle: v.exactOptional(TitleSchema),
  toolCount: v.exactOptional(
    v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1000)),
  ),
  status: v.exactOptional(
    v.picklist(['CREATED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED']),
  ),
  argEntries: v.exactOptional(
    v.pipe(v.array(TraceArgEntrySchema), v.maxLength(MAX_TRACE_ARG_ENTRIES)),
  ),
  code: v.exactOptional(ErrorCodeSchema),
  failure: v.exactOptional(CallFailureSchema),
  discoveryReason: v.exactOptional(DiscoveryReasonSchema),
  navigationPending: v.exactOptional(v.literal(true)),
  actor: v.exactOptional(v.picklist(['agent', 'user', 'runtime'])),
  connectionId: v.exactOptional(ConnectionIdSchema),
  adapterId: v.exactOptional(AdapterIdSchema),
  risk: v.exactOptional(AdapterRiskSchema),
  providerMs: v.exactOptional(RuntimeIdSchema),
  tabWaitMs: v.exactOptional(RuntimeIdSchema),
  durationMs: v.exactOptional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(Number.MAX_SAFE_INTEGER),
    ),
  ),
});
export const TraceListSchema = v.pipe(
  v.array(TraceEventSchema),
  v.maxLength(MAX_TRACE_EVENTS),
);
export type TraceEvent = v.InferOutput<typeof TraceEventSchema>;

export const PAGE_BYTES = 64 * 1024;
export const PAGE_TTL_MS = 60_000;
export const CursorSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(1024),
  v.regex(/^[A-Za-z0-9_=-]+\.[a-f0-9]{64}$/),
);
export const ReadCursorPayloadSchema = v.strictObject({
  scope: v.string(),
  revision: v.string(),
  offset: v.pipe(v.number(), v.integer(), v.minValue(1)),
  expiresAt: v.number(),
});
