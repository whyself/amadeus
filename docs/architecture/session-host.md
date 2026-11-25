---
date: 2026-11-25
code:
  - src/host/types.ts
  - src/host/commands.ts
  - src/host/attachments.ts
  - src/host/win-attachment-worker.ts
  - src/host/session-host.ts
---

# Session Host

## 是什么

Amadeus 的单 Session 后端基座：位于底层五大机制模块（`core`、`session`、`providers`、`runtime`、`context`）与一切外部交互通道（CLI、Web、桌面端、IM、定时任务）之间的唯一总控层。

基座保持**传输无关**（零 HTTP/WebSocket/终端 UI 依赖）、**领域无关**（不预设记忆、MCP、浏览器或外部编码协同的具体业务），并遵守**单向控制反转**（基座调插槽，插件彼此不直接互调）。外部可通过零硬编码业务插件的 `createSessionHost` 自定义装配，或通过 `createDefaultSessionHost` 一键装配内置工具与上下文截断插件。

```mermaid
flowchart TB
    subgraph Surfaces["外部界面与通道"]
        CLI["终端 CLI"]
        Web["Web / 桌面端"]
        IM["即时通讯 / 定时任务"]
    end

    subgraph Host["单 Session 后端基座 SessionHost"]
        Out["对外控制面: 发消息 / 中断 / 审批 / 斜杠指令 / 近期文件 / 事件流"]
        CoreSM["单会话调度器: 单写串行队列 / 立即打断 / 前缀换血调度 / 减压入口编排"]
        In["对内扩展口: 工具与钩子 / 指令注册 / 前缀失效通知 / 后台提醒 / 只读观察"]
        Out --> CoreSM
        CoreSM --> In
    end

    subgraph Parts["既有五大底层模块"]
        P1["推理循环 core"]
        P2["事件存储 session"]
        P3["上下文引擎 context"]
        P4["运行时 runtime"]
        P5["模型接入 providers"]
    end

    CLI --> Out
    Web --> Out
    IM --> Out

    CoreSM --> P1
    CoreSM --> P2
    CoreSM --> P3
    CoreSM --> P4
    CoreSM --> P5
```

### 插件如何通过 Host 注入功能

外部能力（内置工具、上下文截断，以及后续的长期记忆、MCP、浏览器外设等）均以插件形式接入；Host 组装了固定的扩展插槽，插件在启动阶段按需挂载即可接入整套运行主干，彼此不直接互调：

```mermaid
flowchart TB
    Plugin["任意内置或业务插件\n文件工具 / 输出截断 / 长期记忆 / MCP / 浏览器外设"]

    subgraph RuntimeSlots["继承自 Runtime 插件底座的插槽"]
        T["工具插槽\n向模型暴露可执行动作"]
        H["四大推理钩子插槽\n推理前 / 工具前审查 / 工具后处理 / 回合收尾"]
        D["资源回收插槽\n登记释放动作，随回滚或停机逆序清理"]
    end

    subgraph HostSlots["Session Host 原生新增的宿主插槽"]
        C["斜杠指令插槽\n挂载控制指令或句中展开"]
        P["前缀刷新通知口\n通知基座在下轮或压缩边界换血"]
        O["观察与提醒口\n发后台提醒 / 只读历史 / 监听宿主事件"]
    end

    Plugin --> RuntimeSlots
    Plugin --> HostSlots

    T --> M1["生效于：模型工具清单与工具执行"]
    H --> M2["生效于：推理主循环与权限门"]
    D --> M3["生效于：启停后进先出卸载栈"]
    C --> M4["生效于：输入解析与指令分发"]
    P --> M5["生效于：静态缓存前缀治理"]
    O --> M6["生效于：跨通道实时事件流与只读日志"]
```

- **默认组装清单**：默认工厂自动前置组装“基础本地工具”与“超长工具输出截断”两项内置插件，加上宿主自带的基础控制指令；其余业务插件按需追加到同一插件列表。
- **隔离与回收**：每个插件只拿到自己专属的隔离入口，无法绕过权限门或反向操控其他插件；启动任一步失败或停机时，Host 自动按后进先出顺序收回全部已挂载插槽并执行资源清理。

### 核心设计约束与不变量

