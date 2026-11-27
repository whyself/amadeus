---
date: 2026-11-27
code:
  - src/host/types.ts
  - src/host/commands.ts
  - src/host/attachments.ts
  - src/host/win-attachment-worker.ts
  - src/host/session-host.ts
---

# Session Host

## 是什么

Amadeus 的单 Session 后端基座：位于底层五大机制模块（`core`、`session`、`providers`、`runtime`、`context`）与一切外部交互通道（CLI、Web、桌面端、即时通讯网关）及扩展插件之间的唯一总控层。

基座保持**传输无关**（零 HTTP/WebSocket/终端 UI 依赖）、**领域无关**（不预设记忆、MCP、浏览器、定时调度或特定 IM 平台的具体业务），并遵守**单向控制反转**（基座驱动插槽与事件流，插件间不直接持有彼此实例互调，按功能边界独立拆分并通过松耦合消息订阅协作）。外部可通过零硬编码业务插件的 `createSessionHost` 自定义装配，或通过 `createDefaultSessionHost` 一键装配内置工具与上下文截断插件。接口签名与载荷定义见 [types.ts](../../src/host/types.ts)。

```mermaid
flowchart TB
    subgraph Surfaces["外部界面与传输网关"]
        CLI["终端 CLI / TUI"]
        Web["Web / 桌面端"]
        GW["外部传输网关"]
    end

    subgraph Host["单 Session 后端基座 SessionHost"]
        Out["对外控制面: 消息调度 / 审批桥接 / 指令执行 / 模型与插件热切换 / 历史与近期文件 / 事件流"]
        CoreSM["单会话调度器: 独占目录写锁 / 串行出队 / 取消隔离 / 前缀与工具版本门禁 / 减压编排"]
        In["对内扩展口: 事务性注册插槽 / 平级运行期能力 / 身份绑定与激活代数撤权总闸"]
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
    GW --> Out

    CoreSM --> P1
    CoreSM --> P2
    CoreSM --> P3
    CoreSM --> P4
    CoreSM --> P5
```

### 插件如何通过 Host 注入功能

外部能力（内置工具、上下文截断、长期记忆、MCP、浏览器外设、定时调度以及可热插拔的外部消息通道插件等）均按功能边界拆分为独立插件接入。Host 将插件扩展能力清晰划分为**注册期插槽**与**运行期能力**两类：注册期插槽仅在激活事务窗口内开放并随提交原子生效，运行期能力在提交完成后平级开放并受统一撤权总闸守卫，跨插件协作通过松耦合消息订阅与可选依赖降级完成：

```mermaid
flowchart TB
    Plugin["任意内置或业务插件\n工具 / 记忆 / MCP / 浏览器 / 定时调度 / 外部通道"]

    subgraph RegSlots["注册期插槽（仅激活窗口内有效，原子提交）"]
        R1["工具与四大推理钩子插槽\n向模型暴露动作并接入推理与权限门"]
        R2["斜杠指令、前缀与元信息插槽\n挂载控制或展开指令、抽屉 3 静态块与抽屉 4 尾部快照"]
        R3["事件目录、宿主事件订阅与资源回收插槽\n声明可订阅事件、监听事件流并登记逆序释放动作"]
    end

    subgraph RuntimeCaps["运行期能力（平级开放，受提交门禁与激活代数撤权守卫）"]
        C1["只读观察、前缀失效与提醒协作\n读活跃段与已提交段链 / 查插件与事件目录 / 查宿主状态 / 提醒与静默事件"]
        C2["人类通道交互能力\n绑定插件固定通道发消息与执行指令 / 中止活跃回合 / 显式登记可撤销审批句柄"]
        C3["系统触发能力\n投递非人类系统触发信号 / 撤销本插件当前代数未落盘触发"]
    end

    Plugin --> RegSlots
    Plugin --> RuntimeCaps

    R1 --> M1["生效于：模型工具表、推理主循环与权限门"]
    R2 --> M2["生效于：指令分发与四抽屉缓存前缀治理"]
    R3 --> M3["生效于：跨插件发现、事件推送与 LIFO 回收栈"]
    C1 --> M4["生效于：离线消费、跨插件协作与只读状态对齐"]
    C2 --> M5["生效于：可热插拔外部通道接入与跨通道审批"]
    C3 --> M6["生效于：单会话串行调度器搭便车与独立唤醒"]
```

