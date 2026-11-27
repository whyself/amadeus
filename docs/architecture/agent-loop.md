---
date: 2026-11-27
code:
  - src/core/types.ts
  - src/core/stream-accumulator.ts
  - src/core/tool-scheduler.ts
  - src/core/agent-loop.ts
---

# Agent Loop

## 是什么

Amadeus 的核心推理执行引擎：一个依赖反转、零编排框架依赖的异步 `while` 循环（`runAgentLoop`），维护“流式请求模型 → 归并工具调用意图 → 调度工具并回填结果 → 继续推理”的闭环，直至模型自然收敛或触发硬熔断。

### 模块分工

- `src/core/types.ts`：统一流式事件、互不重叠 `LlmUsage`、`ImageInput`、`ModelProvider`、`LoopGuardConfig`、`AgentLoopEvent` 等核心契约（`user` 与 `tool` 消息及 `ToolResultRecord` 均支持可选图片附件透传）。
- `src/core/stream-accumulator.ts`：`StreamAccumulator` 流式分片归并与无异常 `parseToolArguments`。
- `src/core/tool-scheduler.ts`：`partitionToolCalls` 连续分批与 `executeToolCalls` 容错执行。
- `src/core/agent-loop.ts`：`runAgentLoop` 主循环与熔断控制。

### 核心设计约束与不变量

1. **运行态单模型优先，接入层多协议可切换**
   - 单次会话与主循环固定绑定一个主力模型实例（通过 `ModelProvider` 抽象隔离），保住 KV-Cache 前缀命中率与指令遵循一致性。
   - `ModelProvider` 接口接收结构化 `system: readonly SystemBlock[]`（含可选 `cacheControl` 断点）、`tools`、`messages` 与 `AbortSignal`，输出归一化流式事件（`text_delta`、`reasoning_delta`、`tool_call_delta`、`usage`、`finish`，以及规划新增的只读观测事件 `server_tool_activity`）。具体协议适配器见 [Model Provider](./model-provider.md)。
   - `LlmUsage` 约定为互不重叠的四项统计（`uncachedInputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`），由协议适配器消除 Anthropic 非重叠口径与 OpenAI/DeepSeek 包含口径的差异。

2. **流式分片归并（`StreamAccumulator`）与终止信号判定**
   - 工具参数在 SSE 流中按 `index` 拆分为多段碎片推送，归并器按 `index` 缓冲 `id`、`name` 与 `argumentsDelta`，流结束后按 `index` 升序产出 `ToolCallIntent` 列表，严禁在流式过程中解析残缺 JSON。
   - 流结束必须检查显式 `stopReason`（`stop`、`tool_use`、`max_tokens`、`content_filter`）：
     - 未收到显式结束信号即关闭流时，发射 `loop_aborted (stream_incomplete)` 并拒绝调用 `appendTurn`，防止残缺内容污染会话历史；
     - 触发 `content_filter` 时发射 `loop_aborted (content_filter)`；
     - 触发 `max_tokens` 截断导致工具参数 JSON 残缺时，由工具调度层生成截断提示的 `isError: true` 结果返还模型；纯文本触发 `max_tokens` 时在 `turn_end` 标记 `truncated: true`。

3. **只读并发、写操作串行与永不抛错（Never Throw）**
   - `partitionToolCalls` 将本轮工具调用按顺序切分为连续批次：连续只读工具（`isConcurrencySafe(name) === true`）通过 `Promise.all` 并发执行；写操作或未知工具（默认 `false`）单独串行执行；回填历史的 `ToolResultRecord` 严格保持模型发出的原始调用顺序。
   - 缺少工具名、参数 JSON 非法、权限拒绝、超时或执行抛错统一封装为 `isError: true` 的合法 `ToolResultRecord` 返还模型自愈，确保每条 `tool_use` 必然有配对的 `tool_result`。

4. **四重确定性熔断、分层重试与全链路取消**
   - 循环受 `LoopGuardConfig` 约束：累计 Token 预算（`maxTotalTokens`）、连续相同 `toolName + args` 签名重复阈值（`maxConsecutiveDuplicates`），以及可选的最大工具推理轮次（`maxIterations`）与单轮 LLM 请求超时（`turnTimeoutMs`）；省略 `maxIterations` 或 `turnTimeoutMs` 时不施加对应轮次或超时上限，仍全程受用户取消、Token 预算与重复调用熔断守护。
   - 标准 Web API `AbortSignal` 从入口贯穿至底层 `fetch` 流与每个工具执行函数，配置 `turnTimeoutMs` 时经由 `AbortSignal.any([signal, AbortSignal.timeout(turnTimeoutMs)])` 统一处理用户取消（`user_abort`）与单轮超时（`turn_timeout`），省略时直接使用入口 `signal`：
     - 流式生成阶段取消直接丢弃未完成半截流且不调用 `appendTurn`；
     - 工具执行阶段取消时，等待当前已启动批次返回并保留完整真实结果，跳过后续未启动批次（不执行、不伪造 `tool_exec_start`）但补齐配对的 `isError: true` 中断占位结果，经 `appendTurn` 完整落盘后再发射 `loop_aborted (user_abort)` 退出，确保已发生的副作用与上文零丢失。
   - **分层重试边界**：
     - **LLM 传输层（见 [Model Provider](./model-provider.md)）**：在尚未向外推送任何增量内容前，遇到可恢复传输错误（`429`、`5xx`、连接超时、首字前断流）执行有限次指数退避重试（尊重 `Retry-After` 且响应 `AbortSignal`）；`400`、`401`/`403` 与用户取消绝不重试；流式已推送部分内容后发生中途抛错时，不静默拼接重试，循环先发射 `loop_aborted (provider_error)` 触发收尾钩子后再原样向上抛出原始异常。
     - **工具执行层**：循环层绝不对工具超时执行自动重试，超时统一封装为 `isError: true` 的 `tool_result` 交由模型决策（幂等只读工具可按需在自身内部处理短重试）。

