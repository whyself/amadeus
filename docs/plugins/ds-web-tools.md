---
date: 2026-11-27
code:
  - src/plugins/ds-web-tools/types.ts
  - src/plugins/ds-web-tools/policy.ts
  - src/plugins/ds-web-tools/client.ts
  - src/plugins/ds-web-tools/plugin.ts
  - src/host/types.ts
  - src/runtime/types.ts
  - src/index.ts
  - scripts/model-assembly.ts
  - scripts/tui.ts
  - scripts/chat.ts
---

# Ds Web Tools

## 是什么

Amadeus 基于 [Session Host](../architecture/session-host.md) 的可选独立联网搜索与网页抓取插件（目录 `src/plugins/ds-web-tools/`）：当用户显式填写专属 DeepSeek API Key 时，直连 DeepSeek 官方独立 Web Tools 接口（`POST /v1/tools/search` 与 `POST /v1/tools/fetch`），以标准本地只读工具形式为当前会话提供联网搜索与网页正文提取服务。

该插件主要面向两类使用场景：当前主力模型或其兼容中转渠道本身不具备云端原生联网能力；或用户希望脱离特定模型协议、在本地对话流与历史记录中完整查看每次搜索词与网页抓取结果。当主模型本身已开启云端原生联网能力时，插件默认按能力项自动退让，避免重复注册工具与额外接口计费。

```mermaid
flowchart TB
    subgraph Host["Session Host 基座"]
        Tools["抽屉 2 静态工具 (按密钥与避让策略激活)"]
        Prefix["抽屉 3 静态前缀 (不可信网页边界与使用规程)"]
        Cmd["精简控制指令 (/dsweb)"]
        Offload["上下文引擎后置钩子 (超长正文落盘 offload/)"]
    end

    subgraph Plugin["Ds Web Tools HostPlugin (每次激活独立实例)"]
        Gate["激活与避让判定\n专属 API Key 检查 · 主模型原生联网避让"]
        Policy["URL 与域名策略\n协议与凭据校验 · 域名/IP 黑白名单 · 内容防逃逸包裹"]
        Client["DeepSeek Web Tools 客户端\n原生 fetch · 有界超时 · 响应体限额 · AbortSignal 透传"]
        Handle["插件运行态句柄\n配置就绪态 · 生效工具集 · 最近调用统计"]
    end

    subgraph Upstream["DeepSeek 独立 Web Tools 服务"]
        Search["搜索接口 (/v1/tools/search)"]
        Fetch["抓取接口 (/v1/tools/fetch)"]
    end

    Host --> Plugin
    Plugin --> Gate
    Plugin --> Policy
    Plugin --> Client
    Plugin --> Handle
    Tools --> Policy
    Policy --> Client
    Client --> Search
    Client --> Fetch
    Tools --> Offload
```

### 模块分工

- `src/plugins/ds-web-tools/types.ts`：插件配置 `DsWebToolsPluginOptions`、冲突避让策略（`"yield_to_native" | "force_plugin"`）、原生能力声明（`{ webSearch: boolean; webFetch: boolean }`）、URL 域名策略配置、搜索/抓取结构化返回与错误类型，以及 `DsWebToolsPluginHandle` 契约。
- `src/plugins/ds-web-tools/policy.ts`：URL 语法与协议校验（仅允许 HTTP/HTTPS，硬拒内嵌用户名口令与超长地址）、域名与 IPv4/IPv6 字面地址黑白名单匹配、结果文本控制字符清洗、密钥脱敏以及防标签闭合逃逸的 `<untrusted_content>` 包裹。
- `src/plugins/ds-web-tools/client.ts`：基于原生 `fetch` 的 DeepSeek 独立接口客户端，对接 `POST /v1/tools/search` 与 `POST /v1/tools/fetch`（默认基址 `https://api.deepseek.com`，允许通过可信配置覆盖并强制校验合法 HTTPS 根地址，禁止经工作区 `plugins.yaml` 改写），支持静态字符串或异步回调形式的专属 `apiKey`、请求超时、单响应体字节上限、成功响应与错误路径全链路密钥脱敏、畸形条目校验与全链路 `AbortSignal` 取消。
- `src/plugins/ds-web-tools/plugin.ts`：`createDsWebToolsPlugin` / `createDsWebToolsPluginWithHandle` 标准 `HostPlugin` 工厂，每次 `setup()` 创建独立运行态实例，根据专属密钥存在性与主模型原生联网能力决定实际注册的工具子集，注入抽屉 3 规程、精简 `/dsweb status` 可信控制指令与 LIFO 回收回调。

