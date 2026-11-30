<div align="center">
  <img src="assets/icons/amadeus-icon-192.png" alt="Amadeus Logo" width="108" height="108" />
  <h1>Amadeus</h1>
  <p><strong>集长期记忆、MCP 连接器与外部编程助手共生于一体的 Windows 原生单会话 Personal Agent</strong></p>

  <p>
    <a href="https://github.com/whyself/amadeus/releases"><img src="https://img.shields.io/badge/release-v0.1.0--alpha.1-265CFF?style=flat-square" alt="Release v0.1.0-alpha.1" /></a>
    <img src="https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4?style=flat-square" alt="Windows 10/11" />
    <img src="https://img.shields.io/badge/runtime-Bun%20%3E%3D%201.4-FBF0DF?style=flat-square&logo=bun&logoColor=1B1F24" alt="Bun >= 1.4" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1F8A5B?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/whyself/amadeus/actions/workflows/ci.yml"><img src="https://github.com/whyself/amadeus/actions/workflows/ci.yml/badge.svg" alt="CI Status" /></a>
  </p>

  <p>
    <a href="#界面预览">界面预览</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#配置说明">配置说明</a> ·
    <a href="#常用命令与快捷键">命令与快捷键</a> ·
    <a href="#架构概览与文档索引">架构与文档</a>
  </p>
</div>

---

## 界面预览

> 以下动图与界面截图均使用内置渲染器基于脱敏演示数据生成。

<div align="center">
  <img src="assets/showcase/amadeus-boot.gif" alt="Amadeus 启动粒子汇聚与就绪态动画" width="760" />
  <br />
  <sub>启动粒子汇聚、流光扫过与平滑进入交互就绪态（Obsidian 暖墨炭纸主题）</sub>
</div>

<br />

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/showcase/chat-paper.png" alt="Paper 浅墨晨纸主题多轮对话" />
      <br />
      <sub><strong>Paper 浅墨晨纸</strong> · 表格排版、工具分组折叠与 <code>Ctrl+Click</code> 底栏链接预览</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/showcase/chat-obsidian.png" alt="Obsidian 暖墨炭纸主题展开思考链与工具明细" />
      <br />
      <sub><strong>Obsidian 暖墨炭纸</strong> · <code>Ctrl+O</code> 全局展开思考过程与逐条工具入参摘要</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/showcase/panel-mind.png" alt="/mind 长期记忆管理面板" />
      <br />
      <sub><strong>长期记忆 <code>/mind</code></strong> · 四项记忆开关、专题检索库统计与全屏文档阅读</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/showcase/panel-model.png" alt="/model 多协议模型与思考档位热切换面板" />
      <br />
      <sub><strong>模型热切换 <code>/model</code></strong> · 跨协议模型档案与思考档位实时切换并记忆偏好</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/showcase/panel-mcp.png" alt="/mcp 外部工具连接器与 OAuth 引导面板" />
      <br />
      <sub><strong>连接器 <code>/mcp</code></strong> · 本地/远端工具服务状态管理与 OAuth 设备码授权引导</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/showcase/panel-herdr.png" alt="/herdr 外部编程助手协作面板" />
      <br />
      <sub><strong>外部助手 <code>/herdr</code></strong> · 本机与远端编程助手状态一览、阻塞置顶高亮与沉浸接管</sub>
    </td>
  </tr>
</table>

---

## 核心特性

- **单会话长期伴随与事件溯源**
  围绕单一持久主会话持续工作，全部交互以追加写（Append-Only）JSONL 事件日志持久化，图片以内容哈希 Blob 外置存储。配合静态提示前缀冻结与两段递进式上下文减压（优先清理陈旧工具大输出，必要时生成结构化交接摘要并切入新日志段），兼顾缓存命中率与跨周跨月的连续对话能力。

- **分层长期记忆与后台 Daydream**
  将长期记忆划分为人格与风格设定（`SOUL.md`）、核心索引（`MEMORY.md`）与专题文档（`topics/`），写入前执行先读后改与去重校验以防记忆膨胀。后台 Daydream 自动增量整理记忆并支持索引本地外部编程助手会话历史，在 `/mind` 面板中可直接开关策略、全屏阅读与原地轻编辑。

- **多协议模型热切换**
  原生支持 Anthropic Messages、OpenAI Completions 与 OpenAI Responses 三类协议，内置首字前自动重试与上下文窗口溢流预警。运行期通过 `/model` 居中面板或 `/effort` 实时切换模型档案与思考档位，自动持久化上次选择。

- **原生 Windows 终端体验**
  基于 OpenTUI 构建 Paper（浅墨晨纸）、Cobalt（钴蓝夜幕）、Obsidian（暖墨炭纸）三套内置主题；内置零 PowerShell 依赖的原生 WinRT 桌面通知与 `/notify test` 投递诊断、原生剪贴板图片粘贴（`Alt+V`）、拖入本地文件、`@` 近期文件与路径联想、拖选自动复制，以及 `Ctrl+Click` 安全打开网址与本机文件（含域名伪装二次确认与可执行/UNC 路径拦截）。

