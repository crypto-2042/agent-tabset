import * as v from 'valibot';
import {
  MAX_TASK_TITLE_LENGTH,
  isTraceId,
  isTaskId,
  isConnectionId,
  isRequestId,
  isToolId,
} from '@agent-tabset/domain';
import type {
  TraceId,
  TaskId,
  ConnectionId,
  RequestId,
  ToolId,
} from '@agent-tabset/domain';

export const TraceIdSchema = v.custom<TraceId>(isTraceId);
export const TaskIdSchema = v.custom<TaskId>(isTaskId);
export const ConnectionIdSchema = v.custom<ConnectionId>(isConnectionId);
export const RequestIdSchema = v.custom<RequestId>(isRequestId);
export const ToolIdSchema = v.custom<ToolId>(isToolId);
export const RuntimeIdSchema = v.pipe(
  v.number(),
  v.safeInteger(),
  v.minValue(0),
);
export const TimestampSchema = RuntimeIdSchema;
export const TitleSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(MAX_TASK_TITLE_LENGTH),
  v.check((value) => value.trim().length > 0),
);
export const WebUrlSchema = v.pipe(
  v.string(),
  v.maxLength(2048),
  v.check((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }),
);
export const OriginSchema = v.pipe(
  WebUrlSchema,
  v.check((value) => {
    try {
      return new URL(value).origin === value;
    } catch {
      return false;
    }
  }),
);
export const NonceSchema = v.pipe(
  v.string(),
  v.length(64),
  v.regex(/^[0-9a-f]{64}$/),
);

// Standard JSON algebra, not a separately maintained wire DTO.
export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export const MAX_JSON_DEPTH = 32;
export const MAX_JSON_NODES = 10_000;

function isJsonValue(input: unknown): input is JsonValue {
  let remaining = MAX_JSON_NODES;
  function visit(value: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > MAX_JSON_DEPTH) return false;
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean'
    )
      return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value !== 'object') return false;
    if (Array.isArray(value)) {
      // Reject holes, accessors, and properties JSON serialization would lose.
      if (
        value.length > remaining ||
        Reflect.ownKeys(value).length !== value.length + 1
      )
        return false;
      for (let index = 0; index < value.length; index++) {
        const property = Object.getOwnPropertyDescriptor(value, index);
        if (
          !property ||
          !('value' in property) ||
          !visit(property.value, depth + 1)
        )
          return false;
      }
      return true;
    }
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    )
      return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length > remaining) return false;
    return keys.every((key) => {
      const property = Object.getOwnPropertyDescriptor(value, key);
      return (
        typeof key === 'string' &&
        property?.enumerable === true &&
        'value' in property &&
        visit(property.value, depth + 1)
      );
    });
  }
  return visit(input, 0);
}

export const JsonValueSchema = v.custom<JsonValue>(
  isJsonValue,
  'Expected bounded JSON data.',
);
export const JsonObjectSchema = v.custom<{ [key: string]: JsonValue }>(
  (value) =>
    isJsonValue(value) &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value),
);

export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`)
    .join(',')}}`;
}
