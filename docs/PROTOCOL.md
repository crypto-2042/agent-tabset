# Shared protocol (wire version 2)

`packages/protocol/src` is the executable source of truth. Valibot schemas infer
all wire types. `operationSchemas` associates each method with its params/result;
`RpcRequestSchema` and `RpcResponseSchema` validate envelopes. MCP metadata is
converted from these schemas, with runtime validation authoritative for custom
brands and JSON limits. Raw validation issues are never forwarded to clients.

## Local controls

The side panel can submit `workspace.restore` with a taskId and up to 20 canonical HTTP(S) paths. The operation preserves PAUSED state and is unavailable over MCP. Already attached paths are skipped. A failure may leave earlier pages open. Review the task before continuing. The Settings-only `split_windows.set` augments the existing dedicated-window preference. When a gateway retry is scheduled its local connection includes attempts, next attempt time in epoch milliseconds and a cause.

## Task continuation

`browser_task_complete` accepts an optional `summary` string (1–500 characters, nonblank). The extension trims it, saves it with the completed task and returns it in task reads. Resume removes the previous outcome. A manual completion or a call without a summary does not generate one. Update both the plugin and extension before using this optional wire v2 field with strict parsers.

`browser_task_resume` accepts the original taskId and an optional nextStep
(1–200 characters after trimming). PAUSED and COMPLETED can return to RUNNING
only with an attached live tab. The transition keeps the task identity and
activity, clears cached tool handles before committing and sets the new intent.
A missing workspace returns INVALID_TASK_TRANSITION. A foreign owner receives
TASK_NOT_OWNED. A completed task rejects browser operations until resumed.
Use browser_task_set_next_step on a task already running. Upgrade both sides
before sending the new field to strict wire v2 parsers.

## Extension connection statistics

Only Settings may request `gateway.diagnose`. The worker checks its pairing, socket and authenticated identity, reads User Scripts availability and verifies installed adapter integrity. The result contains the connection state, script availability and aggregate adapter counts. It neither initiates discovery nor sends a test operation through the Gateway.

The WebSocket subprotocol `agent-tabset.sessions.v2` supports multiple independently authenticated connections and a read-only list before the first task. A v1 subscriber can still receive the list with legacy single-owner handoffs. After the extension challenge, the Hub sends `sessions.challenge` with a fresh nonce and proof. Both peers verify HMAC-SHA256 over `role:hubNonce:extensionNonce` with the pairing key, using separate roles `sessions.gateway` and `sessions.extension`. The extension responds with `sessions.proof`. Only then may the Hub send `sessions.update` snapshots of up to 256 live MCP sessions with a Hub-local number, client type, busy flag and counters. This exchange grants no browser authority and leaves `bridge.hello` and `browser_status` unchanged. The Hub counts validated browser replies per IPC session, including across assistant switches and extension reconnects. Session exit removes the row. No task IDs, raw client metadata or credentials are included.

For older Gateways the panel falls back to active connection `stats`. Each authenticated browser operation reply increments `requests` and updates `lastResponseAt` in Unix milliseconds. Replies to `browser_webmcp_call` increment `toolCalls`, including rejected calls. Error replies increment `errors`. The counters overlap. Handshakes, cancellation frames and Gateway-only diagnostics are excluded. Legacy extension counters reset on authentication.

## Tool annotations and tab ownership

MCP annotations describe the requested operation. Task creation stores display metadata locally. Supplying a URL also navigates and optionally discovers definitions. Only `browser_webmcp_call` invokes a provider callback. Its static hints cover writes as well as reads. Closing a tab may lose unsaved changes.

Newly discovered tool IDs end in `:READ`, `:WRITE` or `:CONSEQUENTIAL` so the declared risk is visible in call arguments. Pass the complete ID unchanged. Existing handles without a suffix use the same registry checks. Consequential hints override read hints and unknown risk defaults to WRITE. These labels cannot guarantee behavior or authorize a call.

Workspace reconciliation may group new tabs before returning a snapshot. For running or created tasks, it accepts HTTP(S) tabs in the same live group and window as an attached member, including manually added tabs without openers. Ungrouped tabs require a verified same-window Chrome opener chain. Multiple hops can join in one scan. Pinned tabs and tabs recorded against another task are excluded. Detached tabs can rejoin their original task when placed back into its live group. Outside the call watcher, a web URL or pending web navigation is required. If a tab opens asynchronously, poll `browser_tab_list` briefly and wait for a committed URL before discovery. Never replay a click to check the result.

