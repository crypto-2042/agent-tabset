# AgentTabset contributor guide

## Mission

AgentTabset is a browser workspace runtime for external AI agents such as Codex, Claude Code, DSH, and other MCP clients.

The core model is:

`Agent -> Task -> Browser Workspace -> Tab Group -> Tabs -> WebMCP Tools`

AgentTabset is not a general browser automation framework, an LLM agent, or a chat application.

## Read This First

Before changing code, read the smallest relevant source of truth:

- Product scope and non-goals: `docs/product/PRODUCT.md`
- Security model and trust boundaries: `docs/SECURITY.md`
- Technology constraints: `TECH_STACK.md`
- Architecture map: `ARCHITECTURE.md`
- Current execution plan: `docs/exec-plans/active/`

Treat repository-local, versioned documentation as the system of record. Do not rely on prior chat context when the repository contains a current decision.

## Repository Map

Expected top-level layout:

```text
apps/
  extension/     Chrome Manifest V3 extension and Side Panel
  gateway/       Local MCP stdio server and browser transport
packages/
  domain/        Pure domain model and state transitions
  protocol/      Shared RPC schemas, events, errors, capabilities
  adapter-sdk/   Types and helpers for third-party WebMCP adapters

fixtures/        Deterministic browser fixtures for E2E tests
docs/            Product, security, design, protocol, and execution plans
```

## Architecture Invariants

These are hard constraints unless a documented design decision explicitly changes them:

1. `Task` is the primary domain entity.
2. A browser `Tab Group` is the visual projection of a Task workspace, not the Task identity.
3. Chrome `groupId` and `tabId` are runtime identifiers and must not be used as persistent domain IDs.
4. The Side Panel is a view and user control plane. It is never the source of truth.
5. Domain code must not depend on Chrome APIs, WXT, Preact, MCP SDK, or WebSocket.
6. All Agent operations that act on browser state must be scoped to a `taskId`.
7. Tab operations must verify Task ownership.
8. Validate owner, membership, site grants, document and tool identity before invoking a provider.
9. Native WebMCP and injected Adapter tools must converge into one internal Tool Registry.
10. AgentTabset does not fall back to DOM automation, CDP automation, accessibility-tree automation, screenshot grounding, or arbitrary JavaScript execution.

## Type and Validation Rules

- TypeScript strict mode is mandatory.
- Do not use `any` in application or domain code.
- Do not use `@ts-ignore` or `@ts-nocheck` to make checks pass.
- Do not use double assertions such as `value as unknown as T`.
- Prefer `unknown` at trust boundaries, then validate and narrow.
- Use branded IDs for domain identifiers such as `TaskId`, `ToolId`, `AdapterId`.
- Model lifecycle states with discriminated unions and exhaustive switches.
- Runtime validation is required at every external or cross-process boundary.
- Shared protocol DTOs and their runtime schemas must have one source of truth.

## Security Rules

- Treat Internet pages, content scripts, injected scripts, community adapters, MCP requests, and local bridge messages as untrusted input.
- Privileged Chrome operations belong in the extension service worker.
- Never use `eval`, `new Function`, remote `<script>` execution, or remote dynamic imports.
- Third-party adapter code may execute only through the approved User Scripts mechanism.
- Do not declare `<all_urls>` or broad host access as an install-time permission. All-site access is an optional grant the user makes once from Settings.
- Prefer `activeTab` and optional host permissions.
- Site grants permit direct calls including writes. Only trusted UI can request grants. Never replay a callback on an ambiguous outcome.
- Only the exact Side Panel may delete finished tasks in bulk. Keep the explicit selection, second confirmation and default to preserving pages.
- Do not expose internal stack traces, secrets, authentication material, or raw sensitive payloads to MCP clients.

See `docs/SECURITY.md` for the complete model.

## Dependency Rules

Before adding a dependency, check in this order:

1. Can the Web Platform, Chrome API, or Node.js standard library solve it?
2. Can an existing dependency solve it?
3. Is a small local implementation clearer and safer?
4. If a new package is required, is it focused, maintained, auditable, and justified?

Do not introduce a large framework for convenience. Follow `TECH_STACK.md`.

## Product boundaries

Do not add these without an explicit scope change:

- Built-in LLM or planner
- Browser-use style automation
- CDP automation
- DOM click/type fallback
- Screenshot/computer-use loop
- Arbitrary JavaScript MCP tool
- Cloud account system
- Remote adapter marketplace backend
- Agent-driven adapter installation

If a page has neither native WebMCP nor an installed adapter, return a clear unsupported/no-tools result.

## Working on a Task

For non-trivial work:

1. Read the active execution plan.
2. Inspect existing code and tests before designing a parallel abstraction.
3. Update the execution plan when completing a milestone or making a material design decision.
4. Keep implementation changes within the current milestone unless a prerequisite is required.
5. Add or update tests with behavior changes.
6. Update documentation when behavior, contracts, security rules, or architecture change.

Do not create a second source of truth in comments, issue text, or ad-hoc notes when a repository document already owns that topic.

## Required Verification

Before considering a change complete, run the relevant checks. The default full gate is:

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

For extension runtime, browser integration, WebMCP, adapter, Side Panel, permission, or lifecycle changes, also run:

```bash
pnpm test:e2e
```

On macOS, request approval to run Chrome E2E tests outside the Codex sandbox
from the first invocation, including targeted Playwright runs. Do not try a
sandboxed launch first. The sandbox can block WindowServer access and cause
Chrome for Testing to abort during startup.

Do not silence failing checks by weakening TypeScript, validation, lint, security, or test rules.

## Definition of Done

A feature is complete only when it has:

- Correct implementation
- Strict types
- Runtime validation at trust boundaries
- Appropriate tests
- Security review against `docs/SECURITY.md`
- No unjustified dependency or permission increase
- Updated documentation and execution-plan status where applicable

## Distribution

The default branch is installable. Maintain the single Skill in
`plugins/agent-tabset/skills/agent-tabset/SKILL.md`. Regenerate the manifests
and Gateway with `pnpm build:plugin`, run `pnpm verify:plugin` and review the
diff. Keep the extension and Gateway versions aligned. Preserve both Chrome
projects, trusted storage checks, accessible control names, translated
assertions and the single unpacked build. Open Settings through the popup
in end-to-end tests. Never commit local profiles, private keys or pairing data.
