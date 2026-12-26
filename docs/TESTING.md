# Testing

Use Node 24 and the pinned pnpm version. Install with `pnpm install --frozen-lockfile`.

| Command             | Coverage                                                                      |
| ------------------- | ----------------------------------------------------------------------------- |
| `pnpm typecheck`    | Strict packages, tests, tooling, and fixture; dependency declarations checked |
| `pnpm lint`         | Type-aware ESLint and dependency direction restrictions                       |
| `pnpm test`         | Domain, protocol, MCP, loopback bridge, and runtime integration tests         |
| `pnpm build`        | Shared/gateway `tsc` and WXT MV3                                              |
| `pnpm test:e2e`     | Chrome 140 Adapter/user-control matrix and Chrome 155 full/native regression  |
| `pnpm format:check` | Prettier for maintained files                                                 |

Root checks build shared exports first. Unit tests also build the gateway for CLI
checks. Domain remains platform-free; protocol uses standard browser type
libraries required by Valibot and URL validation, without Chrome/Node dependencies.

## Browser prerequisites

`pnpm browser:install` provisions two official Chrome for Testing builds:

| Project              | Browser        | Coverage                                                          |
| -------------------- | -------------- | ----------------------------------------------------------------- |
| `adapter-chrome-140` | 140.0.7339.207 | Adapter, extension, Marketplace, Hub, pairing, performance, Popup |
| `native-chrome-155`  | 155.0.8054.0   | Same matrix plus multi-page and native vertical slice             |

The browser scenarios use isolated builds in tests/.marketplace-build. The two
scenarios per browser that need the fixed discovery port may skip when a local
Hub owns it. HTTPS handoff requires port 443. Chrome's native permission UI is
not driven by these headless tests. The site grant fixture preapproves the optional
contentSettings permission while checking actual per-site settings.
The Adapter test explicitly verifies the native API is absent on Chrome 140 and
that isolated scripts cannot read local or session storage. No polyfill or browser
automation fallback was introduced.

The browser configuration is shared by the installer and Playwright projects.
Tests which launch persistent profiles take their executable from the project,
and assert the actual browser major. Per-project output directories keep screenshot
artifacts separate. Root noEmit checking allows .ts import extensions so the
installer can use Node 24's native TypeScript runner; all strict checks remain.

Provisioning supports macOS arm64/x64 and Linux x64 with unzip. Linux also needs
Chrome's system libraries. External browser overrides are
`AGENT_TABSET_CHROME_ADAPTER` (Chrome 140) and `AGENT_TABSET_CHROME_NATIVE` (Chrome
155); legacy `AGENT_TABSET_CHROME` applies only to native. Mismatched browser majors
fail explicitly, so an override cannot accidentally replace lower-version coverage.
The installer prints actual version output and writes separate adapter/native path
files; path.txt remains a native-only legacy alias. The default fixtures are local. Use `pnpm test:live` only for opt-in public-site checks.

To run one project after installation/build:

```sh
pnpm exec playwright test --project=adapter-chrome-140
pnpm exec playwright test --project=native-chrome-155
```

Chrome 138.0.7204.183 failed the candidate tests because local.setAccessLevel is
absent. The Chrome 139 tagged source also lacks it. Chrome 140 includes the API
and passed the complete Adapter/user-control scenarios without removing any
trusted-storage checks. The product minimum is therefore 140.0.7339.207, not 138.

## Plugin checks

Run `pnpm build:plugin` then `pnpm verify:plugin`. The smoke test uses a temporary home and an empty child PATH, checks the Codex working directory and requests the 15 tools and unpaired status. Run client installs from a fresh user profile when checking marketplace changes. Never use a daily pairing file in a test.

Compare generated manifests, bundled Gateway and notices with Git before publication. Keep the Skill in `plugins/agent-tabset/skills/agent-tabset/SKILL.md` under direct version control. The [workflow](../.github/workflows/distribute.yml) checks for drift and uploads the unpacked extension as a GitHub artifact.

The same gate opens `dist/agent-tabset-dsh-vX.Y.Z.tgz`, checks its file list and manifest, compares the Gateway, notices, Playground and Skill to the general plugin, and exercises both registrations against a test host. For release testing use a fresh DSH Web profile with an isolated home and Gateway config. Install the tarball with `dsh plugin --profile web add /absolute/path/to/package.tgz`. Confirm 15 tools, the runtime Skill and the expected version from `mcp__agent-tabset__browser_status`. Disable, re-enable and remove the bundle and check that neither registration survives deactivation.
