---
date: 2026-11-27
code:
  - src/session/types.ts
  - src/session/store.ts
  - src/session/projector.ts
---

# Event Sourcing

## 是什么

Amadeus 的会话持久化底座：单主会话（默认目录 `.agent-data/sessions/main/`）采用只追加、永不改写历史行（Append-Only）的分段 JSONL 事件流作为唯一真相源（Single Source of Truth）。每次 Compaction 将旧段封存并切换至新段文件，同时持久化完整请求头快照，支撑常规已提交推理轮次的离线重建与已封存段的稳定增量消费。完整类型与载荷定义见 [types.ts](../../src/session/types.ts)。

### 磁盘布局

```text
<sessionDir>/
├── .host.lock                    # 独占写者锁文件（pid、instanceId、acquiredAt）
├── current.json                  # 活跃段索引指针（version、activeSegment、activeFile）
├── segments/
│   ├── 0001_YYYY-MM-DD.jsonl     # 已封存段（经 segment_sealed 确认提交，不可变只读）
│   └── 0002_YYYY-MM-DD.jsonl     # 当前活跃段（日常追加目标）
├── blobs/                        # 全段共享外置图片（<sha256前24位>.<ext>）
└── offload/                      # 全段共享超长工具输出落盘目录
```

### 模块分工

- [types.ts](../../src/session/types.ts)：统一事件信封（含可选 `carriedFrom`）、10 类事件载荷联合类型、索引指针、请求头快照、分段游标参数与恢复报告契约。
- [store.ts](../../src/session/store.ts)：单段追加引擎 `JsonlSessionStore`、分段总管 `SegmentedSessionStore`（目录独占写锁、显式冷启动恢复、只读已提交链查询、受验分段轮转）及外置图片存取（`persistImageBlob` / `loadImageRef`）。
- [projector.ts](../../src/session/projector.ts)：单段投影（`projectToLlmMessages` / `projectToLlmMessagesWithImages`）、常规已提交步请求重建（`reconstructRequestAt` / `reconstructRequestAtWithImages`）、请求头比对与跨段去重指标聚合。

### 核心设计约束与不变量

1. **不可变原子事件流与职责分离**
   - 每条事件共享段内单调递增的信封结构（`id`、`seq`、`parentId`、`ts`）；切段抄录保留的尾部事件携带 `carriedFrom` 源头标记，防止跨段历史回溯与成本统计重复计数。
   - 10 类原子事件覆盖会话创建、分段起止（`segment_started` / `segment_sealed`）、常规请求头快照（log-only `request_header`）、对话事实（`user_message` / `assistant_message` / `tool_result`）、安全拦截审计（`hook_blocked`）、段内清理水位（`tool_cleared_checkpoint`）与归一化用量（`usage_recorded`）。高频流式增量碎片仅在内存事件流推送，归并后单批落盘。
   - **云端原生工具轻量摘要（TODO）**：`assistant_message` 规划支持可选只读字段 `serverActivities`（记录该轮云端服务端搜索/读网页的归一化活动摘要与来源链接），仅供界面与审计历史回放；`projectToLlmMessages` 投影发往模型的对话序列时完全忽略该字段，保证与各厂商模型协议消息体解耦。

2. **独占写锁、可验证封存提交链与读写分离**
   - **独占写者租约**：所有写入口均要求持有 `<sessionDir>/.host.lock`（以原子 `wx` 创建并写入持有者标识），释放时核验 `instanceId` 防止误删他人锁；遇锁冲突或进程异常退出遗留的可疑残锁，拒绝自动抢删并抛出 `SessionLockError` 要求显式恢复。
   - **封存提交边界**：`segment_sealed` 是旧段封存与新段生效的唯一提交点，`current.json` 仅作索引加速。`rotateSegment` 拒绝覆盖已存在的候选目标文件；先通过临时文件 + `rename` 落盘新段，再向旧段单批追加 `[usage_recorded (source: "compaction"), segment_sealed]`，最后原子更新 `current.json`。若旧段追加抛错，先回读旧段核验 `segment_sealed` 是否已写入——仅确认未写入时清理候选新段，提交结果不确定时保留候选证据并拒绝继续写入。单段追加失败时同步重置内存写游标，杜绝部分追加后复用过期序号。
   - **冷启动校验与纯只读查询**：`openAndRecover()` 持锁后从唯一根段 `#1` 出发，逐段校验 `segment_sealed` 与后继首行 `segment_started` 的正反链接（段号连续、文件名匹配、`coveredUpToSeq` 一致、封存行位于段末），仅认可校验通过的已提交段链；歧义根、断链或指针指向未提交段时抛出 `SessionRecoveryError` 阻断写入；未链接进来的孤儿候选段不进入已提交链并产出告警。`loadActive()`、`loadAll()`、`loadAllSegments(options)` 与 `loadFullHistory()` 均为纯只读操作，绝不修改 `current.json`；`loadAllSegments` 支持 `sealedOnly`、`afterSegment` 与 `limit` 升序分页，供离线记忆提炼（Daydream）按已提交封存段做至少一次增量消费。
   - **崩溃恢复边界**：当前基于原子 `rename` 与 `appendFile` 保障进程崩溃级一致性（忽略残缺尾行并上报中间损坏行告警）；跨断电硬件级 `fsync` 落盘顺序不在首版保证范围内。

