# <img src="apps/extension/public/logo.svg" width="36" height="36" align="absmiddle" alt="" /> AgentTabset

English · [简体中文](README.zh-CN.md)

AgentTabset gives MCP agents a workspace in your Chrome session. Each task has its own tab group. An agent can discover and call structured tools from native WebMCP pages or reviewed adapters. You can inspect, pause and finish work in the side panel.

[Install](#install-both-components) · [Try a task](#try-a-task) · [Settings](#settings) · [Troubleshooting](#troubleshooting) · [Develop](#develop)

## How it works

```mermaid
flowchart LR
  A["MCP client"] <-->|stdio| G["Gateway + Hub"]
  G <-->|Authenticated loopback| W["Chrome extension"]
  W --> T["Task tabs"]
  T --> N["Native WebMCP"]
  T --> R["Reviewed adapter"]
  style W fill:#1756df,color:#fff,stroke:#1643cf
```

The local Gateway connects your client to Chrome. Before each tool call, the extension verifies the task owner, tab membership, current document, site access and tool identity.

**Site access allows writes.** Start with one trusted site. Pages without tools return an explicit result. There is no fallback to screen capture, DOM automation or arbitrary JavaScript.

## Install both components

Use Chrome 140.0.7339.207 or newer, Git, and Node.js 24 or 25 on PATH. Native WebMCP also requires browser and page support. Node 24 is recommended.

<details>
<summary>1. Load the Chrome extension</summary>

Download `agent-tabset-chrome-vX.Y.Z.zip` from [GitHub Releases](https://github.com/crypto-2042/agent-tabset/releases/latest). Extract it, open `chrome://extensions`, enable Developer mode and select **Load unpacked**. Choose the directory containing `manifest.json`.

</details>

<details>
<summary>2. Install the agent plugin · Codex, Claude Code, CodeBuddy Code, WorkBuddy or Qoder</summary>

Install the agent plugin below or extract the matching `agent-tabset-plugin-vX.Y.Z.zip` for offline use. Keep hidden directories. Select the extracted root for a local marketplace or `plugins/agent-tabset` for direct plugin imports. The Gateway and Skill are bundled. Node.js is still required. Remove duplicate MCP registrations first.

<details>
<summary>Codex</summary>

```sh
codex plugin marketplace add crypto-2042/agent-tabset
codex plugin add agent-tabset@agent-tabset
```

</details>

<details>
<summary>Claude Code</summary>

```sh
claude plugin marketplace add crypto-2042/agent-tabset
claude plugin install agent-tabset@agent-tabset
```

</details>

<details>
<summary>CodeBuddy Code</summary>

Keep the local checkout after registration.

```sh
git clone https://github.com/crypto-2042/agent-tabset.git
cd agent-tabset
codebuddy plugin marketplace add ./
codebuddy plugin install agent-tabset@agent-tabset
```

</details>

<details>
<summary>WorkBuddy</summary>

In WorkBuddy 5.13.2, add the MCP server and skill separately. Extract the matching plugin ZIP or clone this repository. Keep the folder in place so WorkBuddy can launch the Gateway.

1. Open **专家·技能·连接器 → 连接器 → 自定义连接器 → 添加 MCP**. Merge the following into your existing JSON, preserving other servers. Replace the example in `args` with the absolute path to your file. If WorkBuddy cannot find `node`, use the absolute path to the Node.js executable in `command`.

```json
{
  "mcpServers": {
    "agent-tabset": {
      "command": "node",
      "args": ["/absolute/path/to/plugins/agent-tabset/runtime/gateway.js"],
      "env": {
        "AGENT_TABSET_CLIENT": "workbuddy"
      }
    }
  }
}
```

2. Save the configuration. For an existing install, set `AGENT_TABSET_CLIENT` to `workbuddy`, restart the MCP server and start a new session. Existing tasks keep their original identity.
3. Open **专家·技能·连接器 → 技能 → 添加技能 → 上传技能** and drop in the `plugins/agent-tabset/skills/agent-tabset` folder containing `SKILL.md`.
4. After pairing below, check for WorkBuddy under **Settings → Gateway → Online agents**.

</details>

<details>
<summary>Qoder</summary>

Run `git clone https://github.com/crypto-2042/agent-tabset.git` or use an existing checkout.

**Qoder CLI** (tested with 1.1.7) — run these commands from the repository root.

```sh
qodercli plugin validate ./plugins/agent-tabset
qodercli plugin install ./plugins/agent-tabset
qodercli plugin list
```

Validation should report `skills` and one MCP server. After installation, look for `agent-tabset@local` with status `enabled`.

**[Qoder IDE](https://docs.qoder.com/extensions/plugins)** — open **Settings → Plugins → Marketplace → + Create Plugin**. Choose the local folder import option and select `plugins/agent-tabset` inside the checkout. Check that the plugin details list both the Skill and the MCP server.

</details>

</details>

<details>
<summary>3. Connect the local Gateway</summary>

Start a new client session and ask it to call `browser_status`. Open the Chrome toolbar popup → **Settings → Gateway → Connect local Gateway**. Allow loopback access when prompted.

</details>

## Try a task

After connecting, open the toolbar popup and select **Try the Playground with sample data**. In Chrome with native WebMCP, copy the first prompt to your paired assistant. Review site access if prompted and watch the value change from 42 to 43 in the new task tab. Try a simulated two-page checkout or a paginated search next. No separate development server or sign-in is needed.

On other sites, **Page capabilities** previews examples and counts tools that may change data. The preview grants no access and risk labels rely on unverified declarations. Expand **Create a page prompt**, check the path for private data and select **Copy prompt**. Credentials, query strings and fragments are removed, which can change the destination. Paste the prompt into your assistant to discover tools in a new task and wait for instructions.

## Inspect tools and follow a task

```mermaid
flowchart LR
  A["Active"] -->|Pause| P["Paused"]
  P -->|Resume| D["Rediscover tools"]
  A -->|Complete| C["Finished"]
  C -->|Continue in original session| D
  D --> A
  style A fill:#1756df,color:#fff,stroke:#1643cf
```

- **Toolbar badge** counts native WebMCP tools on the active page, plus any adapter tools already discovered for its task. Pages outside tasks can show a count when Chrome allows site access. Click the extension icon for a temporary preview, or refresh the popup if the page registered tools later. Previewing neither runs tools nor creates a task.
- The Native and Market tabs show tool counts. The number in parentheses after Market counts matching installed adapters. Disabled adapters count as installed but contribute no tools. Refresh the index and check Adapters for newer releases. Review permission changes before accepting a package.
- **Active** tasks can be paused directly. Pausing blocks further browser actions and attempts to cancel pending requests. Changes already made remain in place. After resuming, the assistant must rediscover tools. To finish manually, open **Task details** and confirm **Complete**. Pages stay open.
- **Finished** tasks show the goal, the assistant's plan when supplied, recorded browser steps and a page list for multi-page tasks. To continue, ask the original assistant session to resume the task while at least one tab remains attached. Deleting an individual task closes tabs still in its group.

### Results and workspace recovery

An assistant may include a result summary of up to 500 characters when completing a task. Finished tasks label this text as assistant-provided. It persists in local history until the task resumes or is removed. Omit secrets and private data. Manual completion and older clients do not generate summaries. Update both the extension and plugin to use the new optional field.

- Expand **Save or restore workspace** on an active task. Finished cards show a numbered timeline. Continue work from your original assistant session. Review paths before pinning. Up to 20 distinct paths are saved locally without query strings or fragments. Paths can still contain sensitive data. Search history by saved hostname.
- Confirm missing pages to reopen them in a paused task. Without a saved list or open tabs only site roots from loaded events are available. Form state depends on the site. Copy the task template to ask an assistant to start fresh.

## Settings

Open Settings with the gear in the toolbar popup or side panel. Success messages disappear automatically. Errors remain available to read and dismiss.

**Settings → Language and theme** offers English (default), Simplified Chinese, and system (default), light or dark appearance. Preferences apply immediately across extension views.

- **Gateway** shows the paired endpoint and connection state. **Online agents** lists each MCP session with its icon, name, number, busy or idle state and last response time. Requests count browser replies, including tool calls and errors. Counts survive assistant switches and extension reconnects. Rows disappear when sessions end. With both the extension and Gateway updated, different assistants can run tools in parallel in their own tasks. Each task queues its provider operations. Calls requiring tab activation share one foreground slot. Disconnecting one assistant pauses only its running tasks. All assistants share Chrome site grants and sign-ins.
- **Adapters** shows the installed total and lists five entries per page. Select an entry to review its scope, tools and source, or to disable or remove it. Press Esc to close the dialog. Removing an adapter leaves shared site grants in place.
- **Site access** lets you grant access by hostname. Review the protocol, subdomains and pop-up option before granting. Chrome covers all ports for the selected protocol. Search individual grants by host or protocol and browse 12 per page.
- **Advanced** contains debug mode and marketplace downloads. The download option appears only in builds with a configured marketplace. Packages still require validation and user review.
- **About** shows the installed extension version and links to the project, release notes and security model.

### Find and review adapters

In **Settings → Advanced** enter the HTTP or HTTPS origin of a compatible WebMCP Market (for example, `http://192.168.1.5:4173`), select **Use this market** and grant access. One market is active at a time. Reload existing market pages after switching. Revoke access through Chrome site permissions. With marketplace downloads allowed, select **Refresh adapter index** to cache the public catalog. Reopen the popup on a matching host to see up to three suggestions when no installed adapter applies. Open a listing to review it. Refresh again for catalog changes.

Choose Install on a market listing to review the package in the same tab. Press Esc to cancel. A short confirmation appears after installation. If another permission is needed, the dialog keeps the instructions visible.

### Task windows

Under **Settings → Advanced**, enable **Use a separate window for new AI tasks** to keep new task groups together. Existing groups stay put. Focus a page from the panel to inspect it. Finished pages remain open unless you explicitly close them.

Advanced settings can separate new windows by assistant session. Chrome login state and permissions remain shared.

### Tab activation

**Settings → Advanced → Tab activation** applies to native WebMCP and adapter calls, including tabs followed during the call. New task tabs open in the background.

| Mode              | Read-only         | Write, consequential or unspecified |
| ----------------- | ----------------- | ----------------------------------- |
| Smart (default)   | Keep selected tab | Select target tab                   |
| Always activate   | Select target tab | Select target tab                   |
| Prefer background | Keep selected tab | Keep selected tab                   |

Tool calls never request window focus. The side panel's **Focus tab** action and explicit `browser_tab_focus` requests bring the window forward. Chrome and websites can still select tabs themselves. Read-only hints do not restrict site permissions. If a tool needs a visible page, verify the previous outcome before considering another attempt.

## Troubleshooting

Open **Settings → Gateway** to check pairing, local connection, assistant authentication, adapter integrity and User Scripts. If the connection is waiting for a task, start one in the assistant. Diagnostics inspect local state without requesting access, reconnecting or running page tools.

| Status             | Next step                                             |
| ------------------ | ----------------------------------------------------- |
| `unpaired`         | Connect the local Gateway in Settings.                |
| `disconnected`     | Keep the client running and reopen Settings.          |
| `waiting_for_task` | Start a task to authenticate the browser session.     |
| `authenticated`    | Check the target site's grants and tool availability. |

Gateway diagnostics appear automatically. After a disconnect, check the reason, retry count and next attempt time. Continue with the original owner and rediscover tools.

After a timeout or ambiguous submission, **Open page to check the result** focuses the original attached task page without repeating the action. Verify what happened before continuing.

**Troubleshooting** starts in **Settings → Advanced → Show developer details**. Failed steps show the stage, original code, recognized exception type and whether the tab was selected in its window at dispatch. Older records may lack these fields. Choose **Open task activity → Event log** on a task. Filter by tool name, call ID or error code, or select **Errors only**. The log shows one JSON record per loaded event. Review tool names and identifiers before sharing. Debug mode also enables local adapter imports.

## Develop

Use the pinned pnpm version in `package.json`. From a checkout run

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm build:plugin
pnpm verify:plugin
```

Load `apps/extension/.output/chrome-mv3-dev-market` directly and reload it after rebuilding. To test a rebuilt Gateway with the same version, end all MCP sessions using that Hub so it exits, then restart the assistants. The default adapter marketplace points to a separate development service at `http://127.0.0.1:4173`. Native tools and local adapter imports work without it.

### WebMCP Playground

With the updated Gateway running, open the [bundled Playground](http://127.0.0.1:17890/playground/). If unavailable, update the plugin, restart the Gateway and check for a conflict on local port 17890. Developers can still run `pnpm fixture` for the [standalone fixture](http://127.0.0.1:8787/). Reloading resets the demo data.

Playground adds English and Chinese, light and dark themes, a paginated product search and recovery guidance. Switching languages resets the example.

### Distribution

Commit regenerated plugin files alongside their source changes. Publish a GitHub Release tagged `vX.Y.Z` matching the package version. The [workflow](.github/workflows/distribute.yml) checks plugin drift and uploads both ZIPs to that release.

[Architecture](ARCHITECTURE.md) · [Security](docs/SECURITY.md) · [Protocol](docs/PROTOCOL.md) · [Adapter SDK](docs/adapter-sdk.md) · [Testing](docs/TESTING.md) · [Dependencies](TECH_STACK.md) · [Agent guide](plugins/agent-tabset/skills/agent-tabset/SKILL.md)
