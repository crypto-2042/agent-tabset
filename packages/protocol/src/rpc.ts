import { PROTOCOL_VERSION } from './version.js';
import {
  MAX_TASK_DESCRIPTION_LENGTH,
  MAX_TASK_PLAN_STEPS,
  MAX_TASK_PLAN_STEP_LENGTH,
} from '@agent-tabset/domain';
import * as v from 'valibot';
import { MAX_INSTALLED_ADAPTERS } from './adapter-store.js';
import { AdapterIdSchema, MAX_ADAPTER_MATCHES } from './adapter-package.js';
import { ErrorCodeSchema, ProtocolErrorSchema } from './errors.js';
import {
  ClientIdentitySchema,
  TaskSchema,
  TaskNextStepSchema,
  TaskSummarySchema,
  TaskTabSchema,
  ToolDescriptorSchema,
} from './models.js';
import {
  TimestampSchema,
  ConnectionIdSchema,
  JsonObjectSchema,
  JsonValueSchema,
  NonceSchema,
  RequestIdSchema,
  RuntimeIdSchema,
  TaskIdSchema,
  TitleSchema,
  ToolIdSchema,
  WebUrlSchema,
} from './primitives.js';

export { PROTOCOL_VERSION } from './version.js';
export const MAX_ADAPTER_SUMMARY_LENGTH = 200;
export const MAX_RPC_BYTES = 512 * 1024;
export const MAX_LIST_ITEMS = 1000;

const discoveryDetail = {
  detail: v.exactOptional(v.picklist(['compact', 'full'])),
};
export const TaskCreateParamsSchema = v.strictObject({
  ...discoveryDetail,
  title: TitleSchema,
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
  // One-call workspace creation: the Gateway composes create + tab_open + discover
  // when a URL is present. The extension still receives the plain create request.
  url: v.exactOptional(WebUrlSchema),
  discover: v.exactOptional(v.boolean()),
});
export const TaskGetParamsSchema = v.strictObject({ taskId: TaskIdSchema });
export const TaskSetNextStepParamsSchema = v.strictObject({
  taskId: TaskIdSchema,
  nextStep: v.nullable(TaskNextStepSchema),
});
export const TaskListParamsSchema = v.strictObject({});
export const TabOpenParamsSchema = v.strictObject({
  ...discoveryDetail,
  taskId: TaskIdSchema,
  url: WebUrlSchema,
  // Auto-discovers tools by default; pass discover:false to skip discovery.
  discover: v.exactOptional(v.boolean()),
});
export const TabListParamsSchema = TaskGetParamsSchema;
export const WebMcpDiscoverParamsSchema = v.strictObject({
  ...discoveryDetail,
  name: v.exactOptional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  taskId: TaskIdSchema,
  tabId: RuntimeIdSchema,
});
export const WebMcpCallParamsSchema = v.strictObject({
  taskId: TaskIdSchema,
  tabId: RuntimeIdSchema,
  toolId: ToolIdSchema,
  arguments: JsonObjectSchema,
});
export const HelloParamsSchema = v.strictObject({
  proof: NonceSchema,
  nonce: NonceSchema,
  client: ClientIdentitySchema,
});
export const HelloResultSchema = v.strictObject({
  proof: NonceSchema,
  nonce: NonceSchema,
  extensionId: v.pipe(v.string(), v.length(32), v.regex(/^[a-p]{32}$/)),
  extensionVersion: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  capabilities: v.strictObject({
    tasks: v.literal(true),
    webmcp: v.boolean(),
    adapters: v.boolean(),
    approvals: v.exactOptional(v.boolean()),
  }),
});
export const TaskResultSchema = v.strictObject({
  task: TaskSchema,
});
export const TaskListResultSchema = v.strictObject({
  tasks: v.pipe(v.array(TaskSchema), v.maxLength(MAX_LIST_ITEMS)),
});
export const TabResultSchema = v.strictObject({ tab: TaskTabSchema });
export const TabListResultSchema = v.strictObject({
  tabs: v.pipe(v.array(TaskTabSchema), v.maxLength(MAX_LIST_ITEMS)),
});
// Why a successful discovery produced no tools. Protocol error codes cover hard
// failures (HOST_PERMISSION_REQUIRED, USER_SCRIPTS_UNAVAILABLE); these three describe a
// page that was inspected but exposed nothing:
// - UNSUPPORTED_SITE: no native WebMCP context and no matching Adapter
// - ADAPTER_DISABLED: an Adapter matches the URL but the user disabled it
// - NO_TOOLS: the page (or an enabled Adapter) was inspected and registered nothing
export const DiscoveryReasonSchema = v.union([
  ErrorCodeSchema,
  v.picklist(['NO_TOOLS', 'UNSUPPORTED_SITE', 'ADAPTER_DISABLED']),
]);
export type DiscoveryReason = v.InferOutput<typeof DiscoveryReasonSchema>;
const ProviderIssueSchema = v.strictObject({
  source: v.picklist(['native', 'adapter']),
  adapterId: v.exactOptional(AdapterIdSchema),
  code: ErrorCodeSchema,
});
export type ProviderIssue = v.InferOutput<typeof ProviderIssueSchema>;
export const ToolListResultSchema = v.strictObject({
  issues: v.exactOptional(
    v.pipe(v.array(ProviderIssueSchema), v.maxLength(10)),
  ),
  tools: v.pipe(v.array(ToolDescriptorSchema), v.maxLength(MAX_LIST_ITEMS)),
  reason: v.exactOptional(DiscoveryReasonSchema),
});
// Composite discovery summary used by the Gateway's one-call create/open fast path.
export const DiscoverySummarySchema = ToolListResultSchema;
export type DiscoverySummary = v.InferOutput<typeof DiscoverySummarySchema>;
// Gateway-composed fast-path results. The extension bridge still returns the plain
// TaskResult/TabResult shapes; these describe what an MCP client receives when it uses
// task_create with a URL or tab_open with discover:true.
export const TaskCreateResultSchema = v.strictObject({
  task: TaskSchema,
  tab: v.exactOptional(TaskTabSchema),
  discovery: v.exactOptional(DiscoverySummarySchema),
});
export const TabOpenResultSchema = v.strictObject({
  tab: TaskTabSchema,
  discovery: v.exactOptional(DiscoverySummarySchema),
});
export const ProviderCallResultSchema = v.variant('status', [
  v.strictObject({ status: v.literal('completed'), value: JsonValueSchema }),
  v.strictObject({ status: v.literal('navigation_triggered') }),
]);

