# Security model

## Grant only the access you need

Pairing connects a local agent to the browser. Chrome site grants allow direct calls including writes under your signed-in session. Use per-site grants when possible. Grant all-site access only from Settings and review pop-up permissions separately. To stop an agent, pause its task. Revoke site grants in Settings or Chrome.

## Runtime boundaries

The service worker owns authorization. Each browser action must match a Task owner and current tab membership. Discovery checks the document and grant. Invocation checks them again along with tool identity. Page text, tool results and client labels are untrusted. A timeout after dispatch can leave the outcome unknown. Verify with a read before considering another write.

Only trusted extension views can request configuration changes. Only the side panel can delete a confirmed selection of finished tasks. The popup previews tools. A marketplace offer cannot install an adapter without review.

## Provider boundaries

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

Client labels and environment markers are display metadata only. Explicit
continuation requires the same owner and a live tab in its original group.
No tool handle survives a successful resume. No permission is inferred from
the workspace, its label, or a completed task's prior access.

Version-aware admin authentication returns only a bounded connection state,
release versions and authenticated adapter availability. Do not return the Hub
descriptor, paths, client identities, URLs or tokens to MCP. Older admin requests
cannot drain a V2 Hub. A release upgrade requires a strictly newer client version,
startup intent and a drained Hub. Build differences alone cannot force a downgrade.
The marketplace link opens only the designated origin on a user click. It does
not send the current page URL or imply a matching adapter exists.

## Private data

Protect `~/.config/agent-tabset/gateway.json` and its Hub descriptor. Keep them out of Git, screenshots and issue reports. The authenticated [handshake](PROTOCOL.md#authenticated-handshake) stays on loopback. Keep diagnostics free of tokens, raw arguments, page content and stack traces. Language and theme are local display preferences and grant no capabilities.

Review the [dependency inventory](../TECH_STACK.md) and [adapter contract](adapter-sdk.md) before changing the trust boundary. Report security issues privately to the repository owner. Do not publish credentials in an issue.
