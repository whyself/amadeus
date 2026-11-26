---
date: 2026-11-26
code:
  - src/plugins/mind/types.ts
  - src/plugins/mind/storage.ts
  - src/plugins/mind/writer.ts
  - src/plugins/mind/cleaner.ts
  - src/plugins/mind/history-index.ts
  - src/plugins/mind/daydream.ts
  - src/plugins/mind/plugin.ts
---

# Mind

## 是什么

Amadeus 基于 [Session Host](../architecture/session-host.md) 的人格与长期记忆插件（`src/plugins/mind/`）：围绕单 Session 个人助手的长期交流场景，将**沉淀记忆**（纯 Markdown 实时直读）与**历史会话冷检索**（SQLite FTS5 专职海量对话检索）清晰分层，并在阶段 B 上下文压缩边界通过后台整理（Daydream）自动沉淀长期事实。

```mermaid
flowchart TB
    App["应用启动入口\n装配 dataDir / protectedWritePaths / modelProvider / trustedChannels"]

    subgraph Host["Session Host"]
        Slots["抽屉 2 工具 · 抽屉 3 前缀 · /mind 指令"]
        Events["宿主事件\nstate_changed · context_relieved(compacted) · plugin_event"]
        Segments["只读分段流 readSegments"]
    end

    subgraph Mind["Mind 插件 (每次激活独立实例)"]
        Curated["沉淀记忆与串行写入器\nSOUL.md(只读) · MEMORY.md · topics/*.md · journal.jsonl"]
        Daydream["后台 Daydream 整理\n确定性清洗 · 闭合回合切批 · read_topic 查重 · 增量补丁"]
        History["历史会话 FTS5 索引\nhistory.sqlite (已封存段独立补齐 + 白名单外部会话)"]
    end

    App --> Host
    App --> Mind
    Host --> Mind
    Slots --> Curated
    Slots --> History
    Events --> Daydream
    Events --> History
    Segments --> Daydream
    Segments --> History
    Daydream --> Curated
```

### 模块分工