- **默认组装清单**：默认工厂自动前置组装“基础本地工具”与“超长工具输出截断”两项内置插件，加上宿主自带的基础控制指令；其余业务插件、定时调度插件与外部通道插件均按需追加到同一插件列表，无需外侧手工挂接宿主实例。
- **隔离、松耦合协作与回收**：每个插件只拿到专属隔离扩展入口（绝不暴露完整 `SessionHost` 实例），无法绕过权限门、冒充其他通道身份或直接操控其他插件实例；跨插件协作通过不可变纯数据消息订阅完成，且按功能边界拆分可选协作能力——当依赖的前置插件未注册或处于禁用状态时，对应协作子功能保持未启用而不阻断主插件运行；激活阶段槽位注册与提醒全部暂存并在成功后原子发布，失败、卸载或停机时同步撤权、摘除槽位、中止在途指令并按后进先出顺序执行外部清理。

### 核心设计约束与不变量

1. **目录独占写锁、单一串行调度边界与唯一回合终态**
   - **独占目录写锁**：`start()` 通过 [SegmentedSessionStore](../../src/session/store.ts) 显式获取会话目录独占锁并执行冷启动恢复；锁冲突或未清理残锁以显式错误拒绝启动，启动回滚与 `stop()` 在全部写入与清理静止后释放锁。
   - **有限状态机**：单会话运行态受严格状态机约束：`created` → `starting` → `ready` ↔ `running`（可进 `awaiting_approval` 或自动 `compacting`） / 手动 `compacting` → `stopping` → `disposed`；非停机写盘提交结果不确定时转入 `recovery_required`。
   - **调度与取消解耦**：单一调度器拥有出队与写盘权，审批结算、`abort()` 与 `stop()` 在调度器等待期间独立推进。`abort()` 与 `interrupt` 仅取消活跃回合或压缩，不误伤运行期插件热切换事务与排队中的模型热切换任务；`stop()` 采用合作式停机，同步关闭入口、撤销插件与指令写权、广播取消信号、等待在途写盘与资源回收全部结束后释放目录锁并进入 `disposed`。
   - **双投递模式与延迟落盘**：
     - **`queue`（默认）**：新消息在入队时深拷贝快照输入、附件、经校验的纯 JSON `correlationMeta` 以及 `turnPolicy`（规则对象与数组冻结，正则保持独立可复用副本），暂存 FIFO 队尾，出队后才展开、校验附件并落盘 `user_message`。
     - **`interrupt`**：向活跃回合/压缩触发 `abort()`（同步拒绝挂起审批）并将新消息插入所有普通排队回合之前（规划接入模型热切换后，统一维护规则：维护任务队列项保留在插队普通回合之前执行，确保插话回合直接消费已排队的模型与插件更新）；处于展开、附件校验、前缀刷新、动态元信息采集、流式生成或压缩摘要阶段时协作中止；处于工具执行阶段时等待已启动批次返回、跳过后续批次并完成 `appendTurn` 无损落盘后再切入新消息；若取消发生于在途写盘已启动之后，保留已提交记录——最终回复写盘成功以 `completed` 结算，工具迭代或检查点写盘完成后跳过下一轮模型调用并以 `aborted` 结算。
   - **停机与故障完整结算**：`stop()` 将未出队回合以 `cancelled` 结算、未出队压缩、模型切换与插件任务以取消错误结算；非停机期间任一持久化写入失败立即转入 `recovery_required`，所有未开跑回合以 `failed` 结算、排队维护任务以失败结算，直到 `stop()` 销毁并冷重启恢复。每个被接受的 `turnId` 有且仅有一次 `turn_finished` 终态事件。

```mermaid
stateDiagram-v2
    [*] --> created: 构造基座
    created --> starting: 获锁与启动恢复
    created --> disposed: 直接停机
    starting --> ready: 装配与首次冻结就绪
    starting --> created: 启动失败回滚并释锁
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
    stopping --> disposed: 合作式收尾并释锁
    disposed --> [*]
```

