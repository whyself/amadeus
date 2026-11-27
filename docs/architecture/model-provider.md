---
date: 2026-11-27
code:
  - src/providers/types.ts
  - src/providers/sse.ts
  - src/providers/retry.ts
  - src/providers/anthropic.ts
  - src/providers/openai-completions.ts
  - src/providers/openai-responses.ts
  - src/providers/factory.ts
  - src/providers/models-config.ts
---

# Model Provider

## 是什么

Amadeus 的单一主力模型接入层：在任意时刻坚持由单一活跃主力模型驱动对话的前提下，按配置通过工厂创建对应协议的 `ModelProvider` 实例，以原生 `fetch` 与轻量 SSE 解析器屏蔽厂商 HTTP/SSE 协议差异，并承接首字前的可恢复传输错误重试；支持声明式多模型预设配置（`models.yaml`，缺失时无缝回退环境变量）与能力驱动的统一思考强度抽象（`ReasoningEffort`），支撑运行期可信热切换。

### 模块分工

- `src/providers/types.ts`：三套协议配置联合类型、`ReasoningEffort` 规范校验、`ProviderError`、`RetryPolicy`、`Retry-After` 解析、跨源重定向拦截与全链路脱敏工具函数。
- `src/providers/sse.ts`：`parseSseStream` 跨分包 UTF-8 文本流式 SSE 帧解析器。
- `src/providers/retry.ts`：`withPreFirstChunkRetry` 首字前有限退避重试包装器（Zero-Emission Guard + 可取消退避等待，并透传 `protocol` 与 `endpointDigest`）。
- `src/providers/anthropic.ts`：`anthropic-messages` 协议出站编码与流式归一化适配器（含 `budget`/`adaptive` 思考映射与同来源不透明推理块回传）。
- `src/providers/openai-completions.ts`：`openai-completions` 协议适配器（兼容 `openai`/`deepseek` 思考方言、缓存与 `maxTokensField` 映射）。
- `src/providers/openai-responses.ts`：`openai-responses` 无状态模式（`store: false`）适配器、双 ID 映射与加密推理项捕获回传。
- `src/providers/factory.ts`：`createModelProvider` 统一配置工厂与协议级思考强度前置校验。
- `src/providers/models-config.ts`：模型预设档案装载器与 `ModelProfileRegistry`，负责解析校验 `~/.amadeus/models.yaml`、`${env:VAR}` 按需凭据解析、无文件时回退既有 `.env` 环境变量、原子重载与轻量委派代理 `createDelegatingModelProvider`。

### 声明式多模型预设配置（`models.yaml`）

1. **文件定位、模块归属与回退规则**
   - 默认配置文件位于 `%USERPROFILE%\.amadeus\models.yaml`（可通过环境变量 `AMADEUS_MODELS_CONFIG` 或启动参数显式覆写）。
   - **模块归属与可实例化边界**：Schema 校验、`${env:VAR}` 凭据解析、脱敏目录与 `ModelResolver` 工厂归属 `src/providers/models-config.ts`，显式接收配置路径/文本与只读环境变量映射（无全局单例）；TUI 启动入口通过 `scripts/model-assembly.ts` 定位实际路径、注入环境并完成多档案热切换与外层插件装配，CLI 调试入口（`scripts/chat.ts`）保留轻量环境变量模式并共享同一套路径保护与 `allowInsecureHttp` 安全基线。
   - **无文件无缝回退**：当配置文件不存在时，自动读取既有环境变量（`AMADEUS_PROTOCOL`、`AMADEUS_BASE_URL`、`AMADEUS_API_KEY`、`AMADEUS_MODEL`、`AMADEUS_CONTEXT_WINDOW`、`AMADEUS_MAX_OUTPUT_TOKENS`、`AMADEUS_SEND_REASONING`、`AMADEUS_NATIVE_WEB_SEARCH` 及可选 `AMADEUS_REASONING_EFFORT`、`AMADEUS_SUPPORTED_EFFORTS`）合成单一默认档案（`id: "default"`）。若配置了 `AMADEUS_REASONING_EFFORT` 且未显式指定 `AMADEUS_SUPPORTED_EFFORTS`，该默认档案的 `supportedEfforts` 自动包含所设档位并执行协议级校验，保证零配置回退闭环。
   - **存在即强校验（Fail-Fast）**：当 `models.yaml` 存在但存在语法错误、未知字段、重复 `id`、非法 URL、非法 `contextWindow` / `maxOutputTokens` 预算关系，或 `defaultEffort` 不在 `supportedEfforts` 内时，直接报错拒绝装载，绝不静默回退环境变量掩盖配置缺陷。启动时当前选中的默认激活档案若缺失凭据，同样 Fail-Fast 报错退出。