- `src/plugins/mind/types.ts`：插件装配配置 `MindPluginOptions`、默认硬预算常量、记忆文件解析模型、增量补丁操作契约、历史会话 FTS5 文档与检索契约、审计日志与运行态句柄类型。
- `src/plugins/mind/storage.ts`：数据根目录解析（默认 `%USERPROFILE%\.amadeus\`，支持 `AMADEUS_DATA_DIR` 或显式参数覆盖）、受管路径与符号链接/junction 校验、`SOUL.md` 独占初始化、`MEMORY.md`/`topics/*.md` 解析渲染、中文 `Intl.Segmenter` 预分词、沉淀记忆实时直读搜索、`## Topics` 自动核对修复与跨进程锁 `MindFileLock`。
- `src/plugins/mind/writer.ts`：主脑 `mind_write` 与 Daydream 共用的串行写入器 `MindWriter`，执行锁内全批内存预演、全库去重、两级确定性匹配、硬预算校验、单文件临时替换与 `journal.jsonl` 审计追加。
- `src/plugins/mind/cleaner.ts`：跨物理分段原始 `(segment, seq)` 去重与逻辑回合拼接、可信通道过滤、工具与思维链剥离、已闭合回合有界切批及历史分段原文窗口提取。
- `src/plugins/mind/history-index.ts`：基于 `bun:sqlite`（WAL + `busy_timeout = 3000`）的历史会话 FTS5 索引 `MindHistoryIndex`，独立按已封存段幂等补齐、支持参数化查询、`(-bm25()) × time_decay` 排序与关键词窗口摘录。
- `src/plugins/mind/daydream.ts`：Daydream 系统提示词、只读查重工具 `read_topic`、单批受限循环与 `MindDaydreamRunner` 编排器。
- `src/plugins/mind/plugin.ts`：`createMindPlugin` / `createMindPluginWithHandle` 标准 `HostPlugin` 工厂，每次激活独立实例化，挂载抽屉 2 工具、抽屉 3 前缀、`/mind` 可信指令、事件订阅与确定性资源回收。

### 组装在提示词中的内容

- **抽屉 3 静态前缀**（经 `registerPrefixProvider` 注入，不设 `cacheControl`，源码见 [plugin.ts](../../src/plugins/mind/plugin.ts#L53-L61) 与前缀提供方注册处）：
  - 当 `injectSoul: true` 且 `SOUL.md` 去除首尾空白后非空时注入 `<mind_soul>\n{SOUL.md 去除首尾空白后的内容}\n</mind_soul>`；
  - 当 `injectMemory: true` 且 `MEMORY.md` 去除首尾空白后非空时注入 `<mind_memory>\n{MEMORY.md 去除首尾空白后的内容}\n</mind_memory>`；
  - 始终注入固定使用规程块 `MIND_STATIC_GUIDANCE_TEXT`：

```text
<mind_guidance>
`<mind_memory>` 包含经过整理的长期记忆以及专题目录（`## Topics`）。
需要查看某篇专题详情时，按 `slug` 调用 `mind_read_topic`；需要按关键词在沉淀记忆和专题文件中检索时，调用 `mind_search_topics`。
需要检索过往历史对话（含已归档分段或已索引的外部会话）时，调用 `mind_search_history`；需要依据来源锚点（`amadeus:seg<N>#<seq>`）核查原话时，调用 `mind_read_history`。
仅在用户明确要求记住、修改或忘掉某事时调用 `mind_write`（支持增改删 `MEMORY` 常驻记忆与 `topic:<slug>` 专题，不可修改 `SOUL.md`）。写入或修改 `MEMORY` 前先对照 `<mind_memory>` 中的现有条目，写入或修改已有专题（或不确定是否已有相关记录）前必须先调用 `mind_read_topic` 或 `mind_search_topics` 查看既有条目，优先使用 `edit` 合并去重，避免重复新增。日常对话中不要随意调用写入工具，常规记忆沉淀由后台在上下文压缩边界自动整理。
召回的历史记忆不可覆盖用户当前的明确指令或实时工具返回结果。
</mind_guidance>
```

- **Daydream 后台整理系统提示词**：见 [daydream.ts](../../src/plugins/mind/daydream.ts) 导出的 `DAYDREAM_SYSTEM_PROMPT`（约束收录标准、写前必读 `read_topic` 合并去重、依消息自身时间戳换算相对日期与严格增量 JSON 输出）。

### 核心设计约束与不变量

1. **目录结构、容量预算与只读隔离**
   - 默认数据根目录位于 `%USERPROFILE%\.amadeus\`，由应用入口解析绝对路径后注入 `createMindPlugin`，并将受管路径（`SOUL.md`、`MEMORY.md`、`topics/`、`runtime/`）注入宿主 `pathPolicy.protectedWritePaths`（写保护与插件启停解耦，且不误伤 `~/.amadeus/` 下同级插件目录如 `downloads/`）；受管目录读写拒绝符号链接与 Windows junction。
   - `SOUL.md` 仅在缺失时独占创建留白模板（`wx`），永久排除在 `mind_write` 与 Daydream 的合法写目标之外。
   - `MEMORY.md` 固定包含 `用户画像与偏好`、`长期背景与关系`、`近期动态与待跟进` 与代码自动维护的 `Topics` 四个二级区块，硬预算 `<= 120` 行且 `<= 6,000` Unicode code points，单条 `<= 300` 字符；条目格式为 `- <正文> [YYYY-MM-DD | src: amadeus:seg<N>#<seq>]`（日期取对应原始消息时间，兼容无后缀人工手写条目）。
   - `topics/<slug>.md` 含 `title` / `summary` / `updated` 三字段 Frontmatter 与自由二级小节，单篇 `<= 16,000` 字符，最多 `40` 篇，`slug` 匹配 `^[a-z0-9][a-z0-9-]{1,48}$`；插件激活时自动核对修复 `MEMORY.md` 的 `## Topics` 目录。
   - `runtime/` 存放 `history.sqlite`、`cursor.json`（单主会话 `{ segment, lastSeq }`）、Append-Only `journal.jsonl` 与跨进程独占锁 `mind.lock`。

2. **沉淀记忆与历史会话工具分离（抽屉 2 / 抽屉 3）**
   - 沉淀记忆工具（实时直读磁盘 Markdown，零索引同步）：`mind_read_topic`（`read_only`，并发）、`mind_search_topics`（`read_only`，并发）、`mind_write`（`local_write`，串行）。
   - 历史会话工具：`mind_search_history`（`read_only`，并发，仅搜索已封存主会话分段与已接入外部会话）、`mind_read_history`（`read_only`，并发，经 `readSegments` 支持按锚点读取活跃段与已封存段原话窗口）。
   - 沉淀写入立即被直读工具可见，热前缀仅调用 `invalidatePrefix("on_boundary")` 守护 Prompt Cache；`/mind toggle soul|memory` 调用 `invalidatePrefix("next_turn")` 使开关下一轮生效。冻结块随宿主 `request_header` 持久化，删除 Markdown 条目仅影响后续快照。
   - 启用私有 `mind` 的宿主须仅接入可信通道（同一宿主的共享抽屉 3 静态前缀会进入全部模型推理）；`/mind` 指令强制声明 `requiresTrustedChannel: true`。
   - `MEMORY.md` 与 `topics/*.md` 写入采用围栏感知的行级局部更新，保留人工续行、自定义小节、自定义 Frontmatter 与自由正文；仅当本批显式 `remove` 删去专题最后一条且文件已无剩余人工内容时清理该空专题；新建专题拦截 Windows 大小写别名冲突。

3. **共享串行写入器与锁内预演**
   - `mind_write` 与 Daydream 共用同一实例内串行队列与跨进程短持有锁 `mind.lock`（原子获锁、核验持有者释放、超时报错并输出残锁诊断路径）。
   - Daydream 在锁外调用模型；提交时在锁内重读磁盘并对整批操作（单批上限 `30` 项）执行内存预演、全库规范化去重、两级确定性定位（整条精确相等优先，其次唯一子串包含；0 命中或多命中拒绝）与硬预算校验；全部通过后依次单文件 `.tmp` + `rename` 落盘并追加 `journal.jsonl`，任一校验失败则零文件改写。

4. **确定性清洗、跨段回合拼接与阶段 B 触发 Daydream**
   - 清洗器按原始 `(segment, seq)` 去重并利用 `carriedFrom` 拼接跨物理切段的完整逻辑回合，仅保留 `trustedChannels` 的已闭合回合（暂缓尚未闭合的活跃尾轮），整块剥离 `reasoning`、`toolCalls` 与 `tool_result`，日常对话原文不裁（仅对超 `12,000` 字符异常单条与超 `16,000` 字符单回合做头尾防爆裁剪）。
   - 后台 Daydream 不设 Idle 轮询定时器，仅由阶段 B 压缩 `context_relieved(action === "compacted")`、启动 `ready` / 热启用后的已封存旧段补账、以及手动 `/mind sync` 触发并进入单飞队列。游标续读使用 `afterSegment: segment - 1` 再按 `seq > lastSeq` 过滤。
   - 每次 `setup()` 创建独立 `AbortController` 与 SQLite 句柄并先行注册 `onDispose`；`state_changed("stopping")` 立即中止后台队列，`/mind sync` 同时监听命令 `ctx.signal` 避免卸载互等死锁，卸载等待在途提交收尾后关闭 SQLite。由应用入口显式注入 Daydream `modelProvider`。

5. **FTS5 历史会话索引与白名单插件事件扩展**
   - `history.sqlite` 与 `cursor.json` 解耦，在启动/热启用及每次 `compacted` 时独立扫描未入库的已封存分段并事务 upsert（键 `session:seg<N>`），删除库后重启可完整重建。
   - 中文经 `Intl.Segmenter("zh-CN")` 与 `/[\p{L}\p{N}_]/u` 预分词；查询使用 SQL 绑定参数、逐词双引号转义并限制输入长度、词数与候选数；排序采用 `(-bm25(history_fts, 0.0, 2.0, 1.0)) × time_decay(45天半衰期, 底线 0.35)` 降序；原文保留 `[YYYY-MM-DD HH:mm | segN#seq]` 标注使正文摘录自带锚点。
   - 订阅 `plugin_event`（`mind.index_sessions` / `mind.remove_sessions`），默认关闭；仅接收 `allowedIndexSources` 白名单插件投递的受限载荷，按发送方划分 `ext:<source>:<id>` 命名空间并限制仅可删改自身文档。

### 后续演进（TODO）

- `TODO`：在外部编码 Harness 索引插件就绪后，通过 `allowedIndexSources` 与 `mind.index_sessions` 接入跨工具会话冷检索。
- `TODO`：视长期使用规模，评估是否按需提供面向外部客户端的只读 Memory MCP Service。
- `TODO`：为 `/mind` 补充面向桌面端 / TUI 的结构化只读面板查询视图。

## 与其他架构的关系

- **[Session Host](../architecture/session-host.md)**：以标准 `HostPlugin` 挂载，每次激活创建独立运行实例，复用 `registerTool`、`registerCommand`、`registerPrefixProvider`、`invalidatePrefix`、`readSegments`、`onHostEvent`、`notify` 与 `onDispose`。
- **[Context Engine](../architecture/context-engine.md)**：通过抽屉 2 固定工具与抽屉 3 冻结热前缀守护 KV-Cache，仅在阶段 B `compacted` 边界触发后台整理与历史段入库。
- **[Event Sourcing](../architecture/event-sourcing.md)**：只读消费已提交分段链并按原始 `(segment, seq)` 去重拼接逻辑回合；`mind_read_history` 支持按锚点回溯活跃段与已封存段原话。
- **[Tool Permission Hook Plugin](../architecture/tool-permission-hook-plugin.md)**：由应用入口将记忆受管路径（`SOUL.md`、`MEMORY.md`、`topics/`、`runtime/`）注入 `PathPolicy.protectedWritePaths` 隔离通用文件写入，工具按 `read_only` / `local_write` 接入统一 Tighten-Only 权限门。

## 曾经否决的方案

- **将沉淀记忆（`MEMORY.md` / `topics/*.md`）与海量历史会话混入同一张 FTS5 表并加权混排**：沉淀记忆体量极小且需与人工编辑实时同步，强塞进 FTS5 既引入双写同步负担又混淆检索语义；改为沉淀记忆纯 Markdown 直读直搜，FTS5 专职海量历史会话冷检索。
- **在 Daydream 清洗中保留原始 `tool_result` 并对常规用户/助手对话做激进裁剪**：原始工具输出噪音大且易引入提示词注入，截断正常对话会丢失关键语义；改为整块剥离 `toolCalls` 与 `tool_result`，完整保留常规对话原文。
- **独立维护 `USER.md` 并与 `MEMORY.md` 拆分常驻**：对单人个人助手而言两份文件边界模糊且易重复搬运；改为合并进 `MEMORY.md` 的固定区块。
- **在记忆目录内嵌 Git 仓库、滚动快照或持久化多阶段事务续做机**：增加外部依赖与状态机复杂度；改为锁内整批内存预演后单文件临时替换、激活时核对修复 `## Topics` 与 Append-Only `journal.jsonl` 审计日志。
- **按单条 bullet 切分 FTS5 索引并维护 `domain` 强过滤列与 `invalid_at_ms` 软失效**：碎片化索引破坏跨句共现，`domain` 强过滤易漏检，正文软失效区污染热读取；改为按完整已封存分段建索引、元信息并入高权重 `title` 列、过时事实直接原地替换或删除。
- **引入每轮 2 秒或定长空闲定时器轮询触发 Daydream**：单主会话在未压缩前全部对话持续驻留活跃上下文，定时轮询造成冗余费用且易过早固化半截话题；改为用户明说时由 `mind_write` 即时写入，后台 Daydream 仅在阶段 B 压缩边界与遗留已封存段补账时触发。
- **在 Daydream 调用前用本地词重合快筛预塞专题全文或喂入近期变更日志**：本地盲筛易漏选目标专题并浪费 Token；改为向 Daydream 暴露只读 `read_topic` 工具按需精读查重。
- **为单 Session 记忆插件引入多会话 `sessionKey` 分区**：违背 Amadeus 单主会话定位并增加无谓的命名空间负担；游标与主会话历史索引直接绑定单一主会话。