2. **工具版本一致性、前缀换血调度与冷启动状态同源**
   - **工具与冻结前缀版本门禁**：基座维护工具注册表版本与冻结前缀对应版本；任何涉及工具增删的插件切换强制触发 `next_turn` 刷新，并在普通推理、自动压缩与手动压缩全部模型入口前强制对齐版本。工具版本失配期间若任一 `PrefixProvider` 失败，按 Fail-Closed 阻断本次模型调用；工具版本一致而仅纯静态文本刷新失败时，保留既有冻结前缀并经 `onError` 上报。提供方自行抛出 `AbortError` 而宿主信号未取消时按刷新失败处理。
   - **静态前缀汇总与两档换血**：重冻静态前缀时先采集主配置 `prefixProvider`，再按插件稳定登记序与插件内注册序汇总活跃插件贡献的非空 `SystemBlock`（热关再重开不改变顺序与 `prefixHash`）。`next_turn` 覆盖 `on_boundary` 并由代际号防止并发丢失；`on_boundary` 仅在冷重启与 Compaction 提交边界顺手刷新，提交后若未能当场刷新则顺延至下一安全模型入口补齐。
   - **双入口减压编排**：自动减压在每轮 `getContext` 达到触发水位时切 `compacting` 调用 [Context Engine](./context-engine.md)（`mode: "auto"`）；`compact()` 与 `/compact` 汇入单会话调度器切 `compacting` 调用显式手动模式（`mode: "manual"`）。仅实际发生 `tool_cleared` 或 `compacted` 时发射 `context_relieved`。
   - **热态与冷启动同源**：
     - 每次常规模型调用前比对当前请求头与活跃段最新 `request_header`，按需写入 `initial` / `resume` / `change`；
     - `lastActualInputTokens` 热态仅在 `appendTurn` 成功后更新，冷启动从活跃段末尾逆序恢复最近一条非压缩普通推理用量（遇 `segment_started` 或 `tool_cleared_checkpoint` 归零）；
     - 跨天日期与 `user_message` 落盘时间戳共享单次时钟采样，冷启动从活跃段最近一条成功产出 `assistant_message` 回合的前驱 `user_message.ts` 恢复；
     - 动态插件元信息按整次总超时预算并发竞速采集（主取消优先，单提供方整组校验拒绝换行、长度超限及 `<turn_meta>` / `current_date:` 保留标记），通过显式清空标记区分“无变化”与“已知为空”，切段后新段首轮重置基线必发，冷启动仅扫描当前段非抄录事件恢复基线；
     - `getHistory()` 仅读当前活跃段，`getFullHistory()`、`getMetrics()` 与 `listRecentFiles()` 跨已提交封存链去重聚合。

3. **跨通道审批、强制权限下限与因果有序事件总线**
   - **进程内可信适配边界**：基座面向同进程可信适配层与可信插件运行；外侧通道身份由适配层鉴权后注入（外侧控制面拒绝使用 `plugin:` 保留前缀防冒充插件身份），内侧通道插件身份由宿主运行期强绑定为 `plugin:<pluginName>`。普通只读订阅者可按因果序观察事件流（含审批状态变迁），审批结算权严格绑定于外侧 `canApprove: true` 订阅句柄或内侧插件显式登记的可撤销审批句柄（实际人工确认真实性由持有该句柄的同进程可信适配层或插件负责，宿主通过强绑定 `approverId` 保障审计归属与可撤销性）。远端多租户或不可信客户端接入须由外层传输网关负责身份鉴权与全量事件/历史范围裁剪。
   - **不可变事件总线与独立审批 DTO**：所有 `HostEvent` 发射前均经深冻结；审批视图物理剥离 `ToolDefinition.execute` 并深克隆执行参数，但不对参数文本做通用脱敏。事件总线内置 FIFO 重入队列，保证同步应答或取消引发的后续事件严格晚于当前事件投递；若挂起审批在 `state_changed(awaiting_approval)` 回调中已被取消或结算，不再重复弹出对应 `approval_requested`，且每笔审批的 `approval_resolved` 至多发射一次。
   - **审批收口与通道权限下限**：不设默认审批超时；外侧带审批权订阅者与内侧已显式登记审批句柄的活跃插件共同构成宿主的在线审批者集合，无在线审批者或最后一位注销/断开/热停用时立刻按 Fail-Closed 拒审，结算路径幂等且仅发射一次 `approval_resolved`。对所有非 `trustedChannels` 回合（含默认未列入 `trustedChannels` 的插件绑定通道 `plugin:<pluginName>`），宿主强制合并可选 `untrustedChannelPolicy` 与回合 `turnPolicy` 并禁用 `full_access` 静默放行——任何经静态规则、风险级别或 `pre_tool_use` 钩子（含动态 MCP 元工具）裁定为 `ask` 的调用均必须经人工审批，`deny` 始终最高优先级。`setPermissionMode`、`/mode`、`/compact`、`/plugins enable|disable`、模型与思考档位热切换写接口、配置重载、`/model` `/effort` 变更分支、本地路径附件与 `listRecentFiles` 均仅限 `trustedChannels` 调用；将某插件通道 `plugin:<pluginName>` 加入 `trustedChannels` 即等同于向该通道开放上述全部可信通道控制权限与本地路径附件能力。