2. **档案结构、凭据边界与发送安全**
   - 顶层声明可选默认激活档案 `default`（省略时取列表首项）与有序档案列表 `profiles`。
   - 单条档案包含唯一标识 `id`（匹配 `^[a-z0-9][a-z0-9._:-]{0,63}$`）、可选展示简称 `label`、`protocol`、`baseUrl`、`apiKey`、`modelId`、`contextWindow`、`maxOutputTokens`、可选 `temperature`、可选 `headers`、可选 `allowInsecureHttp`（默认 `false`）、可选 `defaultEffort` 与 `supportedEfforts`，以及协议专属项（如 `reasoningDialect`、`sendReasoningContent`、`includeUsage`、`maxTokensField`、`nativeWebSearch`、`anthropicVersion`、`anthropicThinkingMode`、`thinkingBudgets`、`promptCacheKey`、`reasoningSummary`）。
   - **凭据引用与延迟解析**：`apiKey` 与自定义 `headers` 值支持 `${env:VAR_NAME}` 引用（推荐始终使用环境变量引用以防明文落盘）。装载阶段完成全量结构静态校验，对非当前激活档案允许引用尚未设置的环境变量并在只读元信息中标记为未就绪；激活或切换到目标档案时再解析凭据，缺失时显式报错拒绝激活并仅报告缺失变量名，绝不阻断其余就绪档案的使用。
   - **发送与冲突硬约束**：
     - 自定义 `headers` 对保留请求头（`authorization`、`x-api-key`、`anthropic-version`、`content-type`）执行大小写无关冲突校验，命中即 Fail-Fast 拒绝，防止意外覆写鉴权头或透传错位凭据；
     - 带凭据请求默认禁止非回环地址的明文 HTTP（仅放行 `https://` 与回环地址 `localhost` / `127.0.0.1` / `[::1]`，局域网明文 HTTP 须由档案显式设置 `allowInsecureHttp: true` 确认），并禁止将含凭据的请求自动跟随跨源 HTTP 重定向；
     - 错误出口全链路脱敏：URL 校验失败绝不回显含账密或 query 的原始输入；凭据解析错误、`ProviderError` 及其嵌套 `cause` 链、上游 HTTP/SSE 报错文本在进入日志、宿主事件流与界面前统一掩码全部已解析 `apiKey` 与自定义头值，严禁明文凭据外泄。
   - **配置文件路径硬保护**：路径拦截规则唯一定义于 [Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)（`models.yaml*` 基名硬拒叠加启动入口对实际配置文件路径的 `extraDenyPaths` 精准拦截；`models.yaml` 由用户外部维护、运行时只读不回写）。对外暴露的档案目录、宿主状态、事件总线与请求头审计物理剥离 `apiKey` 与自定义 `headers` 明文，端点身份统一采用 `endpointDigest`（对 `validateBaseUrl` 归一化后的上游根地址取 SHA-256 前 12 位十六进制摘要）。

### 能力驱动的思考强度抽象（`ReasoningEffort`）

不同厂商与模型对思考控制的分档方式存在天然差异（开关型、三档、五/六档、自适应 `max` 或预算令牌），系统不强行把所有模型锁死在单一固定枚举，而以**档案按上游真实能力声明的规范档位列表（`supportedEfforts`）**为唯一权威口径；未指定（`undefined`）表示不发送思考强度参数、沿用上游服务端默认行为，与显式关闭（`"off"` / `"none"`）区分。

规范档位标识符为小写字符串（匹配 `^[a-z][a-z0-9_-]{0,31}$`），涵盖各主流协议与网关的真实档位（如开关型 `off` / `on`、标准分级 `none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` 及预算模式自定义档位键），由协议适配器按下列规则映射与校验：

