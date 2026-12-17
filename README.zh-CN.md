# AgentTabset

[English](README.md) · 简体中文

AgentTabset 让 MCP 智能体在你正在使用的 Chrome 中工作。每个任务对应一个标签页组。智能体可以发现并调用网页提供的原生 WebMCP 工具，或使用你审核过的适配器。你可以在侧边栏查看、暂停和结束任务。

**网站授权包括写入权限。** 建议先授权一个可信网站。页面没有工具时会明确返回结果，不会改用截屏、DOM 自动化或任意 JavaScript 执行。

## 安装浏览器扩展和智能体插件

需要 Chrome 140.0.7339.207 或更高版本、Git，以及能从终端运行的 Node.js 24 或 25。推荐 Node.js 24。原生 WebMCP 还需要浏览器和目标网页支持。

1. 从成功的 [GitHub Actions 运行记录](https://github.com/crypto-2042/agent-tabset/actions/workflows/distribute.yml) 下载 **agent-tabset-chrome** 并解压。在 `chrome://extensions` 中开启开发者模式，点击“加载已解压的扩展程序”，选择包含 `manifest.json` 的目录。
2. 按下方对应客户端的说明安装插件。仓库已包含 Gateway 和 Skill，无需另行下载插件压缩包。请先移除重复的 MCP 注册。
3. 新建会话，让智能体调用 `browser_status`。通过 Chrome 工具栏弹窗打开 **Settings → Gateway → Connect local Gateway**，按提示允许访问本机回环地址。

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

注册后请保留本地仓库目录。

```sh
git clone https://github.com/crypto-2042/agent-tabset.git
cd agent-tabset
codebuddy plugin marketplace add ./
codebuddy plugin install agent-tabset@agent-tabset
```

### WorkBuddy

在[插件页面](https://www.codebuddy.cn/docs/workbuddy/Plugins)点击 **+** 添加第三方插件市场，输入仓库地址 `https://github.com/crypto-2042/agent-tabset.git`。在该市场中安装并启用 `agent-tabset`。WorkBuddy 可复用仓库根目录的 `.codebuddy-plugin/marketplace.json`，无需安装 CodeBuddy Code。

### Qoder

先运行 `git clone https://github.com/crypto-2042/agent-tabset.git` 下载仓库。已有本地副本可直接使用。

**Qoder CLI**（已用 1.1.7 验证）：在仓库根目录运行以下命令。

```sh
qodercli plugin validate ./plugins/agent-tabset
qodercli plugin install ./plugins/agent-tabset
qodercli plugin list
```

校验结果应包含 `skills` 和一个 MCP 服务。安装后应看到 `agent-tabset@local` 的状态为 `enabled`。

**[Qoder IDE](https://docs.qoder.com/extensions/plugins)**：打开 **Settings → Plugins → Marketplace → + Create Plugin**，选择从本地文件夹导入，选中仓库内的 `plugins/agent-tabset`。导入后检查插件详情是否同时列出 Skill 和 MCP 服务。

## 尝试第一个任务

> 用 AgentTabset 创建一个任务，打开 https://example.com ，报告页面标题和是否有可用工具。完成任务并保留标签页。

如有提示，在侧边栏授予网站权限。页面没有工具也属于正常情况。要用本地数据体验完整读写流程，请参阅[双页面示例](docs/manual-multi-page-test.md)。继续之前的工作时，让原会话恢复同一个任务，并在仍归属该任务的页面上重新发现工具。

在 **Settings → Language and theme（设置 → 语言与主题）** 中可选择英文（默认）或简体中文，主题支持跟随系统（默认）、浅色和深色。改动会即时同步到已打开的扩展页面。

| 连接状态           | 操作                             |
| ------------------ | -------------------------------- |
| `unpaired`         | 在设置中连接本地网关。           |
| `disconnected`     | 保持客户端运行，重新打开设置。   |
| `waiting_for_task` | 开始一个任务以完成浏览器认证。   |
| `authenticated`    | 检查目标网站的授权和工具可用性。 |

## 本地开发

使用 `package.json` 指定的 pnpm 版本，在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm build:plugin
pnpm verify:plugin
```

浏览器直接加载 `apps/extension/.output/chrome-mv3-dev-market`，重新构建后点击“重新加载”。默认适配器市场指向独立的开发服务 `http://127.0.0.1:4173`。使用原生工具或本地导入适配器时无需启动市场。

插件构建产物与源码一起提交。[工作流](.github/workflows/distribute.yml) 会检查产物一致性并提供 Chrome 下载包。建议扩展与智能体插件保持同一版本。

[架构](ARCHITECTURE.md) · [安全](docs/SECURITY.md) · [协议](docs/PROTOCOL.md) · [适配器 SDK](docs/adapter-sdk.md) · [测试](docs/TESTING.md) · [依赖](TECH_STACK.md) · [智能体指南](plugins/agent-tabset/skills/agent-tabset/SKILL.md)
