---
date: 2026-11-25
code:
  - src/context/tokens.ts
  - src/context/prefix.ts
  - src/context/truncation.ts
  - src/context/compaction.ts
  - src/context/plugin.ts
---

# Context Engine

## 是什么

Amadeus 的上下文组装与防爆窗管理层，围绕单模型 Prompt Caching 命中率与中文混合场景 Token 精度设计，由三块轻量机制构成：**四抽屉静态前缀冻结**、**写入时超长工具输出落盘截断**，以及**单压力水位两段递进减压（先零成本 Tool Clearing，压不下再热缓存 Compaction）**。

### 模块分工

- `src/context/tokens.ts`：中英区分 `estimateTokens` / `estimateMessageTokens` / `estimateEventTokens` 与代理对/换行对齐安全切片。
- `src/context/prefix.ts`：`freezePrefix` 静态前缀深冻结、`prefixHash` 计算与 `assemblePrompt` 尾部元信息组装。
- `src/context/truncation.ts`：`createToolTruncationHook`（`post_tool_use` 超长落盘 + 头尾预览，跳过 `read_file`）。
- `src/context/compaction.ts`：单水位两段递进减压（`planToolClearing`、`selectCompactionSplit`、热缓存复用 `runCompactionSummary` 与 `relieveContextPressure`）。
- `src/context/plugin.ts`：`createContextEnginePlugin` 插件封装。

### 组装在提示词中的内容

- **抽屉 4 每轮动态元信息封装**（源码见 [projector.ts](../../src/session/projector.ts) `prependTurnMeta` 与 [prefix.ts](../../src/context/prefix.ts) `assemblePrompt`）：

```text
<turn_meta>
current_date: YYYY-MM-DD
{插件动态元信息行}
</turn_meta>
{用户消息正文}
```