4. **`/` 斜杠指令平面（隔离上下文与单次解析）**
   - 命令名匹配 `^[a-z][a-z0-9_:-]{0,63}$`，按 `mode` 判别绑定上下文：`control` 持有经命令生命周期与插件激活代数双重守卫的写上下文（内置 `/help` `/stats` `/mode` `/compact` `/plugins` `/model` `/effort`；命令返回、被中止或所属插件停用后上下文立即失效，且插件指令禁止在执行中禁用自身）；`inline_expand` 持有物理不含写控制方法的只读上下文，防止回合内重入调度器自锁。
   - 句中展开仅在 Markdown 围栏代码块与 CommonMark 等长反引号行内代码外扫描已注册 `inline_expand`（支持 `\/name` 转义），未知指令原样保留；经 `runCommand` 显式执行的 `inline_expand` 产物直接走单次入队路径跳过二次展开，但照常执行通道鉴权与附件管线。

5. **`@` 近期文件与有界附件接入边界**
   - 不扫全盘文件；`listRecentFiles` 仅向 `trustedChannels` 开放，按已提交段链顺序跳过抄录副本，结合同段同批次成功工具调用与 `attachedPaths` 去重提取，按跨段单调位置降序并实时复核 `path-policy` 只读可见性。
   - 附件在回合出队时统一归一化（覆盖显式附件与命令展开附件）：
     1. **通道隔离与回合配额**：仅 `trustedChannels` 允许宿主本地路径；先校验单回合附件总数量、单件与总内联字节/Token、原始 Base64 长度与总图片字节预算，全部校验通过后再统一落盘图片 Blob。
     2. **句柄绑定路径校验（独立 Worker 非阻塞 I/O）**：主线程仅做通道校验与纯路径解析；Windows 由专用后台 Worker（[win-attachment-worker.ts](../../src/host/win-attachment-worker.ts)）在后台线程绑定同一句柄完成路径策略复核、原生可取消有界读取与关闭；停机复用幂等关闭 Promise，异常路径统一结算挂起请求并终止 Worker，超时路径显式上报并 `unref()` 释放进程退出引用。
     3. **指针降级与图片帧校验**：超预算文本、二进制或非 UTF-8 文件降级为路径指针；图片按剩余预算有界读取并复用共享帧结构校验与原子 Blob 落盘。

