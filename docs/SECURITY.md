# Security model

## Grant only the access you need

Pairing connects a local agent to the browser. Chrome site grants allow direct calls including writes under your signed-in session. Use per-site grants when possible. Grant all-site access only from Settings and review pop-up permissions separately. Ask the original agent to pause its task. You can close the task’s tab group in Chrome to stop further work on those pages. Revoke site grants in Settings or Chrome.

## Task group access

Adding a web page to a running task’s Chrome group shares its URL and title with that task’s owner. This includes pages added by hand. The owner can manage the tab and use site tools under existing grants. Remove the page from the group to detach it. Returning it to the live group restores membership. Closing a task’s pages can also close manually added members.

The worker checks a live attached member and rechecks both tabs’ group and window in Chrome. A group name or stored ID alone grants nothing. Pinned tabs, privileged pages and tabs already recorded against a different task are excluded. Ungrouped pages require a verified same-window opener. Task membership never grants site permissions or replaces document and tool checks.

## Runtime boundaries

Multiple assistants may share the same paired socket. Each browser session proves its own connection ID against the socket challenge before dispatch. The Hub rejects duplicate live IDs and mismatched IPC requests. Cancellation and teardown are owner-scoped. Closing the shared socket cancels every owner on it. The online list cannot authorize a call. Exact host revocation invalidates cached tools, queued calls and in-flight calls for that host across ports. Work whose origin is still unknown is canceled conservatively. Wildcard or uncertain revocations invalidate all provider work. Chrome cookies, sign-ins and site grants are shared across tasks.

The service worker owns authorization. Each browser action must match a Task owner and current tab membership. Discovery checks the document and grant. Invocation checks them again along with tool identity. Page text, tool results and client labels are untrusted. A timeout after dispatch can leave the outcome unknown. Verify with a read before considering another write.

Only trusted extension views can request configuration changes. Only the side panel can delete a confirmed selection of finished tasks. The popup previews tools. A marketplace offer cannot install an adapter without review.

The isolated marketplace bridge opens a modal in a closed shadow root. Only `market-review.html` is web-accessible for HTTP and HTTPS markets. The standalone review remains private. The worker issues a single-use token to the isolated bridge and binds the extension frame to the originating tab and Chrome document ID on connection. A page-created copy has no review authority. The private message channel handles presentation and cancellation only. Permission prompts and installation stay in the extension, and the public bridge receives no token or review data.

Chrome host access or temporary activeTab access allows a read-only toolbar preview on an active HTTP(S) tab, including tabs outside tasks. The preview validates native metadata from the top document. It never registers tools, executes adapters, creates a task or grants an agent access. Badge counts can also include adapter tools already discovered for the attached task and origin.

The debug event log projects selected identifiers, tool names, outcomes and timings from loaded task events. It excludes arguments, page titles, URLs and results. The separate call tree can show recorded argument summaries.

Failed calls store a local stage, the error code before outcome mapping, an optional allowlisted exception type and the tab selection observed before dispatch. The step and call tree show these fields only in debug mode. Tab selection does not imply window focus. Treat page-reported categories as untrusted hints. No exception message, stack or tool output is stored in these fields or sent to MCP. Output schema mismatch has its own local reason, while the client still receives `OUTCOME_UNKNOWN` and `DO_NOT_RETRY`.

Completion summaries are untrusted assistant text rendered as plain text. They persist in local task history and are visible to the task owner. Exclude credentials, private page content and raw tool outputs. Diagnostics read local state without requesting grants or dispatching callbacks. For uncertain outcomes, inspect the original tab manually before continuing.

## Provider boundaries

Only Settings can change the tab activation policy. Risk hints influence tab selection and the wait for opened tabs. They confer no authority. Automatic tool calls never request window focus. An explicit focus command still requires an attached task tab.

The browser Tool reference stays in the top document. Its page-world snapshot
is untrusted and never grants ownership. The worker checks Task, document,
origin, handle, grant and revision independently. A page can invalidate its
own snapshot. No script registered by an Adapter is added to the native
registry. Discovery reads reviewed definitions and verifies source integrity.
Only invocation enters the revision-specific USER_SCRIPT world.

For V3, route matching uses whole segments. Declared capabilities and risk
describe author intent. They cannot prevent arbitrary side effects of a
reviewed user script in its page. Public-key continuity protects a signed
installation against unsigned replacements or changes of signing key.
No central identity authority is assumed. Shared Chrome grants persist on
removal. Review them separately in Settings.

