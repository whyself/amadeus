---
date: 2026-11-22
code:
  - src/session/types.ts
  - src/session/store.ts
  - src/session/projector.ts
---

# Event Sourcing

## 是什么

Amadeus 的会话持久化底座：每个会话在磁盘上对应一份只追加、永不修改（Append-Only）的 `session.jsonl` 文件作为唯一真相源（Single Source of Truth）。发往模型的消息数组、界面展示状态、成本观测指标与长期记忆提炼原料，均通过纯函数从同一份事件流按需投影生成。

### 模块分工

- `src/session/types.ts`：`EventEnvelope`、8 类 `SessionEventPayload`、`SessionLoadResult` 与 `SessionMetrics` 强类型契约。
- `src/session/store.ts`：`JsonlSessionStore` 顺序串行追加引擎、`appendTurn` 桥接、图片 Blob 外置存取（`persistImageBlob` / `loadImageRef`）与 Windows BOM / 残缺尾行自愈加载。
- `src/session/projector.ts`：`projectToLlmMessages` / `projectToLlmMessagesWithImages`（检查点投影、按需图片加载与孤儿 `tool_use`/`tool_result` 清洗自愈）与 `projectSessionMetrics` 指标聚合。

### 核心设计约束与不变量

1. **不可变原子事件流（`SessionEvent`）**
   - 每条事件共享统一信封字段：`id`（全局唯一标识）、`seq`（会话内从 `1` 起单调递增序号）、`parentId`（前驱事件指针，为树状分叉与回溯预留）、`ts`（ISO-8601 审计时间戳，严禁拼入静态 System Prompt）。
   - 持久化层仅记录归并后的原子事实，覆盖以下核心事件类型：
     - `session_created`：记录会话绑定的模型标识与工作区路径；
     - `user_message`：记录用户输入正文、来源通道与可选外置图片引用 `images`；
     - `assistant_message`：记录单轮归并后的完整文本、可选 `reasoning`、可选 `toolCalls` 与 `stopReason`；
     - `tool_result`：记录 `callId`、`toolName`、适合入上下文的 `content`、可选大对象外置路径 `offloadPath`、可选外置图片引用 `images`、`isError` 与 `durationMs`；
     - `hook_blocked`：记录权限门或生命周期 Hook 的拦截审计事实；
     - `tool_cleared_checkpoint`：记录批量历史工具输出清理水位 `clearedUpToSeq`（锚点冻结边界，防止后续轮次重复改写前缀）；
     - `compaction_checkpoint`：记录上下文压缩边界 `coveredUpToSeq` 与结构化交接摘要 `handoffSummary`；
     - `usage_recorded`：记录与 `LlmUsage` 同口径的互不重叠四项 Token 统计（`uncachedInputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`）。
   - **内存流与持久化流分离**：`text_delta`、`reasoning_delta` 等高频流式碎片仅在内存向通道推送，单轮归并完成后才作为单条原子事件落盘。

2. **Windows 原生友好追加与崩溃自愈（`JsonlSessionStore`）**
   - 写入严格采用 O(1) 顺序追加（UTF-8 无 BOM + 固定 `\n` 行尾），永不原地覆写历史行；本地路径统一通过 `node:path` 构造，追加前自动创建父目录。
   - 加载时主动剥离首行可能混入的 UTF-8 BOM 并按 `/\r?\n/` 切行。
   - 进程强杀或断电导致末尾行 JSON 残缺时，自动忽略残缺尾行恢复会话；中间行损坏记录告警并跳过，避免单行异常摧毁整段历史。

3. **大对象与图片外置（Claim Check）**
   - 超过内联阈值的工具输出文本与图片载荷（`ImageInput`）先落盘至独立临时/Blob 目录（图片经 `persistImageBlob` 按 SHA-256 去重写入 `<sessionDir>/blobs/`），`session.jsonl` 的 `user_message` / `tool_result` 仅保存精简预览、`offloadPath` 与轻量 `ImageRef`（`path` + `mediaType`），严禁将 Base64 内联写入事件行。

