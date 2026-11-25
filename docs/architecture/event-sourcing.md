---
date: 2026-11-25
code:
  - src/session/types.ts
  - src/session/store.ts
  - src/session/projector.ts
---

# Event Sourcing

## 是什么

Amadeus 的会话持久化底座：单主会话（默认目录 `.agent-data/sessions/main/`）采用只追加、永不改写历史行（Append-Only）的分段 JSONL 事件流作为唯一真相源（Single Source of Truth）。每次 Compaction 将旧段封存并原子切换至新段文件，同时持久化完整请求头快照，保证任一段文件内每一次模型请求均可独立 100% 还原。

### 磁盘布局

```text
<sessionDir>/
├── current.json                  # 原子指针（version、activeSegment、activeFile）
├── segments/
│   ├── 0001_YYYY-MM-DD.jsonl     # 已封存段（Append-Only 只读归档）
│   └── 0002_YYYY-MM-DD.jsonl     # 当前活跃段（日常读写目标）
├── blobs/                        # 全段共享外置图片（<sha256前24位>.<ext>）
└── offload/                      # 全段共享超长工具输出落盘目录
```

### 模块分工

- `src/session/types.ts`：`EventEnvelope`（含可选 `carriedFrom` 源头标记）、10 类 `SessionEventPayload`、`SessionPointer`、`RequestHeaderSnapshot`、`ReconstructedRequest`、`SessionLoadResult` 与 `SessionMetrics` 强类型契约。
- `src/session/store.ts`：单段追加引擎 `JsonlSessionStore`、分段轮转总管 `SegmentedSessionStore`（`current.json` 原子发布、崩溃前滚自愈与跨段历史合并去重）及图片 Blob 外置存取（`persistImageBlob` / `loadImageRef`）。
- `src/session/projector.ts`：活跃段投影（`projectToLlmMessages` / `projectToLlmMessagesWithImages`）、任意步请求 100% 重建（`reconstructRequestAt` / `reconstructRequestAtWithImages`）、请求头比对（`findLatestRequestHeader` / `requestHeaderEquals`）与跨段去重指标聚合（`projectSessionMetrics`）。

### 核心设计约束与不变量

1. **不可变原子事件流（`SessionEvent`）**
   - 每条事件共享统一信封字段：`id`（全局唯一标识）、`seq`（段内从 `1` 起单调递增序号）、`parentId`（段内前驱事件指针）、`ts`（ISO-8601 审计时间戳，严禁拼入静态 System Prompt），切段抄录保留的尾部事件额外携带 `carriedFrom`（`{ segment, seq, id }`）以防跨段聚合重复计数。
   - 持久化层记录归并后的 10 类原子事实：
     - `session_created`：记录第 1 段绑定的模型标识与工作区路径；
     - `segment_started`：第 2+ 段首行，记录段号、前驱段指针（`prevSegment` / `prevFile`）、压缩覆盖边界 `coveredUpToSeq`、结构化交接摘要 `handoffSummary` 与压缩模型 `compactionModel`；
     - `segment_sealed`：旧段封存末行，记录后继段指针（`nextSegment` / `nextFile`）、`coveredUpToSeq`、`handoffSummary` 与 `compactionModel`；
     - `request_header`（log-only）：在模型调用前记录完整请求头快照（`model`、`prefixHash`、`system`、`tools`）与原因（`initial` / `resume` / `change`），不进入对话消息投影；
     - `user_message`：记录用户输入正文、来源通道、可选持久化动态元信息 `turnMetaLines`（如跨天日期）、可选外置图片引用 `images` 与可选附件路径列表 `attachedPaths`；
     - `assistant_message`：记录单轮归并后的完整文本、可选 `reasoning`、可选 `toolCalls` 与 `stopReason`；
     - `tool_result`：记录 `callId`、`toolName`、适合入上下文的 `content`、可选大对象外置路径 `offloadPath`、可选外置图片引用 `images`、`isError` 与 `durationMs`；
     - `hook_blocked`：记录权限门或生命周期 Hook 的拦截审计事实；
     - `tool_cleared_checkpoint`：记录段内批量历史工具输出清理水位 `clearedUpToSeq`（锚点冻结边界，防止后续轮次重复改写前缀）；
     - `usage_recorded`：记录与 `LlmUsage` 同口径的互不重叠四项 Token 统计及可选来源标记 `source?: "turn" | "compaction"`。
   - **内存流与持久化流分离**：`text_delta`、`reasoning_delta` 等高频流式碎片仅在内存向通道推送，单轮归并完成后才作为单条原子事件落盘。