6. **插件事务生命周期、平级运行期能力体系与撤权总闸**
   - **注册期与运行期二分模型**：扩展接口定义见 [types.ts](../../src/host/types.ts) 中的 `HostPlugin` 与 `HostExtensionApi`，绝不向任何插件暴露完整 `SessionHost` 实例。
     - **注册期插槽**：工具注册、四大生命周期钩子、斜杠指令、静态前缀提供方、动态元信息提供方、事件目录声明与 `onHostEvent` 监听仅在 `setup()` 激活窗口内开放，窗口随提交立即关闭；`onDispose` 在激活期间与提交后、撤权关闭前均可登记。
     - **运行期能力（平级开放、零白名单配置）**：只读观察（`readEvents` 读取当前活跃段、`readSegments` 按已提交段链支持 `sealedOnly` / `afterSegment` / `limit` 游标分页、`listPlugins`、`listPluginEvents` 与只读宿主生命周期状态查询）、`invalidatePrefix`、`notify`、`emitPluginEvent`，连同**人类通道交互能力**与**系统触发能力**全部作为 `HostExtensionApi` 的标准平级运行期能力开放，均受统一激活代数与撤权总闸守卫（撤销后只读列表返回空数组）。外侧控制面同步保留 `enqueueTrigger` 与 `cancelPendingTriggers`，与外侧 `sendMessage` / `runCommand` / `abort` 对称，供可信嵌入方与基座调度测试直接调用。
   - **人类通道能力与系统触发能力的物理隔离与双轨权限模型**：
     - **人类通道交互能力**（供可热插拔外部通道插件接入，如飞书机器人等）：提供绑定固定通道的消息投递、斜杠指令执行、中止当前活跃回合，以及按需显式登记的可撤销审批句柄。
       - **通道身份运行期强绑定**：插件发人类消息或执行指令时入参不含通道名，宿主在运行期闭包内硬编码注入固定通道名 `plugin:<pluginName>`（外侧控制面保留 `plugin:` 前缀防跨面冒充），彻底杜绝冒充 `cli` 等本地通道；该通道默认不在 `trustedChannels` 内，自动落入非可信通道权限下限，按需提升可信度时直接将该通道名加入宿主既有 `trustedChannels` 配置（同时开放对应可信控制指令与本地路径附件）。
       - **审批权显式登记与快照边界**：普通插件激活后不计入宿主“在线审批者”集合；仅当插件在运行期显式登记审批者身份并持有未注销的审批句柄（`approverId` 由宿主运行期强绑定为 `plugin:<pluginName>`）时，才计入在线审批者池并可执行审批结算与读取深冻结挂起审批快照（与 `approval_requested` 共享同一结算幂等与因果序语义）。通道断线时插件可随时主动注销该句柄；最后一个在线审批者注销时立即触发 Fail-Closed 拒审。
       - **最小权限边界**：人类通道能力绝不暴露宿主管控面（`start`/`stop`、插件热切换、`setPermissionMode`、`compact`、`listRecentFiles` 等）。
     - **系统触发能力**（供自动化调度与事件触发类插件接入，如 `scheduler`）：提供非人类系统触发投递与按条件撤销挂起触发。投递产物携带非人类来源标记（`origin: "system_trigger"` 或搭便车 `attachedTriggers`），与人类通道走独立权限规则——默认跟随宿主当前权限模式（支持单触发显式 `disableFullAccess: true` 收紧），并施加不可豁免的反递归回合策略（硬禁规则写工具）与单会话串行调度器有界缓冲约束。宿主在内部为每笔触发标记来源与激活代数 `(pluginName, activationSeq)`（与外侧投递分属独立命名空间）：该归属同时参与 `pendingTriggerBuffer` 合并键隔离（防止跨插件或跨代数同名规则互相覆盖），且插件撤销操作仅作用于自身当前激活代数的未落盘触发。
   - **激活暂存提交、`setup()` 提交完成前禁发与兼容边界**：
     - `setup()` 期间全部槽位注册、提醒、静默插件事件与前缀失效请求写入激活实例专属暂存区，仅在 `setup()` 正常返回且未取消时复检冲突并一次性同步提交，随后立即关闭槽位注册窗口并按发生顺序广播暂存事件（启动期延后至 `ready` 广播，确保全部初始插件完成订阅）；只读查询（`listPlugins`、`listPluginEvents`、`readEvents`、`readSegments`、`getHostStatus`）与 `onDispose` 在 `setup()` 期间继续可用；
     - 在激活事务完成原子提交前（含 `setup()` 同步与异步阶段，以及启动期宿主切入 `ready` 前），所有运行期主动控制与投递入口均处于禁发守卫态：发人类消息、执行指令、投递系统触发与登记审批句柄在产生任何副作用前直接拒绝报错（Fail-Closed），中止回合静默忽略，审批结算返回 `false`，且未提交插件绝不计入在线审批者。任一步失败或取消时清空暂存区、同步撤权并 LIFO 执行外部 `onDispose`。
   - **静默插件事件通道与可选依赖降级**：插件可通过 `emitPluginEvent(topic, payload)` 发布领域无关的静默事件（与面向用户界面的 `notify` 严格分离，界面通道默认忽略）。宿主强制校验 `topic` 格式（`^[a-z][a-z0-9._:-]{0,127}$`）、校验并深冻结纯 JSON `payload`（拒绝访问器属性与非纯 JSON 对象）、自动注入发送方 `source: pluginName`，并经因果有序事件总线投递给订阅方 `onHostEvent`。`listPlugins()` 返回外层与条目均冻结的只读快照：启动期先预登记全部配置插件（`enabled` 反映配置意图，`active` 反映是否已完成激活），消费者可在 `setup()` 中依据 `enabled` 判断依赖是否已配置，在 `state_changed(ready)` 后重查 `listPlugins()` 确认依赖 `active === true`，并在运行期结合 `plugin_changed` 与 `active` 跟随热启停；依赖缺失或禁用时对应协作子功能保持未启用。扩展插件源码统一归档于 `src/plugins/<name>/`（与 `docs/plugins/` 一一对应），由 `bun run check:arch` 静态强制核心模块禁止反向导入插件、插件间禁止直接互相导入的单向依赖边界。
   - **热切换、即时撤权总闸、写盘撤销边界与审批防死锁**：配置期通过 `disabledPlugins` 预登记暂不激活的插件（插件名与禁用清单统一拒绝首尾空白与保留名 `host`，未知禁用项经 `onError` 诊断）；运行期热加载、热卸载与热开关均排入单会话串行调度器。为避免“活跃回合卡在 `awaiting_approval` 等待唯一在线审批插件，而停用/卸载该插件的维护任务又排在活跃回合之后”的循环等待死锁，当宿主受理针对某插件的停用或卸载请求且该插件持有活跃审批句柄时，**立即同步吊销其审批句柄并移出在线审批者集合**（若剩余在线审批者归零，即刻触发 Fail-Closed 拒绝挂起审批以解除阻塞），随后维护任务在串行调度器中按序推进完整卸载：
     1. 立即失效旧激活代数，吊销该插件全部运行期能力（`notify`、`emitPluginEvent`、只读观察、通道发消息/执行指令/中止回合、系统触发投递/撤销与全部审批句柄）；
     2. **以写盘开始为系统触发撤销边界**：同步撤销并按 `cancelled` 结算该插件当前激活代数下处于 `pendingTriggerBuffer`、排队 `taskQueue` 或已出队但尚未发起 `store.append` 的全部待结算触发（写盘前复核激活代数是否仍有效）；已发起在途写盘的触发不再伪造 `cancelled`，写盘确认成功按 `committed` 结算，写盘结果不确定时转入 `recovery_required` 并保留 `deliveryId` 供冷恢复对账；
     3. 确认已注销该插件全部审批句柄并复核剩余在线审批者集合（归零则 Fail-Closed 拒审）；
     4. 摘除全部注册期槽位、取消该插件命令尚未出队的派生任务、中止并等待该插件在途控制指令退出，最后按 LIFO 顺序执行外部 `onDispose`（由插件在 `onDispose` 中等待自身异步落盘与清理静止）。安全钩子与被保护工具同属同一插件以保证同生共死；跨插件强制拒绝归属宿主权限门。插件的长期禁用期望状态由外层应用配置持久化，宿主通过 `plugin_changed` 事件通知状态变更。