| 协议 / 方言 | 未指定 | 典型档案 `supportedEfforts` 示例 | 协议出站映射与最终请求体约束 |
| :--- | :--- | :--- | :--- |
| `openai-responses` | 省略 `reasoning` | `["low", "medium", "high"]` 或 `["none", "minimal", "low", "medium", "high", "xhigh"]` | 将档案声明档位映射为 `reasoning: { effort }`（可选附 `summary`；若档案声明 `"off"` 则规范映射为 `"none"`）；不支持关闭的推理模型只需在 `supportedEfforts` 中排除 `"off"` / `"none"`；启用推理时按档案约束校验不兼容采样参数 |
| `openai-completions`（`reasoningDialect: "openai"`，默认） | 省略 `reasoning_effort` | `["low", "medium", "high"]` 或 `["none", "minimal", "low", "medium", "high", "xhigh"]` | 映射为顶层 `reasoning_effort`（`"off"` 映射为 `"none"`，其余合法档位原样透传；未配置时不发送以保护常规中转）；支持 `maxTokensField: "max_tokens" \| "max_completion_tokens"`（默认 `"max_tokens"`，适配 o 系列等推理模型）；启用思考时校验 `temperature` 冲突 |
| `openai-completions`（`reasoningDialect: "deepseek"`） | 省略 `thinking` 与 `reasoning_effort` | 开关型 `["off", "on"]` 或分级型 `["off", "low", "high", "max"]` | `"off"` 映射为 `thinking: { type: "disabled" }`；`"on"` 映射为 `thinking: { type: "enabled" }`；分级档位映射为 `thinking: { type: "enabled" }` 并透传对应 `reasoning_effort`；启用思考模式时自动开启同回合 `reasoning_content` 回传（若显式设 `sendReasoningContent: false` 则构造期拒绝，避免工具续传 HTTP 400）；对省略档位即默认启用思考的专用型号，构造期同样按思考模式校验采样参数冲突 |
| `anthropic-messages`（`budget` 模式，默认） | 省略 `thinking` | `["off", "on"]`、`["off", "low", "medium", "high"]` 或自定义档位键 | `"off"` 映射为 `thinking: { type: "disabled" }`；其余档位查找 `thinkingBudgets[effort]` 映射为 `thinking: { type: "enabled", budget_tokens }`（内置常用默认预算 `on: 8192`、`low: 2048`、`medium: 8192`、`high: 16384`、`xhigh: 32768`、`max: 32768`，支持档案覆写或扩展）；强制校验整数 `budget_tokens >= 1024`、`maxOutputTokens > budget_tokens` 且未配置非 `1` 的 `temperature` |
| `anthropic-messages`（`adaptive` 模式） | 省略 `thinking` 与 `output_config` | `["off", "low", "medium", "high", "xhigh", "max"]` | 由档案显式声明 `anthropicThinkingMode: "adaptive"` 开启；`"off"` 映射为 `thinking: { type: "disabled" }`，其余合法档位直接映射为 `thinking: { type: "adaptive" }` + `output_config: { effort }`（接受 `low` / `medium` / `high` / `xhigh` / `max`）；开启思考时拒绝非 `1` 的 `temperature` |

- **档案能力唯一真相与显式拒绝策略**：
  - 每个模型档案通过 `supportedEfforts` 显式声明上游真实支持且可区分的档位集合（未配置时视为空集合，拒绝运行期调节）；`/model` 面板针对**当前选中档案**展示并接受其 `supportedEfforts`，`/effort` 指令针对**当前活跃档案**展示并接受其 `supportedEfforts`。
  - 构造适配器或热切换前，针对即将发出的最终请求体按协议与方言联合校验：目标档位属于 `supportedEfforts`、在对应协议/方言下存在合法映射（如 `budget` 模式存在 `>= 1024` 的整数预算、`adaptive` 模式在有效集合内）、`maxOutputTokens` / `maxTokensField` / `thinking.budget_tokens` 与 `temperature` 全部满足上游约束；任一冲突直接抛出明确错误拒绝构造或切换，绝不静默降级、强行改名或丢弃冲突参数。

