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
---

# Model Provider

## 是什么

Amadeus 的单一主力模型接入层：在运行态坚持绑定单一主力模型的前提下，按用户配置通过工厂创建对应协议的 `ModelProvider` 实例，以原生 `fetch` 与轻量 SSE 解析器屏蔽厂商 HTTP/SSE 协议差异，并承接首字前的可恢复传输错误重试。

### 模块分工

- `src/providers/types.ts`：三套协议配置联合类型、`ProviderError`、`RetryPolicy`、`Retry-After` 解析与共享工具函数。
- `src/providers/sse.ts`：`parseSseStream` 跨分包 UTF-8 文本流式 SSE 帧解析器。
- `src/providers/retry.ts`：`withPreFirstChunkRetry` 首字前有限退避重试包装器（Zero-Emission Guard + 可取消退避等待）。
- `src/providers/anthropic.ts`：`anthropic-messages` 协议出站编码与流式归一化适配器。
- `src/providers/openai-completions.ts`：`openai-completions` 协议适配器（兼容 OpenAI / DeepSeek 缓存与思考字段）。
- `src/providers/openai-responses.ts`：`openai-responses` 无状态模式（`store: false`）适配器与双 ID 映射。
- `src/providers/factory.ts`：`createModelProvider` 统一配置工厂。

### 支持协议与演进范围

- **`anthropic-messages`**：对接 Claude 官方及兼容中转（`POST /v1/messages`），原生支持 `SystemBlock` 显式 `cache_control` 断点、思考增量（`thinking_delta`）与流式工具参数分片（`input_json_delta`）。
- **`openai-completions`**：对接 DeepSeek、OpenRouter、本地模型及 OpenAI 兼容中转（`POST /chat/completions`），支持 `stream_options.include_usage`、思考增量（`reasoning_content` / `reasoning`）、按 `index` 分片的 `tool_calls` 与缓存命中字段。
- **`openai-responses`**：对接 OpenAI 官方新一代模型及兼容中转（`POST /responses`），支持 `instructions` 系统提示、`input` 结构化项（`function_call` / `function_call_output`）、`prompt_cache_key` 以及显式事件流（`response.output_text.delta`、`response.reasoning_summary_text.delta`、`response.function_call_arguments.delta`、`response.completed` / `response.incomplete`）。
- **后续扩展（TODO）**：`google-genai` 仅保留协议配置扩展位，待实际需要时再补实现。

### 核心设计约束与不变量

1. **出站请求编码归一化**
   - **`anthropic-messages`**：将 `system: readonly SystemBlock[]` 逐块映射为带可选 `cache_control: { type: "ephemeral" }` 的数组；将 `LlmMessage` 序列中连续的 `role: "tool"` 消息合并进单条 `role: "user"` 消息的 `tool_result` 内容块列表，满足 Anthropic 严格的用户/助手角色交替约束；`user` 消息与 `tool_result` 的可选 `images`（`image/png`、`image/jpeg`、`image/webp`、`image/gif`）原生编码为 `type: "image"` Base64 内容块；支持可选原生云端联网配置（兼容 `nativeWebSearch`，规划扩展 `nativeWebFetch` 与 `nativeWebToolsDialect: "standard" | "deepseek"`，默认关闭）：标准方言在 `tools` 尾部以固定字节形态追加 `{ type: "web_search_20250305", name: "web_search" }`（客户端已声明同名工具时不重复注入），DeepSeek 方言按启用项追加 `{ type: "deepseek_web_search", name: "deepseek_web_search" }` 与 `{ type: "deepseek_read_url", name: "deepseek_read_url" }`。
   - **`openai-completions`**：将 `system` 块按 `\n\n` 拼接为首条 `role: "system"` 消息；将 `assistant.toolCalls` 与 `role: "tool"` 映射为标准 `tool_calls` / `tool_call_id` 结构；默认发送 `stream_options: { include_usage: true }`，并允许配置项关闭以兼容老旧中转站；提供可选 `sendReasoningContent` 开关（默认 `false`），开启后为每条历史 `assistant` 消息回传 `reasoning_content`（缺失时补空串 `""`）以兼容 DeepSeek 思考模式多轮工具调用；`user` 消息的可选 `images` 编码为 `image_url` Data URI 块，连续 `role: "tool"` 段内携带的图片在该段全部 `tool` 消息结束后集中追加为单条 `role: "user"` 图片消息，确保不劈开连续工具返回段；规划支持显式 `nativeWebToolsDialect: "deepseek"`（默认关闭以兼容不支持服务端工具的常规中转站与本地推理服务），显式开启时按 `nativeWebSearch` / `nativeWebFetch` 在 `tools` 尾部追加官方 DeepSeek 服务端声明 `{ type: "deepseek_web_search", name: "deepseek_web_search" }` 与 `{ type: "deepseek_read_url", name: "deepseek_read_url" }`。
   - **`openai-responses`**：将 `system` 块按 `\n\n` 拼接为顶层 `instructions`；将对话与工具调用映射为扁平 `input` 项数组（`message`、`function_call`、`function_call_output`）；将 `ToolSchema` 映射为扁平 `type: "function"` 定义，并支持可选 `promptCacheKey` 透传；`user` 消息与 `function_call_output` 的可选 `images` 原生编码为 `input_image` Data URI 块；支持可选原生云端联网配置（标准方言在 `tools` 尾部追加 `{ type: "web_search" }`，规划支持 DeepSeek 方言追加 `deepseek_web_search` 与 `deepseek_read_url`）。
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
- **可观测性（Observability，TODO）**：消费结构化 `ProviderError` 与归一化 `LlmUsage` 监控重试率、错误分布与缓存命中率。

## 曾经否决的方案

- **同时引入多家厂商官方 SDK 或重型统一 AI 框架**：多套 SDK 体积庞大、版本漂移频繁，对兼容中转站的扩展字段（如 `reasoning_content`、`prompt_cache_hit_tokens`）与细粒度 `cache_control` 断点控制不透明，且增加离线单元测试 mock 复杂度；原生 `fetch` + 共享 SSE 解析器代码量极小且完全可控。
- **直接透传各厂商原始 `usage` 字段由上层区分处理**：Anthropic `input_tokens` 不含缓存而 OpenAI `prompt_tokens` 包含缓存，且流式阶段易发生累计值重复相加，口径分散会导致 Token 预算熔断与压缩水位全面失真。
- **流式已推送部分内容后在适配层静默重试**：已在 UI 和归并器中写入半截文本时重发请求，会拼接出两段重复开头并破坏工具参数归并。
- **流异常关闭且缺少终止字段时默认补发 `"stop"`**：会掩盖中转站或代理静默断流，导致半截残缺回答被当作完整回合写入 `session.jsonl`。
- **在 `openai-completions` 中按模型名或 URL 隐式猜测并默认全局开启厂商私有服务端搜索字段**：不兼容中转站与本地推理服务收到私有工具类型会直接 HTTP 400 报错；统一收口为默认关闭、由配置显式声明协议方言（标准协议与 DeepSeek 官方方言各自独立 opt-in）。
- **把云端服务端工具事件混入本地 `tool_call_delta` 或永久静默丢弃**：混入本地工具调用会错误触发客户端工具调度与 `tool_result` 回填协议错误，而静默丢弃会让用户在本地看不到任何搜索或读网页过程；改为独立的只读 `server_tool_activity` 观测流式块，在零干扰循环控制流的前提下完整呈现给本地界面。