3. **大对象与图片外置（Claim Check）**
   - 超长工具输出与图片载荷统一存放在 `<sessionDir>/offload/` 与 `<sessionDir>/blobs/`，全部分段共享相对 `<sessionDir>` 的稳定路径。
   - `persistImageBlob` 采用同目录临时文件 + 原子 `rename` 发布，复用既有文件前有界核验大小与完整 SHA-256，并在新写入的 `ImageRef` 中记录 64 位 `sha256`（兼容读取无摘要的旧记录）。
   - `loadImageRef` 同时执行词法边界校验、`realpath` 防符号链接逃逸校验、字节上限读盘、图片帧结构校验与可选 SHA-256 完整性校验；任一步失败在投影阶段统一降级为不含宿主机路径的固定占位 `[Image omitted: unavailable]`。

4. **纯函数投影、常规请求重建范围与回合配对不变量**
   - **单段自包含投影**：仅读当前活跃段即可将 `segment_started.handoffSummary` 投影为交接锚点、将 `user_message.turnMetaLines` 渲染为 `<turn_meta>` 前置块、按最新 `tool_cleared_checkpoint` 折叠旧工具输出与卸载旧图片，并执行 `toolCalls`/`tool_result` 严格配对清洗。
   - **请求重建契约范围**：`reconstructRequestAt` / `reconstructRequestAtWithImages` 针对任一条段内**原始已提交的常规 `assistant_message`**（显式拒绝带 `carriedFrom` 的抄录副本，需回到原封存段重建），结合其前序最近一条 `request_header` 与持久化事件投影还原发送给模型的 `{ model, prefixHash, system, tools, messages }` 及可选脱敏模型上下文（`profileId`、`protocol`、`reasoningEffort` 与不含账密的 `endpointDigest`；兼容验读不含这些字段的历史事件，且同步覆盖带图与无图两条重建路径）。压缩摘要请求、未落盘的失败/取消步以及 `before_llm` 钩子仅在内存中进行的临时消息改写不在单事件流重建契约范围内。

## 与其他架构的关系

- **[Session Host](./session-host.md)**：单会话基座通过 `openAndRecover()` 持锁并成为唯一写者，负责按需追加 `request_header`、持久化跨天与插件 `turnMetaLines`、驱动压缩切段并在停机时释放锁。
- **[Agent Loop](./agent-loop.md)**：通过依赖注入消费 `getContext` 投影结果与 `appendTurn` 落盘桥接；未来一次性隔离运行（Ephemeral Loop，TODO）使用纯内存上下文，不写入主会话分段流。
- **[Context Engine](./context-engine.md)**：阶段 A 仅在当前段追加 `tool_cleared_checkpoint`，阶段 B 经 `rotateSegment` 完成压缩封存与新段切换。
- **[Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)**：权限门与 `pre_tool_use` 拒绝记录写入 `hook_blocked`；`post_tool_use` 超长落盘路径写入 `tool_result.offloadPath`。
- **长期记忆与冷检索（Memory / Daydream / SQLite FTS5，TODO）**：经 `segment_sealed` 提交的不可变封存段通过 `sealedOnly` + `afterSegment` + `limit` 升序游标提供至少一次增量提炼输入，SQLite FTS5 全文索引可随时从已提交段链重建。

## 曾经否决的方案

- **直接覆写可变 `messages[]` 文件（`chat.json`）**：上下文裁剪与压缩会永久销毁原始事实，阻断事后审计、请求重建与记忆提炼；Windows 下整文件覆写遇强杀极易损坏。
- **长期单主会话永久追加到单个 `session.jsonl`**：跨月持续对话会导致单文件膨胀至数十 MB，拖慢冷启动与每次投影，也不利于按清醒周期归档。
- **在只读查询中静默修复指针或凭最大文件名盲选活跃段**：只读调用产生写副作用会破坏故障现场，盲选最大文件名会把未提交孤儿候选段当成正式历史并跳过有效旧段；改为严格沿 `segment_sealed` 正反链接校验，读写彻底分离。
- **对残余锁文件按 PID 检查后自动删除接管**：检查 PID 与删除锁文件之间存在 TOCTOU 竞态，可能误删新启动实例的锁；首版将可疑残锁作为显式恢复错误暴露。
- **将流式 `text_delta` 碎片逐条写入事件流**：单轮输出会放大数百倍磁盘 I/O 与文件体积；高频流式增量仅在内存事件流中分发。