### 支持协议与演进范围

- **`anthropic-messages`**：对接 Claude 官方及兼容中转（`POST /v1/messages`），原生支持 `SystemBlock` 显式 `cache_control` 断点、思考增量（`thinking_delta`）与流式工具参数分片（`input_json_delta`）。
- **`openai-completions`**：对接 DeepSeek、OpenRouter、本地模型及 OpenAI 兼容中转（`POST /chat/completions`），支持 `stream_options.include_usage`、思考增量（`reasoning_content` / `reasoning`）、按 `index` 分片的 `tool_calls` 与缓存命中字段。
- **`openai-responses`**：对接 OpenAI 官方新一代模型及兼容中转（`POST /responses`），支持 `instructions` 系统提示、`input` 结构化项（`function_call` / `function_call_output`）、`prompt_cache_key` 以及显式事件流（`response.output_text.delta`、`response.reasoning_summary_text.delta`、`response.function_call_arguments.delta`、`response.completed` / `response.incomplete`）。
- **后续扩展（TODO）**：`google-genai` 仅保留协议配置扩展位，待实际需要时再补实现。

### 核心设计约束与不变量

1. **出站请求编码归一化与跨协议历史兼容**
   - **`anthropic-messages`**：将 `system: readonly SystemBlock[]` 逐块映射为带可选 `cache_control: { type: "ephemeral" }` 的数组；将 `LlmMessage` 序列中连续的 `role: "tool"` 消息合并进单条 `role: "user"` 消息的 `tool_result` 内容块列表，满足 Anthropic 严格的用户/助手角色交替约束；`user` 消息与 `tool_result` 的可选 `images`（`image/png`、`image/jpeg`、`image/webp`、`image/gif`）原生编码为 `type: "image"` Base64 内容块；支持可选原生云端联网配置（兼容 `nativeWebSearch`，规划扩展 `nativeWebFetch` 与 `nativeWebToolsDialect: "standard" | "deepseek"`，默认关闭）：标准方言在 `tools` 尾部以固定字节形态追加 `{ type: "web_search_20250305", name: "web_search" }`（客户端已声明同名工具时不重复注入），DeepSeek 方言按启用项追加 `{ type: "deepseek_web_search", name: "deepseek_web_search" }` 与 `{ type: "deepseek_read_url", name: "deepseek_read_url" }`。
   - **`openai-completions`**：将 `system` 块按 `\n\n` 拼接为首条 `role: "system"` 消息；将 `assistant.toolCalls` 与 `role: "tool"` 映射为标准 `tool_calls` / `tool_call_id` 结构；默认发送 `stream_options: { include_usage: true }`，并允许配置项关闭以兼容老旧中转站；提供可选 `sendReasoningContent` 开关（默认 `false`），开启后按方言规则为历史 `assistant` 消息回传 `reasoning_content`（当前实现缺失时补空串 `""`，跨协议切入的方言兼容约束见下文）；`user` 消息的可选 `images` 编码为 `image_url` Data URI 块，连续 `role: "tool"` 段内携带的图片在该段全部 `tool` 消息结束后集中追加为单条 `role: "user"` 图片消息，确保不劈开连续工具返回段；规划支持显式 `nativeWebToolsDialect: "deepseek"`（默认关闭以兼容不支持服务端工具的常规中转站与本地推理服务），显式开启时按 `nativeWebSearch` / `nativeWebFetch` 在 `tools` 尾部追加官方 DeepSeek 服务端声明 `{ type: "deepseek_web_search", name: "deepseek_web_search" }` 与 `{ type: "deepseek_read_url", name: "deepseek_read_url" }`。
   - **`openai-responses`**：将 `system` 块按 `\n\n` 拼接为顶层 `instructions`；将对话与工具调用映射为扁平 `input` 项数组（`message`、`function_call`、`function_call_output`）；将 `ToolSchema` 映射为扁平 `type: "function"` 定义，并支持可选 `promptCacheKey` 透传；`user` 消息与 `function_call_output` 的可选 `images` 原生编码为 `input_image` Data URI 块；支持可选原生云端联网配置（标准方言在 `tools` 尾部追加 `{ type: "web_search" }`，规划支持 DeepSeek 方言追加 `deepseek_web_search` 与 `deepseek_read_url`）。
   - **同回合工具续传与跨来源历史投影边界**：
     - **原生不透明推理载荷提交与归属校验**：开启思考模式并在多步工具调用中续传时，流式适配器按原始产出顺序捕获上游原生不透明推理块并随对应 `assistant_message` 原子落盘（附带来源归属三元组 `(protocol, modelId, endpointDigest)`，防止同 `profileId` 重载更换端点或模型后误认来源）。仅当活跃请求的 `(protocol, modelId, endpointDigest)` 与归属一致时原样按序回传：`anthropic-messages` 原样回传带 `signature` 的 `thinking` 块与 `redacted_thinking` 块；`openai-responses`（无状态 `store: false`）在启用思考时附带 `include: ["reasoning.encrypted_content"]` 并原样回传原生推理项；`openai-completions` 显式开启 `sendReasoningContent` 时回传同来源 `reasoning_content`。
     - **跨来源切换与历史缺失处理**：跨协议/跨端点切换或读取不含原生载荷的旧历史时，投影保留全部对话文本、附件与工具配对，不跨厂商迁移私有加密推理链：`anthropic-messages` 与 `openai-responses` 跳过不匹配的旧推理载荷且绝不伪造签名块；`openai-completions` 中兼容空推理回填的档案在缺失处补空串 `""`，而对明确拒绝空串或异源工具推理历史的严格方言，在切换校验阶段显式拒绝切入或要求用户先经 `/compact` 切段后再切换，避免下一轮发出必败请求。
   - **原生服务端工具的流式归一化与客户端隔离边界（规划落地：TODO）**：
     - 所有原生服务端联网开关默认关闭，并仅在显式配置或指定方言时以固定字节形态附加在 `tools` 尾部，保护 KV-Cache 前缀命中并避免不兼容中转站 HTTP 400。
     - 入站流式解析严格维持**客户端工具调用**与**服务端云端工具活动**的物理隔离：
       - 客户端函数调用仍只由 `anthropic-messages` 的 `type: "tool_use"`、`openai-responses` 的 `type: "function_call"` 与 `openai-completions` 的 `delta.tool_calls` 触发 `tool_call_delta` 与 `stopReason: "tool_use"`；
       - 服务端云端联网事件不再静默丢弃，统一解析为只读观测块 `server_tool_activity`（包含稳定 `id`、`tool: "web_search" | "web_fetch"`、`phase: "started" | "in_progress" | "completed" | "failed"`、可选 `query` / `url`、可选 `resultCount` 与清洗后的来源引用列表 `sources: readonly { title?: string; url: string }[]`）：
         - `anthropic-messages`：解析 `content_block_start`（`type: "server_tool_use"`）、对应的 `input_json_delta`（提取 `query`/`url`）、`web_search_tool_result` / 读网页结果块及引用标注；
         - `openai-responses`：解析 `response.output_item.added` / `response.output_item.done`（`web_search_call` 及对应服务端读网页项）与 `response.web_search_call.*` 生命周期事件，提取查询词、目标链接、状态与结果引用；
         - `openai-completions`（DeepSeek 方言）：解析流式 chunk 扩展字段 `server_tool_calls` 与 `annotations`，映射为同一套 `server_tool_activity` 语义。
       - `server_tool_activity` 绝不发射 `tool_call_delta`、绝不修改 `stopReason`、绝不触发本地工具调度；服务端检索正文由上游直接并入推理上下文，不经本地 URL 策略或客户端 `<untrusted_content>` 包裹，需由系统提示词维持不可信网页视角，高风险本机写操作继续由宿主权限门兜底。
   - 请求头与鉴权由配置注入（`baseUrl`、`apiKey`、`modelId`、可选自定义 `headers` 与可注入 `fetch` 供离线测试），绝不硬编码厂商域名或读取隐藏全局环境变量；`apiKey` 支持静态字符串或按需解析的同步/异步回调（接收 `AbortSignal`），便于外层 OAuth 认证模块在每次请求及重试前注入最新有效令牌，而不将登录态管理耦合进内核；构造适配器时校验 `baseUrl` 为不含账密、query 与 fragment 的 HTTP(S) 地址，并防重拼接版本段与端点后缀（如 Anthropic 遇到已含 `/v1` 时仅补 `/messages`）。