2. **分段原子轮转与崩溃自愈（`JsonlSessionStore` / `SegmentedSessionStore`）**
   - 单段写入采用 O(1) 顺序追加（UTF-8 无 BOM + 固定 `\n` 行尾），加载时剥离首行 UTF-8 BOM、按 `/\r?\n/` 切行，自动忽略残缺尾行并记录中间损坏行告警。
   - `rotateSegment` 遵循**先写新段、再封旧段、最后原子切换指针**顺序：先通过临时文件 + `rename` 完整落盘新段（含 `segment_started`、带 `carriedFrom` 的保留尾部对话事件及重映射的 `tool_cleared_checkpoint`），再向旧段单批追加 `[usage_recorded (source: "compaction"), segment_sealed]`，最后原子更新 `current.json`。
   - 冷启动加载若检测到当前指针指向的段末尾已存在 `segment_sealed` 且对应新段已落盘 `segment_started`，自动前滚至新段并修复 `current.json`；缺失 `current.json` 时按 `segments/` 最大段号恢复。

3. **大对象与图片外置（Claim Check）**
   - 超长工具输出与图片载荷统一存放在 `<sessionDir>/offload/` 与 `<sessionDir>/blobs/`，全部分段共享相对 `<sessionDir>` 的稳定路径，切段无需搬运文件。
   - `persistImageBlob` 采用同目录 `.tmp` 写盘后原子 `rename` 发布，并在复用既有哈希文件前按目标字节上限有界读取核验大小与 SHA-256 摘要；事件行仅存精简预览、`offloadPath` 与轻量 `ImageRef`。

4. **纯函数投影、100% 请求重建与回合配对不变量**
   - **单段自包含投影**：`projectToLlmMessages` / `projectToLlmMessagesWithImages` 仅需读取当前活跃段即可将 `segment_started.handoffSummary` 投影为首条交接锚点，将 `user_message.turnMetaLines` 格式化为 `<turn_meta>` 前置块，并遵循段内最新 `tool_cleared_checkpoint` 折叠旧工具输出与卸载旧图片；所有 log-only 事件自动跳过。
   - **任意步 100% 请求重建**：`reconstructRequestAt` / `reconstructRequestAtWithImages` 针对任一条 `assistant_message`，提取其前序最近一条 `request_header` 与前序事件投影，还原当时发往 `provider.stream()` 的精确 `{ model, prefixHash, system, tools, messages }`。
   - **图片有界读盘与孤儿清洗**：仅对活跃投影范围内的 `ImageRef` 按 `maxImageBytes` 有界读盘（丢失或损坏降级为占位提示）；投影输出前执行 `toolCalls`/`tool_result` 严格配对清洗，杜绝孤儿消息触发 API `400` 报错。
   - **跨段去重聚合**：`loadFullHistory` 与 `projectSessionMetrics` 自动跳过带 `carriedFrom` 的抄录事件，保证多段持续会话的历史回溯与成本统计零重复。

## 与其他架构的关系

- **[Session Host](./session-host.md)**：单会话基座是 `SegmentedSessionStore` 的唯一独占写者，负责按需追加 `request_header`、持久化跨天 `turnMetaLines`、驱动压缩切段与冷启动恢复。
- **[Agent Loop](./agent-loop.md)**：通过依赖注入消费 `getContext` 投影结果与 `appendTurn` 落盘桥接；未来一次性隔离运行（Ephemeral Loop，TODO）使用纯内存上下文，不写入主会话分段流。
- **[Context Engine](./context-engine.md)**：阶段 A 仅在当前段追加 `tool_cleared_checkpoint`，阶段 B 经 `rotateSegment` 完成压缩封存与新段切换。
- **[Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)**：权限门与 `pre_tool_use` 拒绝记录写入 `hook_blocked`；`post_tool_use` 超长落盘路径写入 `tool_result.offloadPath`。
- **长期记忆与冷检索（Memory / Daydream / SQLite FTS5，TODO）**：已封存的分段文件构成天然的不可变离线提炼批次，SQLite FTS5 全文索引可随时从全部分段重建。

## 曾经否决的方案

- **直接覆写可变 `messages[]` 文件（`chat.json`）**：上下文裁剪与压缩会永久销毁原始事实，阻断事后审计、请求重建与记忆提炼；Windows 下整文件覆写遇强杀极易损坏。
- **长期单主会话永久追加到单个 `session.jsonl`**：跨月持续对话会导致单文件膨胀至数十 MB，拖慢冷启动与每次投影，也不利于按清醒周期归档。
- **每次压缩直接新起独立 `sessionId` 目录**：自动压缩发生于回合中途时会割裂订阅者、审批态与会话列表，并迫使保留尾部的 `blobs/` 与 `offload/` 跨目录迁移。
- **将 `system` 与 `tools` 仅留在内存而不落盘**：离线日志缺失请求头与跨天动态拼装细节，无法在进程重启或更换前缀后 100% 复现历史模型请求。
- **将流式 `text_delta` 碎片逐条写入事件流**：单轮输出会放大数百倍磁盘 I/O 与文件体积；高频流式增量仅在内存事件流中分发。