## Local plugin distribution

The local plugin uses a system Node executable and a bundled Gateway. Registering the local marketplace and plugin grants no browser permissions. The unpacked plugin directory
contains executable code and must stay under the user's control.

The DSH bundle runs the bundled Gateway with the host executable in Node mode and registers its Skill in the host. It writes no user MCP configuration or Skill files. DSH owns the lifetime of both registrations. Disabling one client leaves shared Chrome grants and pairing intact. Install only trusted release archives.

Client labels and environment markers are display metadata only. Explicit
continuation requires the same owner and a live tab in its original group.
No tool handle survives a successful resume. No permission is inferred from
the workspace, its label, or a completed task's prior access.

Version-aware admin authentication returns only a bounded connection state,
release versions and authenticated adapter availability. Do not return the Hub
descriptor, paths, client identities, URLs or tokens to MCP. Older admin requests
cannot drain a V2 Hub. A release upgrade requires a strictly newer client version,
startup intent and a drained Hub. Build differences alone cannot force a downgrade.
Settings accepts canonical HTTPS DNS origins on the default port and HTTP hostnames or IPv4 addresses with an optional port. HTTP allows an intermediary to replace both a package and its advertised digest. Settings warns about this risk. Chrome host permissions cover all ports, so the worker independently checks the exact enabled origin and sender on every offer. The extension connection policy permits custom HTTP and HTTPS paths under `/packages/` and the public `/catalog/v1/index.json` endpoint. The locally bundled bridge uses the manifest for the build default and dynamic registration for additional hosts. Only Settings can add or remove markets. Legacy history stays inactive except for the previously selected origin. Removing a market invalidates its pending offer and blocks new offers even when a shared Chrome grant remains. Each embedded review is bound to its originating market. Chrome grants remain until revoked.

The side panel marketplace link opens the first listed origin on a user click. It does
not send the current page URL or imply a matching adapter exists.

Only Settings can opt into a shared window for new task groups. A session-scoped Chrome window ID selects placement only. The window uses the same browser profile, cookies and grants. A task never inherits access to neighboring groups.

Checking for updates reads only the chosen row’s public index on a Settings click with download access enabled. The request omits credentials and referrer and rejects redirects. Local host matching grants no capability. A suggestion opens a validated detail path on that origin and leaves package review and installation unchanged.

The side panel no longer reads or saves pinned paths or offers workspace restoration. Legacy paths may contain private identifiers. Deleting the associated task clears its saved paths. The internal restoration command remains restricted to the exact side panel and a paused task. It is unavailable to MCP clients.

Per-session window placement does not partition cookies or site permissions. Update suggestions compare catalog detail paths and versions. The existing installation review, monotonic version requirement and publisher continuity checks still apply. Recover a faulty release by disabling it or reviewing a newer fixed package.

## Private data

Protect `~/.config/agent-tabset/gateway.json` and its Hub descriptor. Keep them out of Git, screenshots and issue reports. The authenticated [handshake](PROTOCOL.md#authenticated-handshake) stays on loopback. Keep diagnostics free of tokens, raw arguments, page content and stack traces. Language and theme are local display preferences and grant no capabilities.

Review the [dependency inventory](../TECH_STACK.md) and [adapter contract](adapter-sdk.md) before changing the trust boundary. Report security issues privately to the repository owner. Do not publish credentials in an issue.

## Adapter summaries

Authenticated clients can request installed site hostnames and enabled, verified adapter descriptions without a task or site grant. Treat this metadata as untrusted data. Keep it out of initialization instructions. Listing does not execute scripts, reveal open pages or grant permission to invoke tools.

The popup copies the user-editable instructions and the displayed HTTP(S) origin and path only on a user click. Edits stay in the popup. It omits credentials, query, fragment, page title and tool metadata. Review paths for private data and changed destinations. Copying does not attach tabs or grant access.

The Gateway discovery listener also serves public static demo assets on loopback. Only GET requests for the exact Playground routes with the expected numeric loopback Host are served. The demo receives no pairing state, uses in-memory sample data and cannot frame pages or make network connections through fetch. Chrome grants for HTTP on 127.0.0.1 cover all ports. Demo tasks use normal ownership, discovery and invocation checks.