2. **共享 SSE 帧解析与终止原因映射**
   - 共享流式解析器按 UTF-8 文本解码处理任意 TCP 分包切分，兼容 `\r\n`、`\n` 与 `\r` 分隔符，正确拼接多行 `data:` 载荷，仅在空行边界提交事件帧（丢弃流尾未终止的残缺半帧）并识别 `[DONE]` 哨兵。
   - 终止原因统一归一化为 `LlmStopReason`：
     - Anthropic `end_turn` / `stop_sequence`、OpenAI Completions `stop`、OpenAI Responses `completed`（无工具调用） → `"stop"`；
     - Anthropic `tool_use`、OpenAI Completions `tool_calls`、OpenAI Responses `completed`（含 `function_call` 输出） → `"tool_use"`；
     - Anthropic `max_tokens`、OpenAI Completions `length`、OpenAI Responses `incomplete`（`reason: "max_output_tokens"`） → `"max_tokens"`；
     - Anthropic `refusal`、OpenAI Completions `content_filter`、OpenAI Responses `incomplete`（`reason: "content_filter"`）或含 `refusal` 输出 → `"content_filter"`。
   - 上游在未给出明确终止原因时关闭流，适配器绝不伪造 `"stop"`，由微内核判定为 `stream_incomplete` 保护会话历史。