- **开放生态与安全边界**
  所有扩展能力通过统一运行基座以插件形式热插拔：包含通用 MCP 连接器（支持 `stdio` 与 `streamable-http`/OAuth）、Herdr 外部编程助手协同（全屏结构化会话流、原位阻塞确认与焦点切回）、定时任务与事件触发器（支持唤醒助手与零 Token 纯提醒）及独立联网检索工具。运行时通过只收紧不放宽的权限门禁与工作区路径策略兜底，外部插件只能维持或进一步收紧操作权限。

---

## 快速开始

### 方式一：下载 Windows 便携版（推荐尝鲜）

1. 前往 [GitHub Releases](https://github.com/whyself/amadeus/releases) 下载最新 `amadeus-win-x64.zip`（可对照同页 `SHA256SUMS.txt` 校验完整性）。
2. 解压至任意本地目录，参照包内 `.env.example` 配置模型环境变量，或在 `~/.amadeus/models.yaml` 中配置多模型档案。
3. 在 Windows Terminal 中运行：

```powershell
.\amadeus.exe
```

可通过 `.\amadeus.exe --version` 与 `.\amadeus.exe --help` 查看版本与启动参数。

### 方式二：从源码运行（开发者）

环境要求：Windows 10/11、[Bun](https://bun.sh/) `>= 1.4.0`。

```powershell
git clone https://github.com/whyself/amadeus.git
cd amadeus
bun install
Copy-Item .env.example .env
# 编辑 .env 填入模型接口与 API Key，或配置 ~/.amadeus/models.yaml
bun run tui
```

---

## 配置说明

Amadeus 支持单模型环境变量启动与多模型档案热切；在 `models.yaml` 中推荐使用 `${env:...}` 引用环境变量以隔离密钥，MCP 的 OAuth 令牌保存在本机私有凭证文件中：

| 配置项 | 默认路径 | 仓库示例 | 说明 |
| :--- | :--- | :--- | :--- |
| 基础环境变量 | `.env`（工作区根目录） | [`.env.example`](.env.example) | 默认协议、接口地址、API Key、上下文窗口与权限模式 |
| 多模型档案 | `~/.amadeus/models.yaml` | [`examples/models.yaml`](examples/models.yaml) | 跨 Anthropic / OpenAI Completions / Responses 多档案与思考档位，推荐使用 `${env:...}` 引用密钥 |
| MCP 连接器 | `~/.amadeus/mcp.json` | [`examples/mcp.json`](examples/mcp.json) | 外部 `stdio` / `streamable-http` 工具服务与 OAuth 配置 |

> [!TIP]
> **Playwright 浏览器后台标签组（不抢前台焦点）**
> 在 Windows 上接入 Playwright MCP 时，建议在 `~/.amadeus/mcp.json` 中结合浏览器扩展参数 `--extension`、`--background` 并为 Node 进程设置 `NODE_OPTIONS=--dns-result-order=ipv4first`，使页面自动化在独立后台标签组静默执行、不打断当前终端焦点。使用该模式需保持 Chrome/Edge 已在运行，否则首次触发时会拉起新浏览器窗口。完整示例见 [`examples/mcp.json`](examples/mcp.json)。

---

## 常用命令与快捷键

### 斜杠命令

在输入框输入 `/` 可触发一级与多级参数联想，无参面板命令打开居中浮层，带参则直达对应子命令：

| 指令 | 用法 | 说明 |
| :--- | :--- | :--- |
| `/model` | `/model [profileId]` | 打开模型与思考档位居中面板，或直接切换指定模型档案 |
| `/effort` | `/effort [level]` | 切换当前激活模型的思考档位 |
| `/mode` | `/mode [default\|full_access]` | 切换默认审批模式与自动放行模式并记住偏好（`full_access` 仍受路径策略与硬拒绝规则约束） |
| `/mind` | `/mind [sync\|status]` | 打开长期记忆面板（四项开关与文档阅读），或后台触发 Daydream 整理同步 |
| `/mcp` | `/mcp [status\|reconnect <serverId>]` | 打开 MCP 连接器面板管理服务启停、重连与 OAuth 登录登出，或按服务 ID 直连重连 |
| `/herdr` | `/herdr [list\|status]` | 打开外部编程助手选择器，进入全屏沉浸会话或切回原窗口焦点 |
| `/schedule` | `/schedule [list\|reload]` | 打开定时任务与事件触发器面板，查看倒计时、删除或重载磁盘规则 |
| `/plugins` | `/plugins` | 查看已装配插件状态并热启用或热停用 |
| `/notify` | `/notify [on\|off\|test]` | 开关 Windows 原生桌面通知与终端响铃，或发送诊断测试通知 |
| `/theme` | `/theme [paper\|cobalt\|obsidian]` | 在浅墨晨纸、钴蓝夜幕、暖墨炭纸三套主题间切换 |
| `/compact` | `/compact` | 手动执行上下文减压（视上下文压力清理陈旧工具输出，或生成摘要并切换新日志段） |
| `/copy` | `/copy` | 一键复制最近一条助手回复文本 |
| `/help` | `/help` | 查看当前可用指令、子命令用法与快捷键速查 |
| `/exit` | `/exit` | 平滑退出 Amadeus TUI |

### 常用快捷键与鼠标交互

| 操作 | 作用 |
| :--- | :--- |
| `Enter` | 空闲时发送消息；助手运行中自动进入本地排队（空闲后按序投递） |
| `Ctrl+Enter` / `Ctrl+G` | 立即插话，中止当前回合后发送新消息 |
| `Shift+Enter` / `Alt+Enter` / `Ctrl+J` | 输入框内换行 |
| `↑`（输入框为空且存在排队消息时） | 将队尾消息撤回输入框继续修改；无排队时翻找历史输入 |
| `Ctrl+O` | 全局展开或收起工具调用明细与完整思考链 |
| `Alt+V` | 从 Windows 剪贴板读取并附加截图或文件 |
| `@` | 联想 Windows 近期文件与本地路径补全（亦支持直接拖入文件） |
| `Ctrl+Click` | 安全打开消息流与面板中的网址或本机图片/文档（悬停时底栏实时预览目标） |
| 鼠标拖选 / `Ctrl+C` | 拖选松手自动复制；无选区时按 `Ctrl+C` 依次清空输入、中止当前回合或两段确认退出 |
| 鼠标中键点击消息流 | 开启中键快滑（移动鼠标调速，再次点击或按 `Esc` 退出） |
| `PageUp` / `PageDown` / `Ctrl+Home` / `Ctrl+End` | 翻页滚动与跳转对话首尾 |
| `Esc` | 清除选区、关闭浮层或紧急中止当前思考与工具执行 |

---

## 架构概览与文档索引

```mermaid
flowchart TB
  TUI["Windows 原生终端界面（三主题交互 · 剪贴板 · WinRT 通知 · 安全链接）"]
  HOST["单会话运行基座（统一事件流 · 审批桥接 · 插件生命周期）"]

  subgraph PLUGINS["扩展插件生态（按需热插拔）"]
    direction LR
    MIND["长期记忆 Mind"]
    MCP["连接器 MCP"]
    HERDR["外部助手 Herdr"]
    SCH["定时与事件 Scheduler"]
    WEB["联网工具 Web Tools"]
  end

  subgraph KERNEL["单模型微内核与持久化底座"]
    direction LR
    LOOP["微内核循环"]
    PROV["多协议模型适配"]
    CTX["上下文减压引擎"]
    ES["追加写事件溯源"]
    PERM["权限门禁与钩子"]
  end

  TUI <--> HOST
  HOST <--> PLUGINS
  HOST <--> KERNEL
```

### 核心架构文档

| 文档 | 说明 |
| :--- | :--- |
| [Agent Loop](docs/architecture/agent-loop.md) | 单模型微内核循环、流式归并与工具调度边界 |
| [Event Sourcing](docs/architecture/event-sourcing.md) | 追加写 JSONL 事件溯源、图片 Blob 外置与会话投影 |
| [Model Provider](docs/architecture/model-provider.md) | Anthropic / OpenAI 多协议适配、模型配置与首字前重试 |
| [Tool Permission Hook](docs/architecture/tool-permission-hook.md) | 工具注册、只收紧不放宽权限门禁、路径策略与生命周期钩子 |
| [Context Engine](docs/architecture/context-engine.md) | 静态前缀冻结、超长输出落盘截断与两段递进上下文减压 |
| [Session Host](docs/architecture/session-host.md) | 单会话运行基座、统一事件流、审批桥接与插件扩展 API |
| [TUI](docs/architecture/tui.md) | OpenTUI 终端界面架构、状态归约、键鼠仲裁与 Windows 平台适配 |

### 扩展插件文档

| 文档 | 说明 |
| :--- | :--- |
| [Mind](docs/plugins/mind.md) | 分层长期记忆、先读后改去重、Daydream 整理与外部历史检索 |
| [MCP Client](docs/plugins/mcp-client.md) | 通用 MCP 客户端、多传输接入与 OAuth 设备授权流程 |
| [Herdr](docs/plugins/herdr.md) | 外部编程助手多机发现、全屏会话接管与原位阻塞响应 |
| [Scheduler](docs/plugins/scheduler.md) | 定时任务、插件事件触发器、熔断保护与零 Token 纯提醒 |
| [DS Web Tools](docs/plugins/ds-web-tools.md) | 独立联网检索与页面抓取插件及原生联网冲突协调策略 |

---

## 本地开发与打包

```powershell
bun run typecheck       # 严格 TypeScript 类型检查（tsc --noEmit）
bun run lint            # 静态代码检查（oxlint）
bun run check:arch      # 校验类型底线、安全红线与内核/插件单向依赖边界
bun run check:arch-docs # 校验核心与插件架构文档格式及代码路径
bun test                # 运行全量自动化测试
bun run build:win       # 构建 Windows x64 便携包（dist/amadeus-win-x64.zip 与 SHA256SUMS.txt）
```

---

## 许可协议

本项目采用 [MIT License](LICENSE) 开源许可，版本变更记录请参阅 [CHANGELOG.md](CHANGELOG.md)。
