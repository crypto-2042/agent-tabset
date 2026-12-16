# Dependencies and build policy

Node 24 is the build baseline. Use the pnpm version pinned in package.json and a frozen lockfile. Workspace packages are private. Dependency lifecycle scripts are disabled.

| Component        | Direct packages                                                         | Purpose                                                 |
| ---------------- | ----------------------------------------------------------------------- | ------------------------------------------------------- |
| Chrome extension | Preact                                                                  | Local MV3 views and hooks                               |
| Protocol         | Valibot, @valibot/to-json-schema                                        | Validate messages and derive MCP JSON schemas           |
| Gateway          | @modelcontextprotocol/server, ws                                        | MCP stdio and the loopback WebSocket server             |
| Extension build  | WXT, Rollup                                                             | MV3 entrypoints and Rollup peer types                   |
| Plugin build     | Rolldown                                                                | Bundle Gateway dependencies and collect license notices |
| Quality gates    | TypeScript, @types/node, @types/ws, ESLint, typescript-eslint, Prettier | Strict checks, lint and formatting                      |
| Tests            | Vitest, @playwright/test                                                | Unit, integration and isolated Chrome tests             |

The WXT declaration [patch](patches/wxt@0.21.4.patch) removes an unavailable localization type from generated declarations. Recheck it on WXT upgrades. Keep strict type checking enabled. The lockfile uses targeted Vite and minimatch overrides for security fixes. Re-evaluate them when tooling moves to patched ranges.

Before release, compare the locked versions with current npm advisories, including transitive build tools. After any update run the [verification gates](docs/TESTING.md), regenerate the plugin and review the bundle and third-party notices. A clean advisory scan cannot establish that every dependency is safe.