5. **纯事件发射与双模式复用**
   - 循环通过 `onEvent` 回调向外发射细粒度生命周期事件（`turn_start`、`text_delta`、`reasoning_delta`、`usage`、`tool_exec_start`、`tool_exec_end`、`loop_aborted`、`turn_end`，以及规划透传的只读 `server_tool_activity`），不直接依赖终端、文件系统或特定 UI。
   - **云端服务端工具活动只读透传（TODO）**：当协议适配器发射 `server_tool_activity`（如模型在云端触发的联网搜索与网页读取）时，`StreamAccumulator` 按 `id` 归并最新阶段、查询词/链接、结果数与来源列表，微内核原样透传给 `onEvent` 并在本轮结束时附于 `TurnRecord.serverActivities` 供历史回放；该类活动绝不进入 `ToolCallIntent`，也不触发本地工具调度或改变 `stopReason`。
   - 同一循环引擎可复用为多种运行模式：
     - **主对话流（Persistent Mode）**：绑定持久化事件流与完整主脑工具集；
     - **一次性隔离运行（Ephemeral Loop，TODO）**：绑定纯内存临时上下文与受限工具子集执行高噪音任务，具体边界与实现待独立设计。

## 与其他架构的关系

- **[Event Sourcing](./event-sourcing.md)**：Agent Loop 自身无持久化状态，每轮请求前经由 `getContext` 获取上下文视图，每轮产出经由 `appendTurn` 落盘新事件。
- **[Context Engine](./context-engine.md)**：循环透传上下文引擎冻结好的 `system` 块与字典序稳定排序的 `tools` 列表，只在尾部追加本轮消息与工具结果，保证单会话静态前缀零漂移。
- **[Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)**：通过包装 `getContext`、`executeTool`、`isConcurrencySafe` 与 `onEvent` 接入四大 Hook 与 Tighten-Only 权限裁决；主脑工具注册表物理不含通用 Shell 工具。
- **多通道适配与定时触发（Channels / Cron，TODO）**：CLI、Web、IM、未来 Electrobun 桌面端与定时巡检虚拟通道统一向 Agent Loop 投递输入、订阅 `AgentLoopEvent` 流并承接权限门审批交互。
- **外部编码协作（`herdr` / Peer Plugin，TODO）**：重型多文件编码与终端排错任务经由受控 Peer 工具平级委托给独立 `herdr` Daemon 托管的外部 Coding Harness，不留在微内核内执行。
- **可观测性（Observability，TODO）**：消费 `AgentLoopEvent` 与归一化后的 `LlmUsage`，统计 Prompt Cache 命中率、Token 预算与单步轨迹回放。

## 曾经否决的方案

- **引入重型 Agent 编排框架（图状态机 / 黑盒依赖注入容器）**：多层黑盒抽象掩盖底层 SSE 断流与工具死循环根因，抬高调试与跨通道适配成本；显式依赖注入循环已覆盖核心控制流。
- **主循环内做大小模型动态路由**：会话中途切换模型会彻底打穿服务端 KV-Cache 前缀，使重复 Prefill 的延迟与成本抵消单价差，同时引入工具 Schema 遵循漂移与路由误判。
- **内置重型 Multi-Agent 子脑框架（角色邮箱 / 共享黑板）**：多进程内子脑状态分散、传话失真且维护负担重；轻量并发脏活交由同内核 Ephemeral Loop 处理，重型编码与终端任务交由独立 `herdr` 外部 Coding Harness 承担。
- **主脑挂载通用 `bash` / `PowerShell` 工具并靠黑名单或提示词防御**：个人主脑同时接触私密记忆与不可信外部网页，通用 Shell 的变形绕过无法靠正则或提示词封堵，必须从工具注册表物理移除。
- **流式分片中途 `JSON.parse` 或工具异常直接 `throw`**：流式分片包含残缺 JSON；工具异常直接中断循环会使会话历史残留无配对 `tool_result` 的 `tool_use`，导致后续请求持续触发模型 API `400` 报错。
- **`ModelProvider.stream` 仅接收纯字符串 `system: string`**：单一字符串会抹平段落边界，导致 Anthropic 等显式断点缓存协议无法标注多级 `cache_control`。
- **循环层对所有工具超时统一自动重试**：写操作或带外部副作用的工具超时时，远端可能已完成执行，循环层盲目重试会引发重复提交或状态污染。