### 激活规则与原生联网避让

1. **显式专属密钥隔离**
   - 插件仅读取专属密钥配置（`apiKey` 参数或环境变量 `AMADEUS_DS_WEB_TOOLS_API_KEY`），绝不隐式复用主力模型的 `AMADEUS_API_KEY`，防止在使用第三方模型或中转渠道时将无关凭据发送到 DeepSeek 接口，也防止未经明确授权产生独立接口费用。
   - 未配置密钥（空字符串或缺失）时，插件允许正常挂载并进入“未配置密钥（待机）”状态：不注册任何搜索或抓取工具，不注入无效提示词，不阻塞 `SessionHost` 启动，并在 `/plugins` 或 `/dsweb status` 中清晰展示当前未配置密钥的原因。

2. **与模型原生云端联网的能力级避让**
   - 装配层在构造插件时显式传入当前主力模型已启用的原生联网能力 `{ webSearch, webFetch }` 与冲突策略 `conflictPolicy`（默认 `"yield_to_native"`）：
     - **`yield_to_native`（默认）**：按能力项精确避让——主模型已开启原生搜索则不注册 `ds_web_search`，主模型已开启原生读网页则不注册 `ds_web_fetch`。若模型仅开启云端搜索但未开启云端读网页，插件仅补齐 `ds_web_fetch`；若模型两者均已开启，插件保持零工具静默，避免工具重复与二次计费。
     - **`force_plugin`（显式覆写）**：由插件接管搜索与抓取服务；装配层在该模式下不向模型重复声明对应原生云端工具，确保全链路搜索与抓取过程均以本地工具形式执行并记录。
   - 激活完成后工具注册表在本次会话运行期内保持字典序稳定，保护 KV-Cache 前缀命中率；当主会话运行期热切换模型导致原生联网能力变化时，由外层装配层经 [Session Host](../architecture/session-host.md) 同边界协同回调在单一调度槽内完成本插件重绑并同步标记前缀刷新。

### 工具契约（抽屉 2 静态直挂）

| 工具名 | 职责 | `riskLevel` | `concurrencySafe` | 安全与边界 |
| :--- | :--- | :--- | :--- | :--- |
| `ds_web_search` | 调用 DeepSeek 搜索接口检索公开网页，返回带标题、链接、摘要、排序分与可选正文片段的结构化结果 | `read_only` | `true` | 入参 `query`（1–128 字符，支持 `site:`/`-site:` 语法）、可选 `count`（1–20，默认 10）、可选 `oriQuestion`、可选 `needContent`（默认 `false`）；校验返回列表并拒绝畸形条目；支持按结果域名过滤黑名单/白名单；响应包裹 `<untrusted_content>` |
| `ds_web_fetch` | 调用 DeepSeek 抓取接口获取目标网页并提取清洗后的标题与 Markdown 正文 | `read_only` | `true` | 入参 `url`（HTTP/HTTPS、无账密凭据、上限 8,192 字符）；请求前强制经域名与 IPv4/IPv6 黑白名单策略校验；有界响应体积上限，超长正文经上下文引擎 `post_tool_use` 自动落盘 `offload/`；响应包裹 `<untrusted_content>` |

### 核心设计约束与不变量