7. **运行期模型与思考档位热切换控制面**
   - **依赖反转与零密钥边界**：基座坚持不读取磁盘 YAML、不接触环境变量也不持有明文 `apiKey`；外层装配入口按需注入可选模型解析器（契约定义见 [Model Provider](./model-provider.md)）。未注入解析器时，基座保持传统单模型模式，仅允许只读查询当前活跃模型并拒绝运行期切换。
   - **可信通道控制面与斜杠指令**：只读查询当前活跃模型与脱敏档案列表允许任意已接入界面展示；所有写控制入口（模型/档位热切换接口、模型目录重载及 `/model <profile> [effort]`、`/effort <level>` 变更分支）均强制校验 `trustedChannels`：
     - `/model` 无参数只读返回当前活跃模型与脱敏档案列表；`/model <profile> [effort]` 切换目标档案及可选思考档位（省略 `effort` 时取目标档案的 `defaultEffort`）；
     - `/effort` 无参数只读返回当前档位与当前活跃档案声明的可用档位列表；`/effort <level>` 在调度器**出队执行时**基于当时最新活跃档案声明的 `supportedEfforts` 与最新已提交目录校验并切换思考档位。
   - **单一串行槽共同提交事务与取消/停机边界**：
     - 热切换请求进入单会话串行调度器，严格在回合与压缩边界出队执行，绝不中途替换在途推理循环的 `ModelProvider` 或污染当前落盘。解析阶段在变更任何运行态前完成档案合法性、最终请求体档位兼容性、凭据就绪性与 `ContextPressureConfig` 预算校验（Fail-Fast），任一失败直接拒绝并保持当前活跃模型毫发无损。
     - **与外层关联插件的同槽原子提交**：模型切换与关联插件重绑（如外层 `ds-web-tools` 按新原生联网能力避让重建）在**同一个串行调度槽内**按“预检停机与合法性 → 暂存目标模型与插件替换事务 → 复检未进入停机 → 同步提交活跃模型与插件槽位并标记 `next_turn` 前缀刷新 → 广播 `model_changed` 与 `plugin_changed`”推进，严禁在槽内反调外层排队 `unloadPlugin`/`loadPlugin` 造成自等待或中间撕裂窗口。若暂存或协同重绑任一步失败，或此时已进入 `stopping`/`disposed`，一律**整笔事务拒绝并回滚**（保持旧模型与旧插件原封不动，不发射幽灵事件）；提交后紧随的普通回合、插话回合及手动 `/compact` 均在既有工具版本门禁前完成前缀重冻，保证看到完全一致的“模型 + 工具表 + 冻结前缀”。
     - **中止与插队**：`abort()` 不取消排队中的模型切换；`interrupt` 遵循第 1 节混合队列规则，使已排队维护任务先于插话回合提交。
   - **上下文水位联动与缩容请求放行门禁**：
     - 切换提交时原子替换活跃 `ModelProvider`、活跃模型元信息、`contextPressure`（更新 `contextWindow` 与 `maxOutputTokens`）及可选按窗口派生的 `loopGuard` 上限，并在发生模型/端点切换或窗口缩容时置起**上下文复核门禁标志**。
     - **冷启动来源配对与首轮复核**：冷启动恢复 `lastActualInputTokens` 时，核对活跃段最近一条非压缩 `usage_recorded` 与其前驱最近一条 `request_header` 的 `(profileId, protocol, modelId, endpointDigest)`（兼容缺新字段的历史事件）；若来源不匹配、旧头缺字段或窗口小于历史配置，同样置起复核门禁标志。
     - **完整出站估算与 Fail-Closed 门禁**：复核门禁处于激活状态时，每次常规模型请求在最终组装完毕（覆盖冻结 `system`、`tools`、投影 `messages` 含图片保守估算以及 `before_llm` 改写后内容）后，按目标档案可用输入预算（`contextWindow - maxOutputTokens`）执行估算复核，而非仅依赖 `lastActualInputTokens`：
       1. 触达触发水位时进入自动减压（优先零成本阶段 A 清理）；
       2. 阶段 A 清理后若仍超出新模型可用输入预算，拒绝向小窗口模型发起其装不下的阶段 B 摘要请求，直接按 **Fail-Closed 拒绝本次发送**并保留全部历史（提示用户切回大窗口模型先手动执行 `/compact` 或缩短输入），且门禁标志保持生效直至有一次常规请求通过复核并成功 `appendTurn` 刷新新模型真实 `LlmUsage`。
   - **事件溯源审计与实时事件广播**：
     - 保持既有请求头写入顺序：活跃段尚无 `request_header` 时写入 `initial`（空段或仅含切段起点）或 `resume`（冷重启既有对话段），后续请求头与最新记录比对差异时自动写入 `request_header (reason: "change")`。`RequestHeaderSnapshot` 扩展的可选脱敏字段与重建契约见 [Event Sourcing](./event-sourcing.md)。
     - 切换提交成功后立即向因果有序事件总线发射深冻结的 `model_changed` 事件（携带变更前后脱敏模型快照），并同步更新 `HostState` 中的活跃模型状态与 `modelId`。
   - **关联模块边界约束**：
     - **后台记忆整理（Mind Daydream）**：`SessionHost` 保持领域无关，由外层装配层按 [Mind](../plugins/mind.md) 约定注入模型入口。
     - **独立联网插件避让（`ds-web-tools`）**：`SessionHost` 保持零插件耦合；外层通过上述同槽提交协同钩子维系原生云端联网与 `ds-web-tools` 的双向互斥不变量，详见 [Ds Web Tools](../plugins/ds-web-tools.md)。