## Progressive discovery

The MCP Gateway accepts optional `detail` on create, tab open and discover. The default `full` preserves the existing response. With `compact`, each tool includes id, name, source and, when present, adapterId, annotations and up to 160 characters of description. Use task and tab IDs from the enclosing result or request. Issues and reasons remain visible. Explicit discovery accepts an exact, case-sensitive `name`. It returns every matching provider, or an empty array if none match. Omit detail to retrieve complete schemas and use the latest IDs. Each request runs ordinary authorized discovery. The Gateway filters only after validating the full response.

For a reference measurement, use the four tool declarations from `fixtures/github/adapter.json` as synthetic native descriptors, remove pathMatches and assign IDs native:0 through native:3, documentId doc, tabId 7, discoveredAt 1, origin https://github.com and taskId `11111111-1111-4111-8111-111111111111`. Counting the Gateway's JSON text with o200k_base gives 474 tokens for full discovery, 183 for compact and 120 for a full lookup of read_repository. The two-step path totals 303 response tokens. Request overhead and model-specific framing are excluded. Prefer full discovery when most schemas will be used.

## Adapter discovery

Before opening a page, call `browser_adapter_list({})` to get `{"adapters":[{"domain":"example.com","description":["Search issues","Read projects"]}]}`. The authenticated extension groups enabled, integrity-verified adapters by hostname, omits excluded patterns and deduplicates descriptions. Blank descriptions fall back to the adapter name. Each entry is capped at 200 UTF-16 units. An unpaired Gateway returns `GATEWAY_REVIEW_REQUIRED`. A disconnected extension returns a connection error. Retry after connecting. No task, navigation or provider execution is required. Use page discovery to check exact origins, paths and callable tools.

## Local diagnostics

The public stdio surface includes the 13 task and tab methods, adapter discovery and one Gateway-only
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
Client identity accepts `workbuddy`, `codebuddy`, `zcode` and `qoder` alongside `opencode`.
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
| `browser_task_complete`      | `taskId`, optional `summary`  | `TaskResultSchema`       |
| `browser_tab_list`           | `TabListParamsSchema`         | `TabListResultSchema`    |
| `browser_tab_focus`          | `WebMcpDiscoverParamsSchema`  | empty object             |
| `browser_tab_close`          | `WebMcpDiscoverParamsSchema`  | empty object             |

MCP `initialize` returns a concise `instructions` summary of the Task/page/tool model,
and `tools/list` orders the acquisition and call path first (`browser_task_create`,
`browser_tab_open`, `browser_webmcp_discover`, `browser_webmcp_call`), followed by task
lifecycle and tab management. A tool belongs to the `tabId` that discovered it; the
`taskId`/`tabId`/`toolId` triple is the call identity.

The fourteen browser wire methods are exposed to MCP. `Params<Method>` and `Result<Method>`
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
3. On each session's first agent request, the gateway sends `bridge.hello` with the nonce,
   client metadata, and HMAC-SHA-256 over `gateway:<connectionId>:<nonce>`.
4. The extension checks the fresh challenge and proof before accepting commands.
   It responds with its identity/version and an HMAC over the distinct
   `extension:<connectionId>:<nonce>` label.
5. The gateway verifies the response and binds that connection ID to the socket.

With `agent-tabset.sessions.v2`, each live connection has its own hello and owner. Requests, responses and cancellation use the pair of connection ID and request ID. The Hub ignores buffered frames following a session's `bye`. A `sessions.close` frame carries the departing wire `connectionId` and retires only that owner. Socket loss retires all owners. Without multiplexing, the Hub retains exclusive call scopes and the idle handoff via close code 4001.

The extension applies request quotas per scoped owner and globally. Within each task, provider operations and agent focus requests run in arrival order. Distinct tasks may overlap. Explicit agent focus and calls requiring tab activation share one foreground slot. Queue admission checks ownership, and dispatch and commit retain independent authorization checks. Chrome state changes remain serialized. A control action from one MCP session cannot cancel a different owner's work.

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