1. **单一串行调度边界、状态机与唯一回合终态**
   - 同一个 `sessionDir` 同时仅允许一个 `SessionHost` 实例独占写入（`SegmentedSessionStore` 与底层 `JsonlSessionStore` 写队列仅在单实例内串行化）。
   - 单会话运行态受严格有限状态机约束：`created` → `starting` → `ready` ↔ `running`（可进 `awaiting_approval` 或自动 `compacting`） / 手动 `compacting` → `stopping` → `disposed`；非停机写盘提交结果不确定时转入 `recovery_required`。
   - **调度与取消解耦**：单一调度器拥有出队与写盘权；审批结算、`abort()` 与 `stop()` 入口门控在调度器等待期间独立可推进，严禁持锁阻塞审批或取消。
   - **双投递模式（`SendDeliveryMode`）与延迟落盘**：
     - **`queue`（默认）**：新消息在入队时独立快照输入、附件、`turnPolicy` 与经校验的纯 JSON `correlationMeta`，暂存内存 FIFO 队尾，等当前回合自然完成后出队执行。
     - **`interrupt`（立即发送终止本轮）**：新消息置顶插到队首，立即对当前回合触发 `abort()`（同步拒绝挂起审批）。处于展开、附件校验、前缀刷新、流式生成或压缩摘要阶段时立刻中止；处于工具执行阶段时等待已启动批次返回、跳过后续批次并完成 `appendTurn` 无损落盘后再切入新消息；若取消发生于在途写盘已启动之后，保留已提交记录——其中最终回复写盘成功以 `completed` 结算，工具迭代写盘或检查点写盘完成后均跳过下一轮模型调用并以 `aborted` 结算。
     - 排队消息仅在真正出队执行时才展开、校验附件并追加 `user_message`，保证日志顺序严格遵循 `[旧回合记录] → [新回合 user_message]`。
   - **停机（`stop()`）与故障恢复（`recovery_required`）的完整结算**：
     - `stop()` 调用瞬间切入 `stopping`、同步登记唯一停机 Promise 并关闭新入口：排队回合立刻以 `cancelled` 结算，排队 `compact()` 以取消错误结算，挂起审批全部拒绝，活跃回合与在途控制指令触发 `abort()`；若 `stopping` 期间在途写盘失败，保持停机流程并以 `failed` 结算活跃回合，不跳回 `recovery_required`。
     - 非停机期间任一写盘（`user_message`、宿主串行审计 `hook_blocked`、`appendTurn` 或 `CompactionWriteError`）失败时，立即转入 `recovery_required` 拒绝新入口与后续排队写入，所有未开跑回合以 `failed` 结算、未出队 `compact()` 以失败结算，直到 `stop()` 销毁并冷重启自愈（自愈机制见 [Event Sourcing](./event-sourcing.md)）。
     - 每个被 `sendMessage` 接受的 `turnId` 有且仅有一次 `turn_finished` 终态事件（`completed` / `aborted` / `cancelled` / `failed`）。

```mermaid
stateDiagram-v2
    [*] --> created: 构造基座
    created --> starting: 启动事务
    created --> disposed: 直接停机
    starting --> ready: 装配与首次冻结就绪
    starting --> created: 启动失败逆序回滚
    starting --> stopping: 启动期间停机
    ready --> running: 出队执行回合
    running --> awaiting_approval: 工具等待审批
    awaiting_approval --> running: 审批结算或中断
    running --> compacting: 自动触发减压
    compacting --> running: 自动减压完成
    running --> ready: 回合结束落盘
    ready --> compacting: 手动触发减压
    compacting --> ready: 手动减压结束
    running --> recovery_required: 写盘结果不确定
    compacting --> recovery_required: 检查点写盘不确定
    ready --> stopping: 停机关闭入口
    running --> stopping: 停机关闭入口
    awaiting_approval --> stopping: 停机关闭入口
    compacting --> stopping: 停机关闭入口
    recovery_required --> stopping: 停机释放资源
    stopping --> disposed: 收尾并逆序卸载
    disposed --> [*]
```