export type ProviderCallResult = v.InferOutput<typeof ProviderCallResultSchema>;
export const ToolCallResultSchema = v.variant('status', [
  v.strictObject({
    status: v.literal('completed'),
    value: JsonValueSchema,
    openedTab: v.exactOptional(TaskTabSchema),
  }),
  v.strictObject({
    status: v.literal('navigation_triggered'),
    openedTab: v.exactOptional(TaskTabSchema),
  }),
]);

export const operationSchemas = {
  browser_tab_focus: {
    params: WebMcpDiscoverParamsSchema,
    result: v.strictObject({}),
  },
  browser_tab_close: {
    params: WebMcpDiscoverParamsSchema,
    result: v.strictObject({}),
  },
  'bridge.hello': { params: HelloParamsSchema, result: HelloResultSchema },
  browser_task_pause: { params: TaskGetParamsSchema, result: TaskResultSchema },
  browser_task_resume: {
    params: v.strictObject({
      taskId: TaskIdSchema,
      nextStep: v.exactOptional(TaskNextStepSchema),
    }),
    result: TaskResultSchema,
  },
  browser_task_complete: {
    params: v.strictObject({
      taskId: TaskIdSchema,
      summary: v.exactOptional(TaskSummarySchema),
    }),
    result: TaskResultSchema,
  },
  browser_task_create: {
    params: TaskCreateParamsSchema,
    result: TaskResultSchema,
  },
  browser_task_set_next_step: {
    params: TaskSetNextStepParamsSchema,
    result: TaskResultSchema,
  },
  browser_task_get: { params: TaskGetParamsSchema, result: TaskResultSchema },
  browser_adapter_list: {
    params: v.strictObject({}),
    result: v.strictObject({
      adapters: v.pipe(
        v.array(
          v.strictObject({
            domain: v.pipe(
              v.string(),
              v.minLength(1),
              v.maxLength(253),
              v.check((host) => {
                try {
                  return new URL('https://' + host).hostname === host;
                } catch {
                  return false;
                }
              }),
            ),
            description: v.pipe(
              v.array(
                v.pipe(
                  v.string(),
                  v.minLength(1),
                  v.maxLength(MAX_ADAPTER_SUMMARY_LENGTH),
                ),
              ),
              v.minLength(1),
              v.maxLength(MAX_INSTALLED_ADAPTERS),
            ),
          }),
        ),
        v.maxLength(MAX_INSTALLED_ADAPTERS * MAX_ADAPTER_MATCHES),
      ),
    }),
  },
  browser_task_list: {
    params: TaskListParamsSchema,
    result: TaskListResultSchema,
  },
  browser_tab_open: { params: TabOpenParamsSchema, result: TabResultSchema },
  browser_tab_list: {
    params: TabListParamsSchema,
    result: TabListResultSchema,
  },
  browser_webmcp_discover: {
    params: WebMcpDiscoverParamsSchema,
    result: ToolListResultSchema,
  },
  browser_webmcp_call: {
    params: WebMcpCallParamsSchema,
    result: ToolCallResultSchema,
  },
};
export const RpcMethodSchema = v.custom<keyof typeof operationSchemas>(
  (value) =>
    typeof value === 'string' && Object.hasOwn(operationSchemas, value),
);
export type RpcMethod = v.InferOutput<typeof RpcMethodSchema>;
export type Params<Method extends RpcMethod> = v.InferOutput<
  (typeof operationSchemas)[Method]['params']
