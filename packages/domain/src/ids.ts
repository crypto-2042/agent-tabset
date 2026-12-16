type Id<Name extends string> = string & { readonly __agentTabsetId: Name };

export type TaskId = Id<'TaskId'>;
export type ConnectionId = Id<'ConnectionId'>;
export type RequestId = Id<'RequestId'>;
export type ToolId = Id<'ToolId'>;
export type TraceId = Id<'TraceId'>;
export type AdapterId = Id<'AdapterId'>;

function isUuid(value: unknown, versions: readonly string[] = ['4']): boolean {
  return (
    typeof value === 'string' &&
    value.length === 36 &&
    versions.includes(value[14] ?? '') &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}

export function isTaskId(value: unknown): value is TaskId {
  return isUuid(value);
}
export function isConnectionId(value: unknown): value is ConnectionId {
  return isUuid(value, ['4', '8']);
}
export function isRequestId(value: unknown): value is RequestId {
  return isUuid(value);
}
export function isToolId(value: unknown): value is ToolId {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[^a-zA-Z0-9._:-]/.test(value)
  );
}

export function isTraceId(value: unknown): value is TraceId {
  return isUuid(value);
}

export function isAdapterId(value: unknown): value is AdapterId {
  return (
    typeof value === 'string' &&
    value.length <= 100 &&
    value.trim() === value &&
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value)
  );
}

export type GatewayId = Id<'GatewayId'>;
export function isGatewayId(value: unknown): value is GatewayId {
  return isUuid(value);
}

// A staged marketplace download and the review bound to it. Both are worker-generated
// UUIDs, so a page can neither choose nor predict the handle it receives.
export type OfferId = Id<'OfferId'>;
export function isOfferId(value: unknown): value is OfferId {
  return isUuid(value);
}

export type AdapterReviewId = Id<'AdapterReviewId'>;
export function isAdapterReviewId(value: unknown): value is AdapterReviewId {
  return isUuid(value);
}