4. **纯函数投影与回合配对不变量（`projectToLlmMessages` / `projectToLlmMessagesWithImages`）**
   - **无损检查点投影**：投影时定位最后一条 `compaction_checkpoint`，注入结构化交接摘要作为历史锚点并仅投影 `seq > coveredUpToSeq` 的对话与工具事件；同时遵循最新 `tool_cleared_checkpoint` 将早期大体积非保护工具输出原地替换为轻量占位文本并卸载对应旧图片，自动跳过 `usage_recorded`、`hook_blocked` 等元数据事件。
   - **图片按需读盘与缺失降级**：`projectToLlmMessagesWithImages` 仅对活跃投影范围内的 `ImageRef` 读盘编码为 `ImageInput`；磁盘文件丢失时自动降级为文本占位提示，不中断会话恢复。
   - **完整回合边界与孤儿清洗**：任何切片或压缩边界（`coveredUpToSeq`）必须对齐到 `user_message` 之前；投影输出前执行配对校验，保证每条携带 `toolCalls` 的 `assistant` 消息与后续 `tool` 结果一一对应，杜绝孤儿 `tool_use` 或 `tool_result` 触发模型 API `400` 报错。
   - 同一份只读事件流可同时投影为 UI 视图、成本与缓存命中率指标视图、以及离线记忆摄取输入，互不干扰。

## 与其他架构的关系

- **[Agent Loop](./agent-loop.md)**：通过依赖注入向 `runAgentLoop` 提供 `getContext`（调用 `projectToLlmMessages` 生成 `LlmMessage[]`）与 `appendTurn`（将 `TurnRecord` 转为原子事件追加写入 `session.jsonl`）；未来一次性隔离运行（Ephemeral Loop，TODO）使用纯内存上下文，不写入主会话事件流。
- **[Context Engine](./context-engine.md)**：上下文引擎通过追加 `tool_cleared_checkpoint` 与 `compaction_checkpoint` 控制窗口体积，不修改历史事件；投影层按检查点生成稳定历史前缀以保住 KV-Cache 命中率。
- **[Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)**：权限门与 `pre_tool_use` 拒绝记录写入 `hook_blocked`；`post_tool_use` 对超长输出落盘截断后，将预览与 `offloadPath` 写入 `tool_result`。
- **长期记忆与冷检索（Memory / Daydream / SQLite FTS5，TODO）**：`session.jsonl` 是交互事实真相源；SQLite FTS5 全文检索索引是可随时从事件流与 Markdown 记忆重建的派生视图；后台 Daydream 单写者只读消费原始无损事件流提炼长期记忆。
- **可观测性（Observability，TODO）**：直接基于事件流中的 `seq`、`ts`、`usage_recorded`、`hook_blocked` 与 `tool_result.durationMs` 生成 Token 账单、缓存命中率告警与按帧轨迹回放。

## 曾经否决的方案

- **直接覆写可变 `messages[]` 文件（`chat.json`）**：上下文裁剪与压缩会永久销毁原始事实，阻断事后审计、轨迹回放与记忆提炼；Windows 下整文件覆写遇进程强杀或文件占用极易导致全文件损坏；耗时、缓存计费与拦截元数据无处安放。
- **以 SQLite 关系表作为唯一会话真相源**：单人本地场景下引入多表外键、Schema 迁移与写锁复杂度，失去纯文本直接 `rg` / 编辑器排错与零成本尾行自愈能力；SQLite 仅作可随时重建的派生 FTS5 检索索引。
- **将流式 `text_delta` 碎片逐条写入 `session.jsonl`**：单轮输出会放大数百倍磁盘 I/O 与文件体积并破坏日志可读性；高频流式增量仅留在内存事件流中分发。
- **将超大工具输出或 Base64 图像直接内联进事件行**：单份日志会迅速膨胀至数十 MB 拖慢冷启动加载与文本检视，故大载荷一律外置落盘，事件行只存指针与预览。
- **清理旧工具输出时删除 `tool_result` 消息或逐轮滑动清理**：删除消息会留下无配对 `tool_use` 触发模型 API `400`；逐轮滑动修改旧消息会每轮打穿 Prompt Cache 前缀，故改为按水位批量写入 `tool_cleared_checkpoint` 并原地保留 `callId` 替换为占位文本。