>;
export type Result<Method extends RpcMethod> = v.InferOutput<
  (typeof operationSchemas)[Method]['result']
>;

const envelope = {
  protocolVersion: v.literal(PROTOCOL_VERSION),
  id: RequestIdSchema,
  connectionId: ConnectionIdSchema,
};
function request<
  const Method extends RpcMethod,
  Schema extends v.GenericSchema,
>(method: Method, params: Schema) {
  return v.strictObject({
    ...envelope,
    deadlineAt: v.exactOptional(TimestampSchema),
    method: v.literal(method),
    params,
  });
}
function response<
  const Method extends RpcMethod,
  Schema extends v.GenericSchema,
>(method: Method, result: Schema) {
  return v.strictObject({
    ...envelope,
    method: v.literal(method),
    status: v.literal('success'),
    result,
  });
}
export const RpcRequestSchema = v.variant('method', [
  request('browser_tab_focus', operationSchemas['browser_tab_focus'].params),
  request('browser_tab_close', operationSchemas['browser_tab_close'].params),
  request('bridge.hello', operationSchemas['bridge.hello'].params),
  request('browser_task_pause', operationSchemas['browser_task_pause'].params),
  request(
    'browser_task_resume',
    operationSchemas['browser_task_resume'].params,
  ),
  request(
    'browser_task_complete',
    operationSchemas['browser_task_complete'].params,
  ),
  request(
    'browser_task_create',
    operationSchemas['browser_task_create'].params,
  ),
  request(
    'browser_task_set_next_step',
    operationSchemas.browser_task_set_next_step.params,
  ),
  request('browser_task_get', operationSchemas['browser_task_get'].params),
  request('browser_task_list', operationSchemas['browser_task_list'].params),
  request(
    'browser_adapter_list',
    operationSchemas['browser_adapter_list'].params,
  ),
  request('browser_tab_open', operationSchemas['browser_tab_open'].params),
  request('browser_tab_list', operationSchemas['browser_tab_list'].params),
  request(
    'browser_webmcp_discover',
    operationSchemas['browser_webmcp_discover'].params,
  ),
  request(
    'browser_webmcp_call',
    operationSchemas['browser_webmcp_call'].params,
  ),
]);
export const RpcSuccessSchema = v.variant('method', [
  response('browser_tab_focus', operationSchemas['browser_tab_focus'].result),
  response('browser_tab_close', operationSchemas['browser_tab_close'].result),
  response('bridge.hello', operationSchemas['bridge.hello'].result),
  response('browser_task_pause', operationSchemas['browser_task_pause'].result),
  response(
    'browser_task_resume',
    operationSchemas['browser_task_resume'].result,
  ),
  response(
    'browser_task_complete',
    operationSchemas['browser_task_complete'].result,
  ),
  response(
    'browser_task_create',
    operationSchemas['browser_task_create'].result,
  ),
  response(
    'browser_task_set_next_step',
    operationSchemas.browser_task_set_next_step.result,
  ),
  response('browser_task_get', operationSchemas['browser_task_get'].result),
  response('browser_task_list', operationSchemas['browser_task_list'].result),
  response(
    'browser_adapter_list',
    operationSchemas['browser_adapter_list'].result,
  ),
  response('browser_tab_open', operationSchemas['browser_tab_open'].result),
  response('browser_tab_list', operationSchemas['browser_tab_list'].result),
  response(
    'browser_webmcp_discover',
    operationSchemas['browser_webmcp_discover'].result,
  ),
  response(
    'browser_webmcp_call',
    operationSchemas['browser_webmcp_call'].result,
  ),
]);
export const RpcErrorSchema = v.strictObject({
  ...envelope,
  method: RpcMethodSchema,
  status: v.literal('error'),
  error: ProtocolErrorSchema,
});
export const RpcResponseSchema = v.union([RpcSuccessSchema, RpcErrorSchema]);
export type RpcRequest = v.InferOutput<typeof RpcRequestSchema>;
export type RpcResponse = v.InferOutput<typeof RpcResponseSchema>;
