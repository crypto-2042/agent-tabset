import type { DiscoveryReason, ProtocolError } from '@agent-tabset/protocol';
import { t } from './i18n.js';
const guidance: Record<DiscoveryReason, Parameters<typeof t>[0]> = {
  ADAPTER_ALREADY_INSTALLED:
    'This adapter is already installed. Review it in Settings.',
  ADAPTER_OFFER_REJECTED:
    'The package could not be verified. Check the marketplace source.',
  ADAPTER_OFFER_BUSY: 'Finish or dismiss the pending adapter review first.',
  ADAPTER_OFFER_RATE_LIMITED:
    'Wait a moment before requesting another adapter.',
  ADAPTER_OFFER_EXPIRED:
    'This offer expired. Request a fresh copy from the marketplace.',
  OUTCOME_UNKNOWN:
    'The action may have succeeded. Check the page before doing anything else. Do not submit again.',
  RESPONSE_TOO_LARGE:
    'The action may have succeeded. Check the page before doing anything else. Do not submit again.',
  REQUEST_TIMEOUT:
    'The page took too long to respond. Check whether the action took effect before continuing.',
  REQUEST_CANCELLED:
    'The request was cancelled. Check the page for changes before continuing.',
  HOST_PERMISSION_REQUIRED:
    'Review site access on the task card or in Settings. Only allow sites you trust.',
  WEBMCP_TOOL_NOT_FOUND:
    'The page changed. Ask your assistant to check its tools again.',
  WEBMCP_EXECUTION_FAILED:
    'The page could not complete the request. Check the result before continuing.',
  WEBMCP_UNAVAILABLE: 'Check Settings for an adapter that supports this site.',
  UNSUPPORTED_SITE: 'Check Settings for an adapter that supports this site.',
  NO_TOOLS: 'Check Settings for an adapter that supports this site.',
  ADAPTER_DISABLED:
    'Check that the adapter is enabled and supports this page in Settings.',
  ADAPTER_NOT_AVAILABLE:
    'Check that the adapter is enabled and supports this page in Settings.',
  USER_SCRIPTS_UNAVAILABLE:
    'Open Chrome extension details and enable Allow User Scripts.',
  ADAPTER_INTEGRITY_FAILED:
    'An adapter failed verification. Remove it in Settings and review a trusted copy.',
  GATEWAY_DISCONNECTED:
    'Open your AI assistant and run diagnostics in Gateway settings.',
  INVALID_HANDSHAKE:
    'Open your AI assistant and run diagnostics in Gateway settings.',
  GATEWAY_NOT_FOUND:
    'Open Gateway settings and connect your AI assistant again.',
  GATEWAY_REVIEW_REQUIRED:
    'Open Gateway settings and connect your AI assistant again.',
  PAIRING_OFFER_EXPIRED:
    'Open Gateway settings and connect your AI assistant again.',
  GATEWAY_DISCOVERY_FAILED:
    'No local Gateway found. Start your AI assistant, ask it to run browser_status, then connect again.',
  GATEWAY_EXTENSION_MISMATCH:
    'The assistant is paired with another extension. Run agent-tabset rebind, then connect again.',
  TASK_NOT_OWNED: 'Continue in the original assistant conversation.',
  TASK_PAUSED: 'Resume the task with an open page before continuing.',
  TASK_NOT_RUNNING: 'Resume the task with an open page before continuing.',
  TASK_NOT_FOUND:
    'This task is no longer available. Ask your assistant to start a new task.',
  TASK_FAILED:
    'This task is no longer available. Ask your assistant to start a new task.',
  TASK_COMPLETED: 'Ask the original assistant to continue this finished task.',
  INVALID_TASK_TRANSITION:
    'This action is unavailable. Check the task status and its open pages.',
  TAB_NOT_OWNED:
    'The page was closed or moved. Ask your assistant to check the task pages.',
  TAB_NOT_FOUND:
    'The page was closed or moved. Ask your assistant to check the task pages.',
  RESOURCE_LIMIT: 'Several actions are in progress. Wait for them to finish.',
  STORAGE_LIMIT: 'Open Finished and manage history to free up space.',
  INTERNAL_ERROR:
    'Something went wrong. Check the current state and run Gateway diagnostics.',
  REVIEW_CHANGED:
    'The information changed. Refresh and review it before continuing.',
  CURSOR_INVALID:
    'The information changed. Refresh and review it before continuing.',
  UNSUPPORTED_URL: 'Open an HTTP or HTTPS web page.',
  INVALID_ARGUMENT: 'Check the information you entered and the current page.',
};
export function recoveryHint(code: DiscoveryReason) {
  return t(guidance[code]);
}
export function userError(error: ProtocolError, debug = false) {
  return debug
    ? error.message + ' (' + error.code + ')'
    : recoveryHint(error.code);
}