- **压缩切段后新段首交接检查点**（由 `segment_started.handoffSummary` 投影，源码见 [projector.ts](../../src/session/projector.ts) 与 [compaction.ts](../../src/context/compaction.ts#L14-L28)）：

```text
[Compaction Handoff Summary]
以下是系统自动生成的历史上下文交接检查点，用于释放上下文窗口。请直接将其中的信息视为已确认的背景继续工作，不要复述摘要内容，也不要提及上下文刚刚被压缩。
<compacted-summary>
...
</compacted-summary>
```

- **阶段 B 压缩尾消息指令**（复用当前冻结前缀后作为最后一条用户消息追加，源码见 [compaction.ts](../../src/context/compaction.ts#L30-L62) `COMPACTION_INSTRUCTION`）：

```text
你现在需要把上方历史对话浓缩为一份结构化交接检查点，让后续轮次在不丢失关键上下文的前提下无缝继续工作。

请严格按以下 7 个 Markdown 二级标题顺序输出；使用简短条目，不要写冗长散文；若某节暂无内容请写 "(none)"，严禁删节：

## 当前目标与意图
- [用户原始诉求与演进方向，关键措辞原样保留]

## 已确认决策、约束与背景
- [用户明确要求、禁止事项、偏好、格式/架构红线与关键上下文背景]

## 关键事实与指针
- [精确文件路径、URL、截止时间、落盘 offloadPath、外部任务标识与关键数据]

## 已完成进展与修复
- [已完成的事项、遇到过的错误及解决方式、用户纠偏反馈]

## 待办事项
- [明确要求但尚未完成的事项]

## 当前正在进行
- [检查点当下正在推进的具体工作]

## 下一步
- [紧贴最新诉求的唯一明确下一步动作，无则写 "(none)"]

规则：
- 默认使用简明中文条目，原样保留精确的英文路径、标识符、命令、URL 与报错字符串。
- 忠实保留用户的明确指示与纠偏。
- 不要提及本次压缩指令或上下文刚被压缩。
- 仅输出交接摘要正文，不要调用任何工具。
- 若历史中已存在 <compacted-summary> 块，请将其与新进展合并去重，保留仍有效的事实、丢弃过期内容，输出单一完整检查点。
```

### 核心设计约束与不变量

1. **统一 Token 估算与真值分工**
   - 窗口总水位与减压触发判定永远以大模型 API 返回的真实 `LlmUsage` 总输入（`uncachedInputTokens + cacheReadTokens + cacheWriteTokens`）为唯一权威真值。
   - 局部切分与预算控制统一使用中英区分的零依赖估算函数 `estimateTokens(text)`：CJK 字符按 `1.2` Token/字保守估算、ASCII 按 `0.25` Token/字符、其余非 ASCII 按 `1.0` Token/字符，杜绝 `chars / 4` 在中文场景下 3~4 倍低估。

2. **四抽屉静态前缀冻结与外部换血（`freezePrefix` / `assemblePrompt`）**
   - 内核保持完全领域无关，不内置记忆概念、会话生命周期或时钟假设，只提供静态块与工具列表的深冻结与组装原语；何时冻结、注入哪些外部快照以及何时替换重冻（例如在 Compaction 后或外层 No-Session 外壳切新段时顺手换入最新外部记忆），完全由外层宿主决定：
     - **抽屉 1（核心系统指令）**：由外层作为带 `cacheControl: "ephemeral"` 的 `SystemBlock` 传入；
     - **抽屉 2（稳定工具 Schema）**：由 `freezePrefix` 将 `ToolRegistry.getSchemas()` 按名称字典序排序并深冻结；常规对话轮次内保持稳定以最大化 KV-Cache 命中，仅在宿主显式执行插件热切换或边界换血时连同注册表版本原子重冻；
     - **抽屉 3（外层冻结快照块）**：由外层按需传入的环境信息或外部记忆快照等 `SystemBlock`（可附 `cacheControl: "ephemeral"`，严禁含秒级动态时间），随外层重新调用 `freezePrefix` 原子换血；
     - **抽屉 4（尾部只追加对话流）**：由事件流投影的历史消息与最新输入；跨天日期或临时动态提醒经 `user_message.turnMetaLines` 持久化并由投影层以 `<turn_meta>...</turn_meta>` 挂在对应用户消息前（独立调用亦支持经 `assemblePrompt` 注入），严禁回写抽屉 1~3。
   - 冻结时计算 `systemBlocks` 与 `stableTools` 的 SHA-256 截断哈希 `prefixHash`（12 位十六进制），供外层与观测层检测活跃段内的前缀漂移。

3. **写入时超长工具输出落盘截断（`post_tool_use` Hook）**
   - 默认阈值 **`maxInlineTokens: 4_000`**；超限时先将完整原始输出无损落盘至注入的 `offloadDir`（文件名含工具名、调用 ID 与内容短哈希），再按 **头部 `2_500` tokens + 尾部 `1_000` tokens** 截断（剩余预算留给省略提示与落盘路径，供模型按需调用 `read_file(startLine, endLine)` 精读中间段）。
   - 切点优先对齐换行符 `\n` 并保护 UTF-16 代理对边界，绝不切碎汉字或 emoji；显式跳过 `read_file` 工具自身，防止读取落盘文件时触发二次截断。

4. **单压力水位两段递进减压（支持 `auto` 与 `manual` 双模式）**
   - **预算校验（Fail-Fast）**：触发水位取上下文窗口 70% 与扣除输出预留及默认 16,000 Token 安全缓冲后剩余容量的较小值；免压缩释放目标线取窗口 55%（与触发线形成 15% 迟滞区间，防止边缘震荡）。当窗口不足以容纳输出预留与安全缓冲，或护尾预算大于等于触发线时，直接抛出配置错误，绝不静默钳位为非法小值。
   - **自动模式（`mode: "auto"`，默认）**：未达压力水位前（0% ~ 触发线）历史一字不动，全程死守热 Prompt Cache；触达水位后依次尝试阶段 A 与阶段 B。
   - **手动模式（`mode: "manual"`）**：跳过水位门槛与阶段 A，直接复用阶段 B 的切分、热缓存摘要与 Fail-Closed 校验；历史不足以压缩时返回 `skipped`。
   - **两段递进策略**：
     - **阶段 A（零模型成本 Tool Clearing）**：
       - 保留最近 3 个完整用户回合、短于 300 估算 Token 的工具输出以及外层显式注入的受保护工具列表（默认为空，由外层或记忆插件按需配置 `protectedTools`）；
       - 扫描可折叠旧工具输出并计算预计释放后的水位：若存在可清理项且清理后水位降至释放目标线（55%）以下，则在复检取消信号后向当前活跃段追加 `tool_cleared_checkpoint`（原地将旧工具输出折叠为 1 行占位文本并卸载旧图片）并直接跳过阶段 B，下一轮起投影消息前缀恢复稳定以重获缓存命中（不切段、不改动抽屉 1~3 静态前缀）；
       - 若清理后仍高于释放目标线（空间不足），则直接进入阶段 B，避免在 70% 边缘反复触发无效清理。
     - **阶段 B（热缓存复用 Compaction 与原子切段）**：
       - **按活跃段切分**：“护头（抽屉 1~3）—压中段—护尾（最近约 16% 且至少 3 个完整用户回合，严格对齐用户消息与工具配对边界）”，中段与护尾体积按已扣除阶段 A 清理占位后的真实活跃消息估算；若实际待压中段已小于最小七段摘要框架体积，直接跳过而不空跑摘要请求；
       - **热缓存复用条件与多轮增量合并**：压缩请求复用当前会话冻结的系统提示、工具列表与待压活跃纯文本投影（摘要投影不回读历史外置图片，前序消息不含图片且服务端缓存仍热时可直接命中热 KV-Cache；连续多次压缩时，段首 `segment_started` 携带的前序交接摘要自然并入前缀并与增量对话合并去重，绝不重新展开已封存旧段的早期原文），将压缩指令作为最后一条用户消息追加在末尾；
       - **7 段中文固定交接摘要**：不硬限制字数，强制短条目、空节填 `"(none)"` 不漏节、以 `<compacted-summary>...</compacted-summary>` 包裹并配静默引导语（不提及刚压缩），固定包含：`当前目标与意图`、`已确认决策、约束与背景`、`关键事实与指针`、`已完成进展与修复`、`待办事项`、`当前正在进行`、`下一步`（遇旧交接摘要合并去陈旧事实，防止摘要滚雪球）；
       - **Fail-Closed 校验与原子切段提交**：若压缩请求触发长度截断、意外发起工具调用、缺少必需七段结构、标签未闭合或摘要体积未严格小于原活跃中段，拒绝切段并保持当前活跃段不变。提交前复检 `signal.aborted`，通过 `SegmentedSessionStore.rotateSegment` 执行分段封存与指针切换（提交顺序与故障核验见 [Event Sourcing](./event-sourcing.md)）；写盘异常包装为 `CompactionWriteError` 供宿主区分摘要失败与落盘不确定故障。

## 与其他架构的关系

- **[Session Host](./session-host.md)**：宿主负责管理两档前缀换血时机，并在每轮 `getContext` 与手动 `/compact` 入口串行驱动 `relieveContextPressure`。
- **[Agent Loop](./agent-loop.md)**：通过 `getContext` 消费冻结的 `system` 块与稳定 `tools`，`getContext` 返回后复检取消信号再发起模型流式调用。
- **[Event Sourcing](./event-sourcing.md)**：阶段 A 向当前段追加 `tool_cleared_checkpoint`，阶段 B 经 `SegmentedSessionStore.rotateSegment` 封存旧段并切换新段，历史段文件永久只读零毁损；`tool_cleared_checkpoint` 统一采用 `minTokensToClear` Token 口径。
- **[Model Provider](./model-provider.md)**：依赖各协议归一化后的互不重叠 `LlmUsage` 判断真实窗口水位，并依赖 `anthropic-messages` 正确映射抽屉 1 与抽屉 3 的 `cacheControl: "ephemeral"` 断点。
- **[Tool Permission Hook Plugin](./tool-permission-hook-plugin.md)**：以标准 `AgentPlugin` 挂载 `post_tool_use` 落盘截断，依赖 `ToolRegistry.getSchemas()` 字典序输出与 `read_file` 回读落盘文件。
- **长期记忆与可观测性（TODO）**：Compaction 仅负责单次长会话防爆窗，长期跨会话知识交由记忆系统沉淀；`prefixHash` 与 `usage_recorded` 共同支撑缓存命中率漂移告警。

## 曾经否决的方案

- **在 55% 与 70% 分设双水位提前做 Tool Clearing**：双水位会导致同一会话多触发一次前缀失效，且逼近低水位时容易反复清掉零碎小输出、轮轮打穿 Prompt Cache；系统坚持单压力水位先免费清理、压不下再摘要。
- **全线沿用 `chars / 4` 估算或纯 `chars` 阈值**：中英混排下 `chars / 4` 会低估中文 Token 3~4 倍导致爆窗，纯 `chars` 阈值无法统一表达预算；统一采用中英区分 `estimateTokens` 与 API 真实 `LlmUsage` 双轨分工。
- **压缩时更换独立“摘要专家” System Prompt 并去掉 `tools`**：更换前缀会令十万级历史 KV-Cache 彻底失效，迫使压缩请求按全价重算 Prefill；改为复放当前前缀并将压缩指令挂在尾消息白嫖热缓存。
- **在 System Prompt 顶部写入精确到秒的时间或按用户输入动态筛选工具（RAG Tools）**：每轮前缀字节变化会使整条会话 Prompt Cache 命中率归零；时间在抽屉 3 只精确到天，动态信息下沉抽屉 4 尾部或走 `get_current_time`。
- **对 `read_file` 输出同样套用 `post_tool_use` 落盘截断**：模型读取落盘文件时会被再次截断落盘形成循环；`read_file` 已自带行范围与 `maxReadLines` 限制，落盘 Hook 显式跳过它。
