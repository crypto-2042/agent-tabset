# Shared protocol (wire version 2)

`packages/protocol/src` is the executable source of truth. Valibot schemas infer
all wire types. `operationSchemas` associates each method with its params/result;
`RpcRequestSchema` and `RpcResponseSchema` validate envelopes. MCP metadata is
converted from these schemas, with runtime validation authoritative for custom
brands and JSON limits. Raw validation issues are never forwarded to clients.

## Task continuation

`browser_task_resume` accepts the original taskId and an optional nextStep
(1–200 characters after trimming). PAUSED and COMPLETED can return to RUNNING
only with an attached live tab. The transition keeps the task identity and
activity, clears cached tool handles before committing and sets the new intent.
A missing workspace returns INVALID_TASK_TRANSITION. A foreign owner receives
TASK_NOT_OWNED. A completed task rejects browser operations until resumed.
Use browser_task_set_next_step on a task already running. Upgrade both sides
before sending the new field to strict wire v2 parsers.

## Local diagnostics

The public stdio surface includes the 13 task and tab methods and one Gateway-only
`browser_status({})`. The latter accepts no arguments. It bypasses browser call
admission and uses a fresh authenticated Hub status snapshot. It cannot switch an
agent, create a Task or invoke a provider. The browser wire remains v2.

| state            | nextAction          | Meaning                                   |
| ---------------- | ------------------- | ----------------------------------------- |
| unpaired         | CONNECT_IN_SETTINGS | No active bridge listener                 |
| disconnected     | CHECK_CONNECTION    | Listener exists, no open socket           |
| waiting_for_task | START_TASK          | Socket open, browser handshake pending    |
| authenticated    | NONE                | The Hub has an authenticated browser peer |

`ready` describes Hub authentication only. It promises neither a grant nor ownership
of another client's Task. `gatewayVersion` identifies the Hub and `pluginVersion`
the stdio process. `extensionVersion` and `userScriptsAvailable` come from the
authenticated hello and may be absent. `versionMatch` is null without an extension
version. An unavailable status channel returns a protocol error.

## Ownership and methods

Requests contain `protocolVersion: 2`, branded request `id`, `connectionId`,
`method`, and required `params`. Declared object shapes reject extra fields.
The gateway supplies identity from its MCP session, not client tool arguments.
Client identity accepts `codebuddy`, `zcode` and `qoder` alongside `opencode`.
Upgrade the Gateway and extension together since older validators reject new client
types. Client marks and workspace numbers are display metadata only.
Task creation/listing are connection-scoped; all browser operations carry Task
scope, and tab/tool operations verify live membership and policy.

| Method                       | Params schema                 | Result schema            |
| ---------------------------- | ----------------------------- | ------------------------ |
| `bridge.hello`               | `HelloParamsSchema`           | `HelloResultSchema`      |
| `browser_task_create`        | `TaskCreateParamsSchema`      | `TaskCreateResultSchema` |
| `browser_tab_open`           | `TabOpenParamsSchema`         | `TabOpenResultSchema`    |
| `browser_webmcp_discover`    | `WebMcpDiscoverParamsSchema`  | `ToolListResultSchema`   |
| `browser_webmcp_call`        | `WebMcpCallParamsSchema`      | `ToolCallResultSchema`   |
| `browser_task_set_next_step` | `TaskSetNextStepParamsSchema` | `TaskResultSchema`       |
| `browser_task_get`           | `TaskGetParamsSchema`         | `TaskResultSchema`       |
| `browser_task_list`          | `TaskListParamsSchema`        | `TaskListResultSchema`   |
| `browser_task_pause`         | `TaskGetParamsSchema`         | `TaskResultSchema`       |
| `browser_task_resume`        | `taskId`, optional `nextStep` | `TaskResultSchema`       |
| `browser_task_complete`      | `TaskGetParamsSchema`         | `TaskResultSchema`       |
| `browser_tab_list`           | `TabListParamsSchema`         | `TabListResultSchema`    |
| `browser_tab_focus`          | `WebMcpDiscoverParamsSchema`  | empty object             |
| `browser_tab_close`          | `WebMcpDiscoverParamsSchema`  | empty object             |

