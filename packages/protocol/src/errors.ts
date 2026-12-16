import { TaskIdSchema, RuntimeIdSchema, OriginSchema } from './primitives.js';
import * as v from 'valibot';

export const ERROR_MESSAGES = {
  CURSOR_INVALID:
    'The read cursor expired or its scope or data changed. Restart from the first page.',
  ADAPTER_INTEGRITY_FAILED:
    'The installed adapter failed integrity verification. Remove it and review a fresh copy.',
  ADAPTER_NOT_AVAILABLE:
    'The adapter is disabled, removed, or no longer matches this document.',
  USER_SCRIPTS_UNAVAILABLE:
    'Enable Allow User Scripts in the extension details, then retry.',
  ADAPTER_ALREADY_INSTALLED:
    'Remove the installed adapter before reviewing a replacement.',
  GATEWAY_DISCOVERY_FAILED:
    'No local Gateway answered on port 17890. Start your MCP client first, then try connecting again.',
  GATEWAY_EXTENSION_MISMATCH:
    'That Gateway is bound to a different extension ID. Run `agent-tabset rebind` (no MCP client restart needed), then click Connect local Gateway again.',
  PAIRING_OFFER_EXPIRED:
    'The pairing offer expired or was already used. Click Connect local Gateway again.',
  ADAPTER_OFFER_REJECTED:
    'The adapter offer was refused. Only a page this extension allows may offer a package, and the package must be fetched from its HTTPS URL.',
  ADAPTER_OFFER_BUSY:
    'An adapter offer is already pending. Review or dismiss it in the Side Panel.',
  ADAPTER_OFFER_RATE_LIMITED: 'Wait before sending another adapter offer.',
  ADAPTER_OFFER_EXPIRED:
    'The adapter offer expired or changed. Send it again and review it in the Side Panel.',
  STORAGE_LIMIT:
    'Stored task or workspace capacity has been reached. Ask the user to review retained data; waiting will not free this capacity.',
  RESPONSE_TOO_LARGE:
    'The result exceeds the transport limit. The operation may have executed; do not retry automatically.',
  RESOURCE_LIMIT:
    'Too many pending operations. Wait for current work before retrying.',
  OUTCOME_UNKNOWN:
    'The tool may have run. Verify the result with a read-only tool before taking further action. Do not replay the call.',
  REQUEST_CANCELLED: 'The request was cancelled.',
  REQUEST_TIMEOUT: 'The request timed out.',
  INVALID_HANDSHAKE: 'The bridge handshake is invalid.',
  TASK_NOT_RUNNING: 'The task is not running.',
  TASK_FAILED: 'The task has failed.',
  TASK_NOT_FOUND: 'The task was not found.',
  TASK_NOT_OWNED: 'The task does not belong to this connection.',
  TASK_PAUSED: 'The task is paused.',
  INVALID_TASK_TRANSITION: 'The task cannot make this state transition.',
  REVIEW_CHANGED: 'The reviewed state changed. Review the current state again.',
  TASK_COMPLETED: 'The task is completed.',
  TAB_NOT_FOUND: 'The tab was not found.',
  TAB_NOT_OWNED: 'The tab does not belong to this task.',
  HOST_PERMISSION_REQUIRED: 'Host permission is required.',
  WEBMCP_UNAVAILABLE: 'WebMCP is unavailable in this document.',
  WEBMCP_TOOL_NOT_FOUND: 'The WebMCP tool was not found.',
  WEBMCP_EXECUTION_FAILED:
    'The WebMCP tool could not be executed in the current document.',
  GATEWAY_NOT_FOUND: 'The paired Gateway was not found.',
  GATEWAY_REVIEW_REQUIRED:
    'Pair this Gateway in AgentTabset Settings (Connect local Gateway) before calling browser tools.',
  GATEWAY_DISCONNECTED: 'The gateway is disconnected.',
  UNSUPPORTED_URL: 'The URL is not supported.',
  INVALID_ARGUMENT: 'The request is invalid.',
  INTERNAL_ERROR: 'An internal error occurred.',
} as const;

export const ErrorCodeSchema = v.custom<keyof typeof ERROR_MESSAGES>(
  (value) => typeof value === 'string' && Object.hasOwn(ERROR_MESSAGES, value),
);
export type ErrorCode = v.InferOutput<typeof ErrorCodeSchema>;
export const RecoveryActionSchema = v.picklist([
  'INSPECT_ERROR',
  'WAIT_FOR_USER',
  'DO_NOT_RETRY',
  'GRANT_SITE_ACCESS',
  'WAIT_AND_RETRY',
  'CHECK_CONNECTION',
  'REDISCOVER_TOOLS',
  'INSPECT_TASK',
  'USER_REVIEW_CAPACITY',
]);
export type RecoveryAction = v.InferOutput<typeof RecoveryActionSchema>;
export const ErrorContextSchema = v.strictObject({
  taskId: TaskIdSchema,
  tabId: v.exactOptional(RuntimeIdSchema),
  origin: v.exactOptional(OriginSchema),
});
export type ErrorContext = v.InferOutput<typeof ErrorContextSchema>;
const recovery: Partial<Record<ErrorCode, RecoveryAction>> = {
  HOST_PERMISSION_REQUIRED: 'GRANT_SITE_ACCESS',
  TASK_PAUSED: 'INSPECT_TASK',
  GATEWAY_DISCONNECTED: 'CHECK_CONNECTION',
  GATEWAY_REVIEW_REQUIRED: 'WAIT_FOR_USER',
  RESOURCE_LIMIT: 'WAIT_AND_RETRY',
  STORAGE_LIMIT: 'USER_REVIEW_CAPACITY',
  RESPONSE_TOO_LARGE: 'DO_NOT_RETRY',
  OUTCOME_UNKNOWN: 'DO_NOT_RETRY',
  REQUEST_TIMEOUT: 'DO_NOT_RETRY',
  REQUEST_CANCELLED: 'DO_NOT_RETRY',
  WEBMCP_TOOL_NOT_FOUND: 'REDISCOVER_TOOLS',
};
export const ProtocolErrorSchema = v.pipe(
  v.strictObject({
    code: ErrorCodeSchema,
    message: v.string(),
    nextAction: v.exactOptional(RecoveryActionSchema),
    context: v.exactOptional(ErrorContextSchema),
  }),
  v.check(
    (error) =>
      error.message === ERROR_MESSAGES[error.code] &&
      (error.nextAction === undefined ||
        error.nextAction === (recovery[error.code] ?? 'INSPECT_ERROR')),
  ),
);
export type ProtocolError = v.InferOutput<typeof ProtocolErrorSchema>;

export function protocolError(code: ErrorCode): ProtocolError {
  return {
    code,
    message: ERROR_MESSAGES[code],
    nextAction: recovery[code] ?? 'INSPECT_ERROR',
  };
}