2. **前缀换血调度、减压入口编排与冷启动状态恢复**
   - **两档前缀失效调度**：基座向插件提供 `invalidatePrefix("next_turn" | "on_boundary")`（`next_turn` 覆盖 `on_boundary`，由代际号防止异步刷新期间新到达的失效丢失）：
     - `next_turn` 在下一轮用户消息落盘前重冻前缀；
     - `on_boundary` 仅在冷重启 `start()` 与 Compaction 提交完成后顺手换血（Tool Clearing 不触发静态前缀换血）；若 Compaction 提交后因取消或 `PrefixProvider` 抛错未能当场刷新，保留该边界刷新需求并在下一安全回合入口补齐。
   - **双入口减压编排**：自动减压在每轮 `getContext()` 达到触发水位时切 `compacting` 调用 [Context Engine](./context-engine.md)（`mode: "auto"`）；`compact()` 与 `/compact` 汇入同一单会话调度器队列切 `compacting` 调用显式手动模式（`mode: "manual"`）。仅当实际发生 `tool_cleared` 或 `compacted` 时发射 `context_relieved`（压缩算法、七段摘要与单批尾行提交规则见 [Context Engine](./context-engine.md)）。
   - **请求头快照与热态/冷启动状态同源**：
     - **请求头落盘（`request_header`）**：每次模型调用前将当前 `{ model, prefixHash, system, tools }` 与活跃段最新一条 `request_header` 比对，段首写 `initial`、冷启动恢复首步写 `resume`、前缀换血或模型变化写 `change`，写盘失败同样转入 `recovery_required`；`HostState` 同步暴露当前 `activeSegment` 与 `activeSegmentFile`。
     - **水位同源**：热态 `lastActualInputTokens` 仅在 `appendTurn()` 成功提交后按该轮用量更新；冷启动从活跃段末尾逆序扫描，遇 `segment_started` 或 `tool_cleared_checkpoint` 归零，跳过 `source === "compaction"`，仅恢复最近一条普通推理用量。
     - **跨天日期同源**：热态推进与冷启动恢复统一取活跃段最近一条成功产出 `assistant_message` 回合所对应的前驱 `user_message.ts` 本地日历日期（无历史回复取 `start()` 当日），跨天首轮将 `current_date` 持久化写入 `user_message.turnMetaLines`，由投影层统一渲染 `<turn_meta>`。
     - **活跃段与全量查询分工**：`getHistory()` 读取当前活跃段；`getFullHistory()`、`getMetrics()` 与 `listRecentFiles()` 跨全部分段去重聚合，保证持续主会话切段后指标与近期文件不断档。

3. **跨通道异步审批、单回合强制收紧与因果有序事件总线**
   - **不可变事件总线与脱敏 DTO**：对外广播的全部 `HostEvent` 发射前均经深冻结（含 `approval_requested` 外层、`ApprovalRequestView` 与 `correlationMeta`，不含 `ToolDefinition.execute` 且与内部执行参数物理隔离）；事件分发器内置 FIFO 重入队列，保证同步应答或取消触发的后续事件严格晚于当前事件投递完毕。
   - **单一可撤销审批入口**：通道身份由可信适配层注入，审批结算仅通过 `subscribe(listener, { canApprove: true, approverId })` 返回的 `HostSubscription.resolveApproval` 句柄执行；`unsubscribe()` 后句柄立即永久失效；插件 `onHostEvent` 不持有审批句柄。
   - **审批收口不变量**：不设默认超时；先登记待审项并切 `awaiting_approval`（复检未取消后再广播 `approval_requested`）；无在线 `canApprove` 订阅者或最后一位断开时立即按 Fail-Closed 拒审；所有结算路径共用幂等原子函数，仅发射一次 `approval_resolved`。
   - **单回合强制收紧与可信通道鉴权**：`turnPolicy` 在入队时快照并经回合级桥接传入 `PermissionGate`（裁决优先级与 `forced: true` 语义见 [Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)）；`setPermissionMode`、`/mode` 与本地路径能力仅限 `trustedChannels` 白名单调用。

4. **`/` 斜杠指令平面（防自锁上下文与可判定语法）**
   - 命令名匹配 `^[a-z][a-z0-9_:-]{0,63}$`；按 `mode` 判别绑定上下文（函数属性逆变检查）：
     - **`control`**：接收含 `compact()` 与 `setPermissionMode()` 的 `ControlCommandContext`，经 `runCommand` 显式执行（不占主回合槽，内置 `/help` `/stats` `/mode` `/compact`），广播带 `channel` / `requestId` 的 `command_result`。
     - **`inline_expand`**：接收物理不含 `compact()` / `setPermissionMode()` 的只读 `ExpandCommandContext`，杜绝回合内重入调度器自锁；未来 Skill 快捷唤起归入 `/` 平面。
   - `sendMessage()` 仅在 Markdown 围栏代码块与行内反引号外扫描已注册 `inline_expand`（支持 `\/name` 转义），未知指令原样保留，单轮不递归，展开产出的附件与原始附件合并后统一过附件安全管线。