3. **互不重叠 `LlmUsage` 归一化与防双计**
   - 所有协议适配器在单轮流式结束前内部聚合最新计费值，仅向下游发射一次最终 `usage` 事件，杜绝部分厂商流式累计值（如 Anthropic `message_start` 与 `message_delta`）被下游当成增量重复累加。
   - 换算口径严格统一为互不重叠四项（总输入 = `uncachedInputTokens + cacheReadTokens + cacheWriteTokens`）：
     - **`anthropic-messages`**：`input_tokens` 对应 `uncachedInputTokens`，`cache_read_input_tokens` 对应 `cacheReadTokens`，`cache_creation_input_tokens` 对应 `cacheWriteTokens`；
     - **`openai-completions`**：读取 `prompt_tokens_details.cached_tokens`（兼容 DeepSeek 的 `prompt_cache_hit_tokens`）作为 `cacheReadTokens`，`uncachedInputTokens = Math.max(0, prompt_tokens - cacheReadTokens)`，`cacheWriteTokens = 0`；
     - **`openai-responses`**：读取 `response.usage.input_tokens_details.cached_tokens` 作为 `cacheReadTokens`，`uncachedInputTokens = Math.max(0, input_tokens - cacheReadTokens)`，`cacheWriteTokens = 0`，`outputTokens = response.usage.output_tokens`。

4. **首字前有限退避重试与结构化错误（`ProviderError`）**
   - 适配层统一抛出携带 `code`、`statusCode`、`retryable`、`retryAfterMs` 与 `protocol` 的 `ProviderError`。
   - **零发射重试守卫（Zero-Emission Guard）**：仅当本轮尚未向下游 `yield` 任何内容块时允许自动重试；一旦已向调用方吐出首个增量块后发生断流，直接上报错误，绝不静默重发拼接重复前缀。
   - 可重试范围：HTTP `408`、`429`、`500`、`502`、`503`、`504`、`529`、网络连接异常及首字前断流；不可重试范围：`400`、`401`、`403`、`404`、`422` 与 `AbortSignal` 取消。
   - 退避策略采用指数退避叠加随机抖动，优先遵循服务端 `Retry-After` 响应头；若 `Retry-After` 超过本地 `maxDelayMs` 上限则立即放弃重试并抛出原始 `ProviderError`，避免无效抢跑或长时间卡死，等待阶段全程监听 `AbortSignal` 即时取消。

## 与其他架构的关系