MCP `initialize` returns a concise `instructions` summary of the Task/page/tool model,
and `tools/list` orders the acquisition and call path first (`browser_task_create`,
`browser_tab_open`, `browser_webmcp_discover`, `browser_webmcp_call`), followed by task
lifecycle and tab management. A tool belongs to the `tabId` that discovered it; the
`taskId`/`tabId`/`toolId` triple is the call identity.

The thirteen browser wire methods are exposed to MCP. `Params<Method>` and `Result<Method>`
provide inferred types. Adapter installation, site permission grants, pairing, and
arbitrary code execution are not exposed over MCP.

Task/request/trace and Gateway wire connection IDs are UUID v4 strings generated
with native crypto. Task owner identities exposed by the runtime are Gateway-scoped
UUIDv8 values; they do not replace wire correlation/HMAC identity.
Tool IDs are opaque bounded tokens. Each native discovery creates a fresh
generation and a handle per accepted descriptor. Pass the returned ID together
with its original taskId and tabId. Rediscovery invalidates older handles.

## Responses and errors

Responses repeat version, request ID, connection ID, and method. `success`
requires the matching `result`; `error` requires a catalog error. Both result and
error together, missing results, and mismatched shapes are invalid. The gateway
also correlates every response with a pending request.

`protocolError(code)` produces fixed safe messages from `ERROR_MESSAGES`.
`safeError` explicitly maps domain/runtime failures; unknown exceptions become
`INTERNAL_ERROR`. Stacks, detail payloads, authentication data, and arbitrary
exception messages are never protocol contracts.

Tool completion is `{ status: 'completed', value: <JSON> }`; navigation is
`{ status: 'navigation_triggered' }`. The native provider preserves Chrome's
result, commonly a JSON string for an object tool result. A native API null
indicates navigation; it is distinct from a tool's serialized `"null"` result.

## Authenticated handshake

1. The extension connects to the configured literal loopback port. The gateway
   requires `Origin: chrome-extension://<configured-id>`.
2. The extension sends `BridgeChallengeSchema`: a versioned `challenge` with a
   fresh 32-byte random nonce encoded as 64 lowercase hexadecimal characters.
3. On the first agent request, the gateway sends `bridge.hello` with the nonce,
   client metadata, and HMAC-SHA-256 over `gateway:<connectionId>:<nonce>`.
4. The extension checks the fresh challenge and proof before accepting commands.
   It responds with its identity/version and an HMAC over the distinct
   `extension:<connectionId>:<nonce>` label.
5. The gateway verifies the response and binds that socket to the connection.

The shared secret is 32 random bytes, encoded as hex, stored in a mode-0600
Gateway config and trusted extension storage. It never crosses the bridge.
Configuration selects only a loopback port and extension identity, not a remote
host. Socket replacement/disconnection cancels pending work and clears binding.

## One-call acquisition (Gateway fast path)

The Gateway composes existing bridge methods; the extension still sees ordinary calls.

- `browser_task_create` accepts optional `url` and `discover` (default true). With a URL
  it creates the Task, opens the tab and discovers tools in one MCP call, returning
  `TaskCreateResultSchema`: `{task, tab?, discovery?:{tools, reason?}}`. If opening the
  tab fails, the Task is still returned with `discovery.reason` set to the error code.
- `browser_tab_open` discovers tools by default and returns `{tab, discovery}`.
  Pass `discover:false` to return `{tab}` without discovery.
- Gateway discovery retries are 300 ms apart in a five-second window, with at most five
  empty results. A pending HTTP(S) navigation with no committed HTTP(S) URL returns
  `WEBMCP_UNAVAILABLE`. Permission checks and tool discovery use the committed URL once
  it is available. Hard failures such as `UNSUPPORTED_URL` and
  `HOST_PERMISSION_REQUIRED` return immediately. A successful discovery with no
  tools carries `reason`: `UNSUPPORTED_SITE` (no native context and no matching Adapter),
  `ADAPTER_DISABLED` (a matching Adapter is disabled) or `NO_TOOLS` (inspected, nothing
  registered). The same field appears on `browser_webmcp_discover` results; the runtime
  explanation reads configuration and probes for the native context object without
  executing Adapter source.
- Composition adds no Task state, ownership or approval rule. Each bridge call is still
  validated against the same schemas, and only the Gateway sees the combined result.

See the [Skill](../plugins/agent-tabset/skills/agent-tabset/SKILL.md) for multi-page call examples and navigation recovery.