5. **`@` 近期文件与有界附件接入边界**
   - 不扫全盘文件；`listRecentFiles` 仅向 `trustedChannels` 开放，从全部分段 `user_message.attachedPaths` 与成功工具调用参数提取候选，大小写不敏感去重、按最新 `seq` 降序并实时复核 `path-policy` 只读可见性。
   - 附件在回合出队时统一归一化：
     1. **通道隔离**：仅 `trustedChannels` 允许提交宿主本地路径（`file` / `image_path`），非可信通道仅允许 `image_data`。
     2. **句柄绑定路径校验（独立 Worker 非阻塞 I/O）**：主线程仅做通道校验与纯路径解析；Windows 由专用后台 Worker（[win-attachment-worker.ts](../../src/host/win-attachment-worker.ts)）在后台线程绑定同一句柄完成路径策略复核、原生可取消有界读取与关闭；停机复用幂等关闭 Promise 有界等待 `shutdown_ok`，超时显式上报并 `unref()` 释放进程退出引用，Worker 异常崩溃则立即终止并上报。
     3. **有界读取、指针降级与图片校验**：文本超出字节或 Token 预算降级为路径指针，二进制/非 UTF-8 降级为指针；图片按上限有界读取，复用共享帧结构校验（见 [Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)）并经原子 Blob 落盘去重（见 [Event Sourcing](./event-sourcing.md)）。

6. **插件注入 Host 生命周期**
   - 插件统一实现 `HostPlugin`（`AgentPlugin` 逆变兼容），通过隔离 `HostExtensionApi` 接入 `startSignal`、`registerCommand`、`invalidatePrefix`、`notify`、`readEvents`、`onHostEvent` 与 `onDispose`（启动期与运行期共用同一 LIFO 回收栈）。
   - 启动期异常或 `stop()` 介入时，先撤销写/注册/通知能力再触发 `startSignal.abort()`，保留 `onDispose` 至在途 `setup()` 结束后再逆序回滚；观察者抛错走 `onError` 隔离且不向事件总线递归投递 `error`。

### 后续演进（TODO）

- `TODO`：一次性隔离运行（Ephemeral Loop）旁路，承载高噪音定时巡检且不污染主会话分段日志。
- `TODO`：上层多 Session 管理容器与薄传输网关（HTTP / WebSocket / Electrobun IPC / IM Adapter）。

## 与其他架构的关系

- **[Agent Loop](./agent-loop.md)**：基座在单一串行调度器中驱动 `runAgentLoop`，承接工具执行期取消后的已启动批次收尾与 `appendTurn`，并传递全链路 `AbortSignal`。
- **[Event Sourcing](./event-sourcing.md)**：基座是单会话 `SegmentedSessionStore` 的唯一独占写者，保障延迟落盘顺序、请求头落盘、串行审计写入、压缩切段与冷启动恢复；崩溃前滚自愈、Blob 原子发布与有界图片投影规则归属该文档。
- **[Context Engine](./context-engine.md)**：基座调度两档前缀换血与自动/手动减压双入口；四抽屉冻结、两段减压算法、七段摘要校验与 `post_tool_use` 截断落盘规则归属该文档。
- **[Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)**：基座复用工具注册、钩子管道、权限门（含单回合强制 `turnPolicy`）与共享图片帧校验，向外桥接脱敏审批 DTO。
- **[Model Provider](./model-provider.md)**：基座显式注入单一主力 `ModelProvider` 实例，消费归一化后的已提交普通推理用量驱动水位判定。

## 曾经否决的方案

- **将基座设计为全局服务定位器（开放所有模块实例给插件互调）**：引入隐式循环依赖，击穿最小权限边界，破坏 LIFO 原子卸载与独立单测能力。
- **在公开事件与状态中直接暴露内部 `ApprovalRequest`（含可执行函数）或开放未绑定订阅身份的全局 `resolveApproval`**：泄漏可执行句柄并破坏序列化与撤销语义；对外统一暴露深冻结纯数据 DTO，审批仅经可撤销订阅句柄结算。
- **让 `inline_expand` 与 `control` 共用含 `compact()` 的指令上下文**：回合内句中展开调用 `compact()` 会等待当前调度槽造成死锁；按 `mode` 拆分为两个隔离上下文。
- **在基座内部耦合 HTTP / WebSocket / 桌面端框架**：把网络监听负担强加给 CLI 与离线测试；传输协议应作为基座外侧的薄适配层存在。
- **按计时器猜测各厂商服务端缓存 TTL 决定前缀换血**：各厂商缓存有效期差异极大且无统一协议保证；仅依赖冷重启与 Compaction 提交两个确定性自然边界。
- **为 `@` 提及扫描全盘本地文件或提前引入 `MentionProvider` 插件插槽**：无强制工作区下全盘扫描噪音大且低效；当前收敛为上下文近期文件与结构化附件，Skill 唤起统一归入 `/` 平面。
- **为挂起审批硬编码默认倒计时超时**：本机交互场景中用户短暂离开会导致工具误拒；改为无在线审批订阅者或最后一位断开时即时 Fail-Closed 拒绝。