- **[Agent Loop](./agent-loop.md)**：实现 `ModelProvider` 契约供 `runAgentLoop` 消费；将协议转换、SSE 解析、Usage 归一化与首字前传输重试全部收敛在适配层，保持微内核零协议感知。
- **[Event Sourcing](./event-sourcing.md)**：归一化后的 `LlmUsage` 经微内核透传落盘为 `usage_recorded` 事件，确保跨厂商切换后历史账单与缓存命中率口径一致。
- **[Context Engine](./context-engine.md)**：依赖 `anthropic-messages` 正确编码 `SystemBlock.cacheControl` 断点，以及所有协议提供准确的 `uncachedInputTokens + cacheReadTokens + cacheWriteTokens` 真实上下文水位。
- **[Session Host](./session-host.md)**：向上层单会话基座提供脱敏档案目录与按 `(profileId, effort)` 构造活跃 `ModelProvider` 的解析器，支撑可信通道在回合边界热切换模型与思考档位。
- **[Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)**：`models.yaml` 及其临时/备份文件纳入路径策略敏感凭证硬拒绝名单，防止模型工具与本地路径附件越权读写。
- **可观测性（Observability，TODO）**：消费结构化 `ProviderError` 与归一化 `LlmUsage` 监控重试率、错误分布与缓存命中率。

## 曾经否决的方案

- **同时引入多家厂商官方 SDK 或重型统一 AI 框架**：多套 SDK 体积庞大、版本漂移频繁，对兼容中转站的扩展字段（如 `reasoning_content`、`prompt_cache_hit_tokens`）与细粒度 `cache_control` 断点控制不透明，且增加离线单元测试 mock 复杂度；原生 `fetch` + 共享 SSE 解析器代码量极小且完全可控。
- **直接透传各厂商原始 `usage` 字段由上层区分处理**：Anthropic `input_tokens` 不含缓存而 OpenAI `prompt_tokens` 包含缓存，且流式阶段易发生累计值重复相加，口径分散会导致 Token 预算熔断与压缩水位全面失真。
- **流式已推送部分内容后在适配层静默重试**：已在 UI 和归并器中写入半截文本时重发请求，会拼接出两段重复开头并破坏工具参数归并。
- **流异常关闭且缺少终止字段时默认补发 `"stop"`**：会掩盖中转站或代理静默断流，导致半截残缺回答被当作完整回合写入 `session.jsonl`。
- **在 `openai-completions` 中按模型名或 URL 隐式猜测并默认全局开启厂商私有服务端搜索字段**：不兼容中转站与本地推理服务收到私有工具类型会直接 HTTP 400 报错；统一收口为默认关闭、由配置显式声明协议方言（标准协议与 DeepSeek 官方方言各自独立 opt-in）。
- **把云端服务端工具事件混入本地 `tool_call_delta` 或永久静默丢弃**：混入本地工具调用会错误触发客户端工具调度与 `tool_result` 回填协议错误，而静默丢弃会让用户在本地看不到任何搜索或读网页过程；改为独立的只读 `server_tool_activity` 观测流式块，在零干扰循环控制流的前提下完整呈现给本地界面。
- **把所有厂商强行锁死在单一固定思考档位枚举，或在遇到不支持的 `ReasoningEffort` 时静默降级**：不同模型分别提供开关型（`off`/`on`）、三档、`none`/`minimal`/`xhigh` 或 Anthropic `max`/预算模式，强行套壳会造成命名扭曲或虚假档位；静默降级则会导致意外耗时与行为漂移。改为由各档案按上游真实能力声明 `supportedEfforts`，并在协议层按最终请求体显式校验拒绝。
- **在 `models.yaml` 加载时强求所有未激活档案的 `${env:VAR}` 必须就绪，或在 `models.yaml` 语法损坏时静默回退 `.env`**：前者会阻断多渠道共享配置表启动，后者会掩盖配置错误并误将请求发往非预期渠道；改为结构静态 Fail-Fast 校验叠加激活时按需解析凭据，且仅在配置文件缺失时回退环境变量。
- **在 `anthropic-messages` 跨协议续聊时把历史纯文本 `reasoning` 包装为 `thinking` 块回传**：Anthropic 服务端校验历史 `thinking` 块加密签名，伪造无签名块会导致整轮请求 HTTP 400；跨协议历史思考内容仅做本地展示与显式开启 `sendReasoningContent` 的兼容接口回传。
