# Public release 0.2.6

- Use a single default branch, committed plugin and versioned Chrome and offline plugin ZIPs plus a DSH tarball built by Actions on release publication.
- Keep wire version 2 and Adapter schema version 3 independent of the release number.
- Before publishing, check [dependencies](../../../TECH_STACK.md), versions, credentials, local paths, [tests](../../TESTING.md) and plugin reproducibility.
- After publishing, verify the first Actions run and install from GitHub with separate client profiles. Check the release number in Chrome and browser_status.
- Implemented grouped Settings and popup controls, simplified task cards and a debug-only event filter. The toolbar now previews native tools on accessible active pages independently of task membership. Task discovery and invocation retain their existing authorization checks.
- Moved installed adapter details and site grants into native dialogs. Settings now groups marketplace downloads under Advanced and expands Gateway details by default. The popup and panel share the Settings icon. Download authorization, package checks and installation review remain mandatory.
- Gateway shows the connection state and a mutually authenticated list of online MCP sessions with independent Hub counters. WorkBuddy has a distinct identity and bundled mark. Parallel browser calls now use per-session handshakes and scoped cancellation. The scheduler preserves per-task order for provider work and explicit agent focus. Admission limits apply per owner and globally. Review tests cover buffered requests after exit and scoped revocation during queued calls. Legacy peers keep the original handoff behavior. Active tasks keep pause and resume at hand, with completion in details. Finished cards separate the plan from recorded activity and list multiple pages. Follow-ups remain available to the original owner through MCP.
- Separated automatic tab selection from explicit window focus. Settings owns the smart, always and background modes for calls and followed tabs. All paths recheck group membership.
- Added optional assistant completion summaries, a Settings-only local Gateway diagnostic and localized recovery guidance. Resuming clears the prior summary. Recovery never replays a page operation.
- Added a local WebMCP Playground, opt-in session window for new task groups, offline host matching from a manually refreshed market index and optional compact MCP discovery with exact-name schema lookup. Existing clients retain full responses. See the response-token baseline in docs/PROTOCOL.md.

## Workspace and setup iteration

- Added retry visibility, timeline risk and duration labels, discovery deduplication and a site preview summary.
- Added explicit local pins, path recovery for paused tasks, copyable templates, history host search, optional per-owner windows and peer-aware provider scheduling.
- Added catalog update hints through the existing review flow. Downgrade stays blocked. Playground adds language and theme selection, search pagination and recovery guidance.
- Removed first-use guidance. Gateway diagnostics load automatically. Settings supports selecting a market and keeps Chrome grant checks. Popup counts stay expanded and finished tasks use a numbered timeline without workspace controls.
- Adapter CLI work belongs with the market project. Agent-side performance reporting and finer site policy are deferred.
- Bootstrapping open market tabs now runs after worker readiness to avoid a circular wait on the active-market check. The popup counts matching adapters separately from the WebMCP tools they provide.
- Combined source selection and counts into Native and Market WebMCP tabs. Advanced settings use window switches and keep the selected activation mode visible while saving. Manual index refresh powers recommendations and update checks.
- Added authenticated, task-free `browser_adapter_list` discovery with per-host descriptions. Page discovery and invocation checks remain unchanged.
- Side panel steps show outcome, risk and duration tags. Single-page steps stay flat. Multi-page steps nest under consecutive page headings in execution order.
- Unified popup, Settings and Side Panel around the shared utility-card system: clearer page and task context, segmented source/state navigation, responsive Settings navigation, consistent status treatments and less nested history/task chrome. Existing permissions, task controls and selection confirmations are unchanged.

## v0.2.1

- Marketplace handoffs now open a tab-bound extension dialog. Successful installations show a brief nonblocking status. Missing user script access or unverified grants keep the guidance visible. Settings and Side Panel retain explicit standalone review.
- Debug mode shows failure stage, original error code, recognized exception type and tab selection on failed tool steps. MCP responses and retry guidance are unchanged.
- Added a shared extension logo and localized About view with the installed version and project links. Both READMEs now illustrate browser connections and task continuation and group setup steps in collapsible sections.
- Updated the Vite override to 8.3.7. Include the shared logo in the offline archive and check both versions reported by browser_status against the release package.

## v0.2.2

- Settings accepts HTTP markets beyond loopback, including LAN IPv4 addresses with ports. Package and status checks still require the exact selected origin.
- Added a localized popup summary, a reviewable URL-only task prompt with fixed instructions and an entry to the bundled Playground. Native scans and enabled, verified adapter previews remain separate from task authorization.
- The Gateway serves the existing sample pages on its loopback discovery listener. The plugin ships the compiled assets for offline use. The standalone fixture retains its test-only tools.

## v0.2.3

- Generate per-page provider IDs with `crypto.getRandomValues` on secure and non-secure origins. Exercise Settings selection, cross-port rejection, download and explicit review for DNS and IPv4 HTTP markets in isolated Chrome profiles.

## v0.2.4

- Settings and the popup share toolbar controls. Advanced lists concurrent markets with per-origin download access and catalog refresh. Prior selections remain inactive until explicitly authorized. The popup shows counts and risk in the tool list, with an editable prompt and a separate sanitized address above it.
- Simplified task cards with a header disclosure and a confirmed delete icon. The original assistant controls pause and resume. The panel lists pages without tab controls, loads retained activity on expansion and omits workspace saving, restoration and error-focus buttons.

## v0.2.5

- Build a separate precompiled DSH bundle for Desktop and Web using the same Gateway, Playground and canonical Skill. The host owns MCP and Skill registration and cleanup. Check archive contents and registration before attaching all three artifacts.
- Verified local tarball installation, 15 tools, `browser_status` and disable/re-enable in an isolated DSH 0.3.0-rc.3 Web profile. The two READMEs include localized screenshots of the sample task.

## v0.2.6

- Refresh the English and Chinese README images for the new popup, Settings and task UI. Publish all three packages from the same release commit.
- Added operation-specific MCP annotations and visible declared risk on newly issued tool IDs. Reconciliation accepts manually grouped web tabs against a live task member and verifies same-window opener chains in one scan regardless of tab ordering. Foreign task memberships remain isolated. No new permissions or wire methods.