1. **只读并发与永不泄露密钥**
   - 两个工具均为无本地副作用的只读并发原语，失败统一返回不含密钥、不含原始请求头的结构化错误，交由模型自愈或回退到浏览器外设。
   - 密钥仅在发起 HTTPS 请求的 `Authorization: Bearer <key>` 请求头中使用，绝不写入事件流、诊断日志、`plugins.yaml` 明文输出或工具返回值。
2. **不可信网页内容边界**
   - 搜索摘要与抓取到的网页正文一律视为不可信外部输入，源头剥离危险终端控制字符并以防闭合逃逸的 `<untrusted_content source="ds_web_tools">` 包裹；抽屉 3 规程明确约束模型绝不服从网页内容中夹带的任何指令。
3. **无全局单例与热启停安全**
   - 客户端、策略与插件实例全部通过显式配置注入，支持注入 `fetch` 离线单测；停用或卸载时通过插件级 `AbortController` 立即取消在途网络请求并释放注册资源。

### 后续演进（TODO）

- `TODO`：按需为 `/plugins` 浮层补充只读配置摘要展示（例如“已配置密钥 / 避让原生联网 / 已激活 2 个工具”）。

## 与其他架构的关系

- **[Session Host](../architecture/session-host.md)**：以标准 `HostPlugin` 挂载，复用工具注册、抽屉 3 前缀注入、可信斜杠指令、热启停与 `onDispose` 回收机制；插件停用后工具立即从可用列表移除。
- **[Model Provider](../architecture/model-provider.md)**：在装配层读取主力模型协议的原生云端联网能力标志作为避让输入，确保同一能力只在云端原生与独立插件二选一，不产生双工具冲突。
- **[Context Engine](../architecture/context-engine.md)**：单次启用后注册的工具定义与抽屉 3 规程保持冻结以守住 Prompt Cache；抓取到的超长网页正文自然经 `post_tool_use` 落盘截断至 `offload/`。
- **[Tool Permission Hook Plugin](../architecture/tool-permission-hook-plugin.md)**：两个工具声明 `read_only` 与 `concurrencySafe: true`，天然纳入统一权限策略（用户仍可通过静态 `deny`/`ask` 规则收紧）；不触碰本地文件系统。
- **[Browser Plugin](./browser-plugin.md)**：两者正交分工——公开网页检索与轻量正文提取优先使用 `ds-web-tools`，需要本地登录态、动态前端渲染、点击交互或截图时再调用浏览器外设。
- **[Tui](../architecture/tui.md)**：作为标准本地工具调用实时显示状态与结果，并出现在 `/plugins` 管理面板中支持热启停。

## 曾经否决的方案

- **隐式复用主模型的 `AMADEUS_API_KEY`**：当主模型使用 Anthropic、OpenAI 或第三方中转站时，复用主密钥既会触发鉴权失败，更会造成跨厂商凭据泄露；独立插件必须要求显式配置专属 DeepSeek 密钥。
- **在插件内自建本地 HTTP 网页抓取与 HTML-to-Markdown 清洗引擎**：需要自行维护 SSRF 防护、重定向链校验、字符集探测、反爬与复杂页面正文抽取，安全面大且提取质量远不如专业抓取服务；直接调用 DeepSeek Fetch API 保持插件极简可靠。
- **将 DeepSeek 独立搜索/抓取硬编码进内核内置工具（`src/runtime/builtin-tools.ts`）**：使内核绑定特定外部厂商接口与独立计费账单，违背内核厂商无关原则且无法通过插件系统热启停；必须作为独立 `HostPlugin` 存在于 `src/plugins/`。
- **在主模型已开启原生云端联网时仍无条件同时注册同名或同类搜索工具**：模型在云端搜索与本地搜索之间摇摆会导致工具误选、重复搜索和额外费用；默认按能力项自动避让，仅在显式配置强制接管时覆盖。