### 后续演进（TODO）

- `TODO`：提供 `recovery_required` 状态的进程内恢复动作，避免异常落盘后必须重启进程恢复。
- `TODO`：一次性隔离运行（Ephemeral Loop）旁路，承载高噪音定时巡检且不污染主会话分段日志。
- `TODO`：上层多 Session 管理容器与薄传输网关（HTTP / WebSocket / Electrobun IPC / 外部 IM 网关，含远程鉴权与事件范围裁剪）。

## 与其他架构的关系

- **[Agent Loop](./agent-loop.md)**：基座在单一串行调度器中驱动 `runAgentLoop`，承接工具执行期取消后的已启动批次收尾与 `appendTurn`，并传递全链路 `AbortSignal`。
- **[Event Sourcing](./event-sourcing.md)**：基座通过目录独占锁成为单会话 `SegmentedSessionStore` 的唯一写者，驱动启动恢复、请求头落盘、串行审计写入、压缩切段与已提交段只读游标查询。
- **[Context Engine](./context-engine.md)**：基座维护工具版本与冻结前缀一致性、调度两档前缀换血与自动/手动减压双入口；四抽屉冻结、两段减压算法、七段摘要校验与 `post_tool_use` 截断落盘规则归属该文档。
- **[Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)**：基座复用工具注册、钩子管道、权限门（含非可信通道禁用 `full_access` 放行与单回合强制 `turnPolicy`）与共享图片帧校验，向外桥接不可变审批 DTO。
- **[Model Provider](./model-provider.md)**：基座显式注入活跃主力 `ModelProvider` 与可选模型档案解析器，在回合边界支持可信通道热切换模型与思考档位，并消费归一化后的已提交普通推理用量驱动水位判定。
- **[Mcp Client](../plugins/mcp-client.md)**：以标准 `HostPlugin` 挂载于基座扩展口，复用激活期静态工具注册、`pre_tool_use` 穿透裁决、`registerPrefixProvider`、`registerTurnMetaProvider` 缓存安全快照、`/mcp` 控制指令、`notify` 与 `onDispose`。
- **[Browser Plugin](../plugins/browser-plugin.md)**：以标准 `HostPlugin` 挂载于基座扩展口，复用静态工具注册、读写分离安全钩子、抽屉 3/4 分工、`/browser` 控制指令、`notify` 与 `onDispose`。
- **[Scheduler](../plugins/scheduler.md)**：以标准 `HostPlugin` 纯内侧挂载于基座扩展口，复用事件目录发现、已提交段链只读对账、宿主事件订阅与运行期系统触发能力，在热启停与停机时经统一撤权总闸自动完成时钟、租约与待结算触发闭环。

