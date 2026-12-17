# AgentTabset

English · [简体中文](README.zh-CN.md)

AgentTabset gives MCP agents a workspace in your Chrome session. Each task has its own tab group. An agent can discover and call structured tools from native WebMCP pages or reviewed adapters. You can inspect, pause and finish work in the side panel.

**Site access allows writes.** Start with one trusted site. Pages without tools return an explicit result. There is no fallback to screen capture, DOM automation or arbitrary JavaScript.

## Install both components

Use Chrome 140.0.7339.207 or newer, Git, and Node.js 24 or 25 on PATH. Native WebMCP also requires browser and page support. Node 24 is recommended.

1. Download **agent-tabset-chrome** from a successful [Actions run](https://github.com/crypto-2042/agent-tabset/actions/workflows/distribute.yml). Extract it, open `chrome://extensions`, enable Developer mode and select **Load unpacked**. Choose the directory containing `manifest.json`.
2. Install the agent plugin below. The repository includes the Gateway and Skill. Remove duplicate MCP registrations first.
3. Start a new client session and ask it to call `browser_status`. Open the Chrome toolbar popup → **Settings → Gateway → Connect local Gateway**. Allow loopback access when prompted.

### Codex

```sh
codex plugin marketplace add crypto-2042/agent-tabset
codex plugin add agent-tabset@agent-tabset
```

### Claude Code

```sh
claude plugin marketplace add crypto-2042/agent-tabset
claude plugin install agent-tabset@agent-tabset
```

### CodeBuddy Code

Keep the local checkout after registration.

```sh
git clone https://github.com/crypto-2042/agent-tabset.git
cd agent-tabset
codebuddy plugin marketplace add ./
codebuddy plugin install agent-tabset@agent-tabset
```

### WorkBuddy

On the [Plugins page](https://www.codebuddy.cn/docs/workbuddy/Plugins), click **+** to add a third-party marketplace. Enter `https://github.com/crypto-2042/agent-tabset.git`, then install and enable `agent-tabset` from that marketplace. WorkBuddy can use the repository's `.codebuddy-plugin/marketplace.json` directly. CodeBuddy Code is optional.

### Qoder

Run `git clone https://github.com/crypto-2042/agent-tabset.git` or use an existing checkout.

**Qoder CLI** (tested with 1.1.7) — run these commands from the repository root.

```sh
qodercli plugin validate ./plugins/agent-tabset
qodercli plugin install ./plugins/agent-tabset
qodercli plugin list
```

Validation should report `skills` and one MCP server. After installation, look for `agent-tabset@local` with status `enabled`.

**[Qoder IDE](https://docs.qoder.com/extensions/plugins)** — open **Settings → Plugins → Marketplace → + Create Plugin**. Choose the local folder import option and select `plugins/agent-tabset` inside the checkout. Check that the plugin details list both the Skill and the MCP server.

## Try a task

> Open https://example.com in one AgentTabset task. Report the page title and whether any tools are available. Complete the task and keep the tab open.

Grant access in the side panel if needed. A page can have zero tools. To exercise a real read and write with local data, follow the [two-page demo](docs/manual-multi-page-test.md). To continue work, ask the same session to resume the original task and rediscover tools on its attached tabs.

**Settings → Language and theme** offers English (default), Simplified Chinese, and system (default), light or dark appearance. Preferences apply immediately across extension views.

| Status             | Next step                                             |
| ------------------ | ----------------------------------------------------- |
| `unpaired`         | Connect the local Gateway in Settings.                |
| `disconnected`     | Keep the client running and reopen Settings.          |
| `waiting_for_task` | Start a task to authenticate the browser session.     |
| `authenticated`    | Check the target site's grants and tool availability. |

## Develop

Use the pinned pnpm version in `package.json`. From a checkout run

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm build:plugin
pnpm verify:plugin
```

Load `apps/extension/.output/chrome-mv3-dev-market` directly and reload it after rebuilding. The default adapter marketplace points to a separate development service at `http://127.0.0.1:4173`. Native tools and local adapter imports work without it.

Commit regenerated plugin files alongside their source changes. The [workflow](.github/workflows/distribute.yml) checks for drift and uploads the Chrome artifact. Keep both components on matching releases.

[Architecture](ARCHITECTURE.md) · [Security](docs/SECURITY.md) · [Protocol](docs/PROTOCOL.md) · [Adapter SDK](docs/adapter-sdk.md) · [Testing](docs/TESTING.md) · [Dependencies](TECH_STACK.md) · [Agent guide](plugins/agent-tabset/skills/agent-tabset/SKILL.md)
