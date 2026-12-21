# <img src="apps/extension/public/logo.svg" width="36" height="36" align="absmiddle" alt="" /> AgentTabset

[English](README.md) · 简体中文

AgentTabset 让 MCP 智能体在你正在使用的 Chrome 中工作。每个任务对应一个标签页组。智能体可以发现并调用网页提供的原生 WebMCP 工具，或使用你审核过的适配器。你可以在侧边栏查看、暂停和结束任务。

[安装](#安装浏览器扩展和智能体插件) · [尝试第一个任务](#尝试第一个任务) · [设置](#设置) · [排查问题](#排查问题) · [本地开发](#本地开发)

## 工作原理

```mermaid
flowchart LR
  A["MCP 客户端"] <-->|stdio| G["Gateway + Hub"]
  G <-->|本机认证连接| W["Chrome 扩展"]
  W --> T["任务标签页"]
  T --> N["原生 WebMCP"]
  T --> R["已审核的适配器"]
  style W fill:#1756df,color:#fff,stroke:#1643cf
```

本地网关将客户端连接到 Chrome。每次调用工具前，扩展都会核对任务归属、标签页是否仍在组内、当前文档、网站授权和工具身份。

**网站授权包括写入权限。** 建议先授权一个可信网站。页面没有工具时会明确返回结果，不会改用截屏、DOM 自动化或任意 JavaScript 执行。

## 安装浏览器扩展和智能体插件

需要 Chrome 140.0.7339.207 或更高版本、Git，以及能从终端运行的 Node.js 24 或 25。推荐 Node.js 24。原生 WebMCP 还需要浏览器和目标网页支持。

<details>
<summary>1. 加载 Chrome 扩展</summary>

从 [GitHub Releases](https://github.com/crypto-2042/agent-tabset/releases/latest) 下载 `agent-tabset-chrome-vX.Y.Z.zip` 并解压。在 `chrome://extensions` 中开启开发者模式，点击“加载已解压的扩展程序”，选择包含 `manifest.json` 的目录。

</details>

<details>
<summary>2. 安装智能体插件 · Codex、Claude Code、CodeBuddy Code、WorkBuddy 或 Qoder</summary>

可按下方说明在线安装智能体插件。离线安装请解压同版本的 `agent-tabset-plugin-vX.Y.Z.zip`，保留隐藏目录。添加本地插件市场时选择解压根目录，直接导入插件时选择其中的 `plugins/agent-tabset`。已包含 Gateway 和 Skill，仍需 Node.js。请先移除重复的 MCP 注册。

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

注册后请保留本地仓库目录。

```sh
git clone https://github.com/crypto-2042/agent-tabset.git
cd agent-tabset
codebuddy plugin marketplace add ./
codebuddy plugin install agent-tabset@agent-tabset
```

</details>

<details>
<summary>WorkBuddy</summary>

WorkBuddy 5.13.2 可分别添加 MCP 和技能。解压同版本的插件 ZIP 或克隆本仓库，保留目录供 WorkBuddy 启动网关。

1. 打开 **专家·技能·连接器 → 连接器 → 自定义连接器 → 添加 MCP**。将下面的配置合并到现有 JSON，保留其他服务。将 `args` 中的示例路径替换为本机文件的绝对路径。如果找不到 `node`，将 `command` 改成 Node.js 可执行文件的绝对路径。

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

2. 保存配置。已有配置的用户请确认 `AGENT_TABSET_CLIENT` 为 `workbuddy`，重启 MCP 服务并新建会话。历史任务保留创建时的身份。
3. 打开 **专家·技能·连接器 → 技能 → 添加技能 → 上传技能**，拖入包含 `SKILL.md` 的 `plugins/agent-tabset/skills/agent-tabset` 文件夹。
4. 完成下方配对后，在 **设置 → 网关 → 在线助手** 中确认显示 WorkBuddy。

</details>

<details>
<summary>Qoder</summary>

先运行 `git clone https://github.com/crypto-2042/agent-tabset.git` 下载仓库。已有本地副本可直接使用。

**Qoder CLI**（已用 1.1.7 验证）：在仓库根目录运行以下命令。

```sh
qodercli plugin validate ./plugins/agent-tabset
qodercli plugin install ./plugins/agent-tabset
qodercli plugin list
```

校验结果应包含 `skills` 和一个 MCP 服务。安装后应看到 `agent-tabset@local` 的状态为 `enabled`。

**[Qoder IDE](https://docs.qoder.com/extensions/plugins)**：打开 **Settings → Plugins → Marketplace → + Create Plugin**，选择从本地文件夹导入，选中仓库内的 `plugins/agent-tabset`。导入后检查插件详情是否同时列出 Skill 和 MCP 服务。

</details>

</details>

<details>
<summary>3. 连接本地网关</summary>

新建会话，让智能体调用 `browser_status`。通过 Chrome 工具栏弹窗打开 **Settings → Gateway → Connect local Gateway**，按提示允许访问本机回环地址。

</details>

## 尝试第一个任务

连接助手后，打开 Chrome 工具栏弹窗，选择 **用模拟数据体验 AgentTabset**。在支持原生 WebMCP 的 Chrome 中，复制第一个提示词给已配对的助手。按提示检查网站权限，在新任务标签页中确认数值从 42 变为 43。还可以尝试跨页模拟下单和分页搜索。示例不需要登录或单独启动开发服务。

在其他网站，打开弹窗查看 **页面能力**，了解工具示例和可能修改数据的工具数量。预览不代表已授权，风险提示取决于网站和适配器的声明。展开 **生成当前页面的任务提示词**，检查路径是否含有隐私信息，再点击 **复制提示词**。提示词会移除账号密码、查询参数及片段，可能打开不同的页面。粘贴给助手后，它会在新任务中检查工具并等待指示。

## 查看页面工具与任务进度

```mermaid
flowchart LR
  A["进行中"] -->|暂停| P["已暂停"]
  P -->|恢复| D["重新发现工具"]
  A -->|完成| C["已结束"]
  C -->|原会话续做| D
  D --> A
  style A fill:#1756df,color:#fff,stroke:#1643cf
```

- **工具栏角标** 显示当前页面的原生 WebMCP 工具数，任务中的页面还会加上已发现的适配器工具。普通网页也能显示角标，前提是 Chrome 已允许扩展访问该网站。如果没有角标，点击扩展图标可临时预览当前页面。网页稍后才注册工具时，可在弹窗中刷新。预览不会调用工具或创建任务。
- 弹窗的 Native 和 Market 标签分别显示原生工具数和适配器提供的工具数。Market 后的括号表示匹配当前页面的已安装适配器数量。停用的适配器计入安装数，工具不计入。刷新市场目录后，在 **设置 → 适配器** 查看可用更新，核对权限差异后手动确认。
- **进行中** 的任务可直接暂停。暂停会阻止后续网页操作并尝试取消在途请求，已经发生的修改不会撤销。恢复后，助手需要重新发现工具。要手动结束任务，打开“任务详情”并确认“完成”，标签页会保留。
- **已结束** 的任务按目标、助手提供的计划和实际执行步骤展示。涉及多个页面时会列出页面。若需续做，请在原助手会话中继续同一任务，并保留至少一个仍在任务组中的标签页。单独删除任务会关闭仍在该任务组内的标签页。

### 任务结果与工作空间恢复

助手完成任务时可以提交最多 500 个字符的结果摘要。“已结束”列表会标明摘要由助手提供。摘要保存在本机任务历史中，请勿包含隐私数据或密钥。续做任务时旧摘要会清除。手动完成或助手没有提供摘要时，仅展示已有记录。请同时更新扩展和智能体插件，以支持新的可选字段。

- 历史任务以编号展示执行步骤，继续任务需回到原助手会话。在进行中的任务详情展开 **保存或恢复工作空间**，核对路径后选择 **置顶并保存页面**。最多保留 20 条不同的地址，移除查询参数和片段。路径仍可能包含隐私信息。可按已保存的主机名搜索历史任务。
- 暂停的任务可经确认打开缺失页面。未保存路径且没有打开的页面时，仅能使用已加载记录中的网站首页。页面表单和登录状态取决于网站。复制模板后可交给助手创建新任务。

## 设置

点击工具栏弹窗或侧边栏右上角的齿轮打开设置。操作成功后，提示会自动消失。失败时可查看错误信息并手动关闭。

在 **Settings → Language and theme（设置 → 语言与主题）** 中可选择英文（默认）或简体中文，主题支持跟随系统（默认）、浅色和深色。改动会即时同步到已打开的扩展页面。

- **网关** 显示已配对地址和连接状态。**在线助手** 按 MCP 会话列出图标、名称、编号、调用中或空闲状态及最近响应时间。请求数按浏览器响应计，包含工具调用和错误。切换助手或重连扩展会保留计数，会话退出后移除该行。同步更新扩展与网关后，多个助手可以在各自的任务中并行调用工具。同一任务内的工具发现和调用按顺序执行，需要激活标签页的调用轮流使用前台。单个助手断开时只暂停它自己正在运行的任务。各助手仍共享 Chrome 的登录状态和网站授权。
- **适配器** 显示已安装总数，每页 5 个。点击条目查看网站范围、工具和来源，或停用、移除适配器。按 Esc 可关闭详情。移除适配器后，共享的网站授权仍会保留。
- **网站访问权限** 中，点击“为网站授权”，输入主机名，确认协议、子域名和弹窗选项。Chrome 的网站授权覆盖该协议下的所有端口。单独授权的网站按每页 12 条显示，可搜索主机名或协议。
- **高级** 集中管理调试模式和应用市场下载。仅配置了市场地址的版本会显示下载选项。开启下载后，安装包仍需经过校验和人工审核。
- **关于** 显示当前扩展版本，并提供项目主页、发行说明和安全模型的链接。

### 查找和审核适配器

在 **设置 → 高级** 输入兼容的 WebMCP Market 的 HTTP 或 HTTPS 站点地址（如 `http://192.168.1.5:4173`），点击 **使用此市场** 并授权。每次启用一个市场，切换后请刷新已打开的市场页面。可在 Chrome 网站权限中撤销授权。允许应用市场下载后，点击 **刷新适配器目录**。再次打开扩展弹窗时，如果没有适用的已安装适配器，弹窗会按当前主机名从本地目录中推荐最多三项。点击可查看市场详情，安装仍需审核。市场更新后需要重新刷新目录。

在市场详情页点击安装，即可在当前标签页内审核安装包。按 Esc 可取消。安装成功后会短暂显示提示。如果仍需处理权限，弹窗会保留操作说明。

### 任务窗口

在 **设置 → 高级** 中勾选 **为新 AI 任务使用专用窗口**。新任务分别分组，已有分组保持原位。可从侧边栏聚焦页面。任务结束后保留页面，可在历史记录中选择清理。

在 **设置 → 高级** 开启专用窗口后，可按助手会话分窗。不同窗口仍共用 Chrome 用户配置、登录状态和网站权限。

### 标签页激活策略

在 **设置 → 高级 → 标签页激活策略** 中选择原生 WebMCP 和适配器调用的行为。新建任务标签页默认在后台打开。

| 策略             | 只读工具         | 写入、重大操作或未声明只读 |
| ---------------- | ---------------- | -------------------------- |
| 智能激活（默认） | 保持当前标签页   | 切换到目标标签页           |
| 始终激活         | 切换到目标标签页 | 切换到目标标签页           |
| 后台优先         | 保持当前标签页   | 保持当前标签页             |

三种模式都不会因工具调用而主动将 Chrome 窗口切到前台。侧边栏的聚焦按钮和显式的 `browser_tab_focus` 会请求窗口前置。调用时检测到的新标签页沿用该工具的策略，网站和 Chrome 自身仍可能切换标签页。工具的只读声明只用于选择策略，授权仍包含写入权限。若工具要求页面可见，请先核对上次操作结果，避免重复提交。

## 排查问题

连接异常时，打开 **设置 → 网关** 即可查看自动诊断结果。检查结果包括配对、本机连接、助手认证、适配器完整性和用户脚本状态。若显示“等待发起任务”，请在助手中发起浏览器任务。诊断只检查本地状态，不会申请权限、重连或在网页上执行操作。

| 连接状态           | 操作                             |
| ------------------ | -------------------------------- |
| `unpaired`         | 在设置中连接本地网关。           |
| `disconnected`     | 保持客户端运行，重新打开设置。   |
| `waiting_for_task` | 开始一个任务以完成浏览器认证。   |
| `authenticated`    | 检查目标网站的授权和工具可用性。 |

在 **设置 → 网关** 检查配对状态。连接中断时可查看重试次数、下次尝试时间和错误类型。恢复连接后请由原助手继续任务并重新发现工具。

如果提交后超时或结果不明确，请点击“打开页面核对结果”检查原页面。该按钮只在原页面仍属于当前任务时可用，不会重新提交。请先核实结果再决定下一步。

**排查问题** 时，在 **设置 → 高级** 打开“显示开发者详情”。失败步骤会显示失败阶段、转换前的错误码、可识别的异常类型，以及调用前标签页在所在窗口内是否激活。旧记录可能没有这些信息。在任务卡片中选择“查看调用记录”并展开“事件日志”，按工具名、调用 ID 或错误码筛选，也可只看错误。日志仅包含已加载的事件，每行一条 JSON 记录。分享前请检查工具名和标识符。调试模式也会开放本地适配器导入。

## 本地开发

使用 `package.json` 指定的 pnpm 版本，在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm build:plugin
pnpm verify:plugin
```

浏览器直接加载 `apps/extension/.output/chrome-mv3-dev-market`，重新构建后点击“重新加载”。测试同版本的网关改动时，先结束所有连接此网关的 MCP 会话，让旧 Hub 退出，再启动各助手。默认适配器市场指向独立的开发服务 `http://127.0.0.1:4173`。使用原生工具或本地导入适配器时无需启动市场。

### WebMCP Playground

连接新版 Gateway 后可打开[内置体验页](http://127.0.0.1:17890/playground/)。若打不开，请更新助手插件并重启网关，检查本机 17890 端口是否被占用。开发者仍可用 `pnpm fixture` 启动[独立测试页](http://127.0.0.1:8787/)。刷新页面会重置模拟数据。

Playground 支持中英文和主题选择，新增分页搜索和恢复提示。选择语言会刷新示例。

### 发布

发布与包版本一致的 `vX.Y.Z` GitHub Release 时，[工作流](.github/workflows/distribute.yml) 会校验已提交的插件产物并上传两个 ZIP 附件。

[架构](ARCHITECTURE.md) · [安全](docs/SECURITY.md) · [协议](docs/PROTOCOL.md) · [适配器 SDK](docs/adapter-sdk.md) · [测试](docs/TESTING.md) · [依赖](TECH_STACK.md) · [智能体指南](plugins/agent-tabset/skills/agent-tabset/SKILL.md)