## 曾经否决的方案

- **将基座设计为全局服务定位器或直接向插件暴露完整 `SessionHost` 实例**：引入隐式循环依赖，使插件可绕过通道身份绑定与宿主管控面（篡改权限模式、加载/卸载插件、停机），破坏 LIFO 原子卸载与独立单测能力；改为按最小能力面暴露受激活代数守卫的隔离扩展口，跨插件协作统一收口为不可变数据消息订阅与未注册依赖自动降级。
- **为插件运行期能力额外维护逐插件白名单开关配置，或迫使定时调度与外部通道拆分为“内侧插件 + 外侧手工 `attachHost`”**：前者引入重复配置负担与过度防御，后者割裂插件生命周期导致启动入口堆砌挂接胶水且热启停难以闭环；改为平级开放运行期人类通道与系统触发能力，依靠宿主强绑定插件通道身份、复用现有 `trustedChannels`、审批权显式登记与激活代数即时撤权总闸守住安全与生命周期底线。
- **让所有活跃插件默认计入在线审批者，或在公开事件中暴露内部 `ApprovalRequest`（含可执行函数）**：前者会导致存在普通活跃插件时无法触发无审批者 Fail-Closed 拒审，后者泄漏可执行句柄并破坏序列化与撤销语义；对外统一暴露深冻结纯数据 DTO，审批仅经外侧带审批权订阅句柄或内侧显式登记且身份绑定的可撤销审批句柄结算。
- **允许插件在 `setup()` 期间直接改写共享表、提前触发/发消息或在运行期随意增删工具**：激活失败会留下无法撤回的命令执行、通知与对话污染，运行期暗增工具会导致模型可见工具表与执行注册表分裂；改为激活事务暂存提交，槽位注册收口在 `setup()` 窗口内，运行期主动能力在激活提交完成前一律禁发。
- **在非可信通道下仅按工具声明的 `riskLevel` 强制审批**：会漏掉 `mcp_call_tool` 这类声明 `read_only` 但实际靠 `pre_tool_use` 钩子裁定 `ask` 的动态元工具；改为对非可信通道（含未列入 `trustedChannels` 的插件通道）在统一权限门中直接禁用 `full_access` 静默放行。
- **在基座内部耦合 HTTP / WebSocket / 桌面端框架或写入可变插件状态文件到事件目录**：前者将网络负担强加给 CLI 与测试，后者破坏事件目录的纯 Append-Only 与配置分离；传输协议与插件期望禁用态持久化均归属外层适配与配置层。
- **按计时器猜测各厂商服务端缓存 TTL 决定前缀换血或为挂起审批硬编码默认超时**：厂商缓存有效期无统一契约，固定审批超时会导致本机用户短暂离开时误拒；前缀换血绑定自然边界，审批采用无在线审批者即 Fail-Closed 拒审。
- **在 `SessionHost` 内直接读取 `models.yaml`、持有明文 `apiKey`，或在活跃回合中途立即替换 `provider`**：前者将磁盘配置与密钥边界耦合进传输无关内核并破坏离线单测可实例化性，后者会令单回合多轮工具调用在跨模型切换时出现协议状态与计费归属撕裂；改为外部装配注入脱敏解析器，并通过单会话串行调度器严格在回合边界原子生效。
- **在基座内部硬编码联动 `ds-web-tools` 或 `mind` 的模型切换逻辑，或在 `model_changed` 后另起异步插件卸载/加载排队**：前者破坏基座领域无关与核心严禁反向依赖插件的边界，后者会在两段排队任务之间暴露中间撕裂态或产生自等待；改为在单会话调度槽内由外层注入通用的同边界暂存提交协同钩子，与模型切换原子收口。
