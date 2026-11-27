---
date: 2026-11-27
code:
  - src/plugins/mind/types.ts
  - src/plugins/mind/storage.ts
  - src/plugins/mind/documents.ts
  - src/plugins/mind/writer.ts
  - src/plugins/mind/cleaner.ts
  - src/plugins/mind/history-index.ts
  - src/plugins/mind/daydream.ts
  - src/plugins/mind/plugin.ts
  - src/plugins/mind/external/types.ts
  - src/plugins/mind/external/sanitize.ts
  - src/plugins/mind/external/claude-code.ts
  - src/plugins/mind/external/codex.ts
  - src/plugins/mind/external/agy.ts
  - src/plugins/mind/external/sync.ts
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
        ExtIngest["内置外部源实时采集 (可开关)\nClaude Code · Codex · AGY 只读清洗脱敏与目录监听"]
        History["历史会话 FTS5 索引\nhistory.sqlite (已封存段 + 内置外部源 + 插件事件外部源)"]
    end

    App --> Host
    App --> Mind
    Host --> Mind
    Slots --> Curated
    Slots --> History
    Events --> Daydream
    Events --> History
    Events --> ExtIngest
    Segments --> Daydream
    Segments --> History
    Daydream --> Curated
    ExtIngest --> History
```

### 模块分工

- `src/plugins/mind/types.ts`：插件装配配置 `MindPluginOptions`（含外部会话源配置与开关）、默认硬预算常量、记忆文件解析模型、增量补丁操作契约、历史会话 FTS5 文档与检索契约、外部会话同步统计、审计日志与运行态句柄类型。
- `src/plugins/mind/storage.ts`：数据根目录解析（默认 `%USERPROFILE%\.amadeus\`，支持 `AMADEUS_DATA_DIR` 或显式参数覆盖）、受管路径与符号链接/junction 校验、`SOUL.md` 独占初始化、`MEMORY.md`/`topics/*.md` 解析渲染、中文 `Intl.Segmenter` 预分词、沉淀记忆实时直读搜索、`## Topics` 自动核对修复与跨进程锁 `MindFileLock`。
- `src/plugins/mind/documents.ts`：面向人类控制面的受控文档读写模块，严格校验 `SOUL.md`、`MEMORY.md` 与单层 `topics/<slug>.md` 白名单路径与符号链接安全，提供文档摘要列举、全文读取、基于内容指纹的乐观并发校验、硬预算与控制字符检验、跨进程文件锁保护下的原子落盘以及 `MEMORY.md` 的 `## Topics` 索引自动同步。
- `src/plugins/mind/writer.ts`：主脑 `mind_write` 与 Daydream 共用的串行写入器 `MindWriter`，执行锁内全批内存预演、全库去重、两级确定性匹配、硬预算校验、单文件临时替换与 `journal.jsonl` 审计追加。
- `src/plugins/mind/cleaner.ts`：跨物理分段原始 `(segment, seq)` 去重与逻辑回合拼接、可信通道过滤、工具与思维链剥离、已闭合回合有界切批及历史分段原文窗口提取。
- `src/plugins/mind/history-index.ts`：基于 `bun:sqlite`（WAL + `busy_timeout = 3000`）的历史会话 FTS5 索引 `MindHistoryIndex`，独立按已封存段幂等补齐、维护内置外部源单库增量水位表、支持按来源/`agent`/`project` 参数化查询、`(-bm25()) × time_decay` 排序、关键词窗口摘录与按 `docId` 展开外部会话原文。
- `src/plugins/mind/daydream.ts`：Daydream 系统提示词、只读查重工具 `read_topic`、单批受限循环与支持逐批进度回调的 `MindDaydreamRunner` 编排器。
- `src/plugins/mind/plugin.ts`：`createMindPlugin` / `createMindPluginWithHandle` 标准 `HostPlugin` 工厂，每次激活独立实例化，挂载抽屉 2 工具、抽屉 3 前缀、`/mind` 可信指令、事件订阅、`mind.daydream_completed` / `mind.sync_progress` 插件事件声明与发射、内置外部源实时监听同步与确定性资源回收。
- `src/plugins/mind/external/`：内置外部源会话采集、清洗与实时监听同步模块：
  - `types.ts`：外部源配置 `ExternalSessionsConfig`、逻辑会话模型 `NormalizedExternalSession` 与同步结果统计类型。
  - `sanitize.ts`：确定性清洗管道（安全只读流式解析、先脱敏后裁剪、框架脚手架剥离与单会话正文格式化）。
  - `claude-code.ts`：Claude Code（`.claude/projects`）JSONL 流式只读适配器。
  - `codex.ts`：Codex（`.codex/sessions` 与 `archived_sessions`）JSONL 流式只读适配器。
  - `agy.ts`：AGY（Desktop / CLI / IDE 变体 / T3 ACP 四处 `brain` 目录）`transcript.jsonl` 流式只读适配器与可选只读 `conversation_summaries.db` 元数据补充。
  - `sync.ts`：外部源多根发现、逻辑会话去重择优、`fs.watch` 防抖实时监听、独立单飞增量协调器与安全删除回收。

### 组装在提示词中的内容

- **抽屉 3 静态前缀**（经 `registerPrefixProvider` 注入，不设 `cacheControl`，源码见 [plugin.ts](../../src/plugins/mind/plugin.ts#L53-L61) 与前缀提供方注册处）：
  - 当 `injectSoul: true` 且 `SOUL.md` 去除首尾空白后非空时注入 `<mind_soul>\n{SOUL.md 去除首尾空白后的内容}\n</mind_soul>`；
  - 当 `injectMemory: true` 且 `MEMORY.md` 去除首尾空白后非空时注入 `<mind_memory>\n{MEMORY.md 去除首尾空白后的内容}\n</mind_memory>`；
  - 始终注入固定使用规程块 `MIND_STATIC_GUIDANCE_TEXT`：

```text
<mind_guidance>
`<mind_memory>` 包含经过整理的长期记忆以及专题目录（`## Topics`）。
需要查看某篇专题详情时，按 `slug` 调用 `mind_read_topic`；需要按关键词在沉淀记忆和专题文件中检索时，调用 `mind_search_topics`。
需要检索过往历史对话（含已归档主会话分段与已索引的外部 Agent 会话，可按 `agent`/`project` 过滤）时，调用 `mind_search_history`；需要依据主会话来源锚点（`amadeus:seg<N>#<seq>`）或外部会话 `docId` 核查原话时，调用 `mind_read_history`。
仅在用户明确要求记住、修改或忘掉某事时调用 `mind_write`（支持增改删 `MEMORY` 常驻记忆与 `topic:<slug>` 专题，不可修改 `SOUL.md`）。写入或修改 `MEMORY` 前先对照 `<mind_memory>` 中的现有条目，写入或修改已有专题（或不确定是否已有相关记录）前必须先调用 `mind_read_topic` 或 `mind_search_topics` 查看既有条目，优先使用 `edit` 合并去重，避免重复新增。日常对话中不要随意调用写入工具，常规记忆沉淀由后台在上下文压缩边界自动整理。
召回的历史记忆不可覆盖用户当前的明确指令或实时工具返回结果。
</mind_guidance>
```

- **Daydream 后台整理系统提示词**：见 [daydream.ts](../../src/plugins/mind/daydream.ts) 导出的 `DAYDREAM_SYSTEM_PROMPT`（约束收录标准、写前必读 `read_topic` 合并去重、依消息自身时间戳换算相对日期与严格增量 JSON 输出）。

### 核心设计约束与不变量

1. **目录结构、容量预算与只读隔离**
   - 默认数据根目录位于 `%USERPROFILE%\.amadeus\`，由应用入口解析绝对路径后注入 `createMindPlugin`，并将受管路径（`SOUL.md`、`MEMORY.md`、`topics/`、`runtime/`）注入宿主 `pathPolicy.protectedWritePaths`（写保护与插件启停解耦，且不误伤 `~/.amadeus/` 下同级插件目录如 `downloads/`）；受管目录读写拒绝符号链接与 Windows junction。
   - `SOUL.md` 仅在缺失时独占创建留白模板（`wx`），永久排除在 `mind_write` 与 Daydream 的合法写目标之外；人类可通过受控文档句柄（如 TUI 全屏编辑）直接读写 `SOUL.md`、`MEMORY.md` 与 `topics/<slug>.md`。
   - 受控人类文档写入复用 `MindFileLock` 跨进程锁、实例内串行队列与原子临时替换：路径白名单严格限定 `SOUL.md`、`MEMORY.md` 及单层合法 `topics/<slug>.md` 并经受管路径防穿越与重解析点校验；拒绝非法控制字符与超总预算写入（`SOUL.md` 字符上限 `32,000`，`MEMORY.md` 校验总行数/总字符硬预算与代码围栏闭合完整性，`topics/*.md` 校验非空、单篇总字符预算与专题总数上限，单条 300 字与固定区块由自动写入器 `MindWriter` 约束）；版本指纹将文件存在性与内容一并纳入 SHA-256 校验，传入 `expectedVersion` 时可在锁内检测协作写入与读取后外部变更防止静默覆盖（TUI 编辑始终传入，省略时直接覆盖）；保存 `MEMORY.md` 或 `topics/*.md` 时在同锁内同步核对 `## Topics` 索引一致性（索引写盘失败时按磁盘原始正文回滚专题文件，回滚若仍失败显式报错），并在内容发生实际变化时调用 `invalidatePrefix("next_turn")` 使新内容在下一轮生效。
   - `MEMORY.md` 固定包含 `用户画像与偏好`、`长期背景与关系`、`近期动态与待跟进` 与代码自动维护的 `Topics` 四个二级区块，硬预算 `<= 120` 行且 `<= 6,000` Unicode code points，单条 `<= 300` 字符；新写入与更新的条目格式为 `- <正文> [YYYY-MM-DD]`（Daydream 取本批最后一条有效消息日期，`mind_write` 取最新可信用户消息或当日日期，不写入 `src:` 来源锚点；若模型顺手携带任意 `source` 字段则完全静默忽略），解析器向后兼容磁盘存量带 `[YYYY-MM-DD | src: ...]` 的旧条目及无后缀人工手写条目。
   - `topics/<slug>.md` 含 `title` / `summary` / `updated` 三字段 Frontmatter 与自由二级小节，单篇 `<= 16,000` 字符，最多 `40` 篇，`slug` 匹配 `^[a-z0-9][a-z0-9-]{1,48}$`；插件激活时自动核对修复 `MEMORY.md` 的 `## Topics` 目录。
   - `runtime/` 存放 `history.sqlite`、`cursor.json`（单主会话 `{ segment, lastSeq }`）、Append-Only `journal.jsonl` 与跨进程独占锁 `mind.lock`。

2. **沉淀记忆与历史会话工具分离（抽屉 2 / 抽屉 3）**
   - 沉淀记忆工具（实时直读磁盘 Markdown，零索引同步）：`mind_read_topic`（`read_only`，并发）、`mind_search_topics`（`read_only`，并发）、`mind_write`（`local_write`，串行）。
   - 历史会话工具（保持 5 个固定抽屉 2 原语）：`mind_search_history`（`read_only`，并发，支持 `sourceTypes` 与可选 `agent`/`project` 过滤，统一搜索已封存主会话分段与已索引外部会话）、`mind_read_history`（`read_only`，并发，支持按 `anchor` / `segment + seq` 经 `readSegments` 读取主会话原话窗口，以及按 `docId` 经 `history.sqlite` 读取外部会话原文，并受单次输出字符硬预算与可选 `offsetChars` 约束）。
   - 沉淀写入立即被直读工具可见，热前缀仅调用 `invalidatePrefix("on_boundary")` 守护 Prompt Cache；`/mind toggle soul|memory` 调用 `invalidatePrefix("next_turn")` 使开关下一轮生效；`/mind toggle external` 实时开关内置外部源采集、目录监听与检索可见性（不影响抽屉 3 静态前缀）。冻结块随宿主 `request_header` 持久化，删除 Markdown 条目仅影响后续快照。
   - 启用私有 `mind` 的宿主须仅接入可信通道（同一宿主的共享抽屉 3 静态前缀会进入全部模型推理）；`/mind` 指令强制声明 `requiresTrustedChannel: true`。
   - `MEMORY.md` 与 `topics/*.md` 写入采用围栏感知的行级局部更新，保留人工续行、自定义小节、自定义 Frontmatter 与自由正文；仅当本批显式 `remove` 删去专题最后一条且文件已无剩余人工内容时清理该空专题；新建专题拦截 Windows 大小写别名冲突。

3. **共享串行写入器与锁内预演**
   - `mind_write` 与 Daydream 共用同一实例内串行队列与跨进程短持有锁 `mind.lock`（原子获锁、核验持有者释放、超时报错并输出残锁诊断路径）。
   - Daydream 在锁外调用模型；提交时在锁内重读磁盘并对整批操作（单批上限 `30` 项）执行内存预演、全库规范化去重、两级确定性定位（整条精确相等优先，其次唯一子串包含；0 命中或多命中拒绝）与硬预算校验；全部通过后依次单文件 `.tmp` + `rename` 落盘并追加 `journal.jsonl`，任一校验失败则零文件改写并立即释放文件锁。
   - **Daydream 确定性校验自动纠错重试**：单批输出若遇 JSON 解析/结构非法或锁内预演校验失败（如非法 `target`/`section`、`match` 0 命中或多命中、命中含手工续行保护的条目、超单条或总预算），Daydream 将具体错误原因回传同一对话循环，要求模型原地修正（可再次调用 `read_topic` 核对）并重新输出完整合法 JSON，单批最多自动纠错重试 `3` 次（硬上限 `3` 次，可配置更低值但不可突破；同时受单批步数预算、单步模型流式调用超时 `stepTimeoutMs` 与 `AbortSignal` 约束；连续失败则明确报错且零脏写、不推进游标）。非校验类异常（如异常 `stopReason`、残锁超时、路径越界与取消信号）直接失败不重试；批次成功落盘后优先收尾推进该批游标，再响应迟到的取消信号，防止记忆已提交但游标滞后。

4. **确定性清洗、跨段回合拼接与阶段 B 触发 Daydream**
   - 清洗器按原始 `(segment, seq)` 去重并利用 `carriedFrom` 拼接跨物理切段的完整逻辑回合，仅保留 `trustedChannels` 的已闭合回合（暂缓尚未闭合的活跃尾轮），整块剥离 `reasoning`、`toolCalls` 与 `tool_result`，日常对话原文不裁（仅对超 `12,000` 字符异常单条与超 `16,000` 字符单回合做头尾防爆裁剪）。
   - 后台 Daydream 不设 Idle 轮询定时器，仅由阶段 B 压缩 `context_relieved(action === "compacted")`、启动 `ready` / 热启用后的已封存旧段补账、以及手动 `/mind sync` / `syncNow()` 触发并进入单飞队列，不阻塞主会话对话。游标续读使用 `afterSegment: segment - 1` 再按 `seq > lastSeq` 过滤。
   - **静默进度事件 `mind.sync_progress`**：插件激活时经 `registerPluginEventSchema` 以 `subscribable: false` 声明 `mind.sync_progress`（完整载荷定义见 [types.ts](../../src/plugins/mind/types.ts) 的 `MindSyncProgressEvent`），用于向界面通道实时汇报手动整理与后台自动整理的批次进度、外部历史核对及完成/失败摘要（失败原因经确定性凭据脱敏后输出）；`manual` 模式启动即发射初始进度，`sealed_auto` 模式仅在存在待处理批次或发生异常时上报，避免空闲会话刷屏。每次激活分配独立实例标识拼入同步 ID，防止热启停复用旧进度行。
   - 每次 `setup()` 创建独立 `AbortController` 与 SQLite 句柄并先行注册 `onDispose`；`state_changed("stopping")` 立即中止后台队列，`/mind sync` 同时监听命令 `ctx.signal` 避免卸载互等死锁，卸载等待在途提交收尾后关闭 SQLite。由应用入口显式注入 Daydream `modelProvider`（默认经外层轻量委派代理跟随当前活跃主模型的无原生联网变体，并支持通过 `AMADEUS_MIND_MODEL_PROFILE` 显式指定固定后台档案覆写，详见 [Session Host](../architecture/session-host.md)）。

5. **FTS5 历史会话索引与白名单插件事件扩展**
   - `history.sqlite` 与 `cursor.json` 解耦，在启动/热启用及每次 `compacted` 时独立扫描未入库的已封存分段并事务 upsert（键 `session:seg<N>`），删除库后重启可完整重建。
   - `history_docs` 在打开存量库时通过串行迁移（检查 `PRAGMA table_info`）幂等扩展可空元数据列 `agent`、`project`；存量旧行保持 `NULL`，无元数据过滤时照常参与检索，显式按 `agent`/`project` 过滤时仅匹配具备对应元数据的记录。
   - 中文经 `Intl.Segmenter("zh-CN")` 与 `/[\p{L}\p{N}_]/u` 预分词；查询使用 SQL 绑定参数、逐词双引号转义并限制输入长度、词数与候选数；`source_type`、内置外部源可见性与 `agent`/`project` 过滤条件全部下推至 SQL `WHERE`（在 `LIMIT 64` 候选截断之前生效），过滤条件交集为空时直接返回空结果；最终排序在 BM25 候选集内按 `(-bm25(history_fts, 0.0, 2.0, 1.0)) × time_decay(45天半衰期, 底线 0.35)` 降序；主会话原文保留 `[YYYY-MM-DD HH:mm | segN#seq]` 标注使正文摘录自带锚点。
   - 订阅 `plugin_event`（`mind.index_sessions` / `mind.remove_sessions`），默认关闭；仅接收 `allowedIndexSources` 白名单插件投递的受限载荷（插件事件外部源，由投递方负责自身敏感信息脱敏），按发送方划分 `ext2:<source>:<id>` 命名空间并限制仅可删改自身文档；该通路独立于内置外部源开关。

6. **内置外部源会话采集与冷检索（可开关）**
   - **开关、可见性与数据流边界**：
     - 由 `MindToggles.indexExternalSessions` 控制内置外部源总开关（`MindPluginOptions` 默认 `false` 保持显式 opt-in，避免测试或未授权环境扫描宿主主目录；CLI/应用入口可配置默认开关并支持 `/mind toggle external` 运行时切换），按源支持独立开关与可信装配方显式覆写的根目录（`claudeCode`、`codex`、`agy`）。
     - 总开关与单源开关共同约束内置外部源（Claude Code / Codex / AGY）的采集、目录监听、`mind_search_history` 检索与 `mind_read_history` 按 `docId` 读取，且不可通过显式传入 `sourceTypes: ["external_harness"]` 绕过；关闭时停监听并保留既有记录供再次开启后即时恢复，且不影响插件事件外部源（`allowedIndexSources`）的接收与检索。
     - 外部会话原文仅进入 `history.sqlite` 冷检索层，不直接输入 Daydream 整理管道，也不注入抽屉 3 热前缀。
   - **三大内置外部源与清洗规格（全只读、零 LLM 调用）**：
     - **Claude Code (`claude-code`)**：默认扫描 `%USERPROFILE%\.claude\projects\**\*.jsonl`，硬跳过 `subagents/`；流式逐行解析 JSONL，过滤 `isMeta`、`isSidechain`、`api-request*`、`file-history*`、`progress`、`system` 等元记录，仅提取 `user`/`assistant` 纯文本并整块丢弃 `tool_use`/`tool_result`/`thinking`/`image`；剥离内嵌 `<system-reminder>`、`<local-command-caveat>`、`<command-name>`、`<command-message>`、`<command-args>`、`<local-command-stdout>`、`<task-notification>`、`<ide_opened_file>`、`<ide_selection>` 脚手架块；项目名优先取记录中的 `cwd` 末段目录名。
     - **Codex (`codex`)**：默认扫描 `%USERPROFILE%\.codex\sessions\**\*.jsonl` 与 `%USERPROFILE%\.codex\archived_sessions\*.jsonl`；读取首行 `session_meta` 提取会话 ID、`cwd` 与 `source`，整会话跳过含 `subagent` 的子代理记录；仅提取 `response_item` 中 `user`/`assistant` 纯文本，整块丢弃 `developer`、`reasoning`、`function_call*`、`custom_tool_call*`、`web_search_call`、`token_count`；助手 `phase` 默认仅保留 `final_answer` 与无 `phase` 的旧消息，剥离调工具前的 `commentary` 过程播报，整轮无 `final_answer` 时兜底保留该轮最后一条 `commentary`；剥离首轮与系统注入块（`# AGENTS.md`、`<INSTRUCTIONS>`、`<codex_internal_context>`、`<environment_context>`、`<permission_profile>`、`<workspace_roots>`、`<subagents>`、`<turn_aborted>`）。
     - **AGY / Antigravity (`agy`)**：统一覆盖本机全部 AGY 形态，默认扫描 Desktop（`%USERPROFILE%\.gemini\antigravity\brain`）、CLI（`%USERPROFILE%\.gemini\antigravity-cli\brain`）、IDE 变体（`%USERPROFILE%\.gemini\antigravity-ide\brain`）及 T3 Code 经 `--app-data-dir` 隔离启动的 ACP 目录（`%USERPROFILE%\.t3\userdata\providers\antigravity\*\antigravity-acp\brain`）下的 `<id>\.system_generated\logs\transcript.jsonl`，显式跳过 `transcript_full.jsonl`；仅保留 `USER_INPUT`（`source === "USER_EXPLICIT"`）与 `PLANNER_RESPONSE` 的非空 `content`，整块丢弃 `thinking`、`tool_calls`、`media` 及非对话系统步骤；用户消息优先解包 `<user_request>` / `<USER_REQUEST>` 并剥离 `<t3_code_instructions>`、`<runtime_info>`、`<ADDITIONAL_METADATA>`、`<USER_SETTINGS_CHANGE>`、`<CONTEXT_SUMMARY>` 及 T3 provider handoff 历史摘要头；可选以零源目录写入方式只读查询同级 `conversation_summaries.db`（单独校验路径与普通文件、限制库体积；无活跃 `-wal` 时纯内存只读反序列化，存在 `-wal` 时将 `.db` 与 `-wal` 拷贝至 `os.tmpdir()` 瞬时快照目录只读查询并即用即删，确保源目录零 `-shm`/`-wal` 写入且可见未 checkpoint 提交；均开启 `PRAGMA query_only = ON`、`PRAGMA trusted_schema = OFF` 并核对表列）补充会话标题、`workspace_uris` 项目名并跳过 `nesting_depth > 0` 或 `parent_conversation_id` 非空的嵌套子代理会话，遇损坏、未知 schema 或读取失败时静默降级并保留既有索引与上次成功元数据。
   - **三阶段确定性清洗与与主会话一致的索引粒度**：
     1. **安全流式读盘**：每个适配器仅接受规定位置与命名形状的普通会话文件，完整校验扫描根祖先目录与子路径无符号链接与 Windows junction；打开文件句柄后校验句柄 `stat` 为普通文件且 `(dev, ino)` 与预检 `lstat` 一致（防止检查后被替换为 junction），再由同一句柄流式逐行读取；末尾不完整半行安全忽略；单文件体积、单行长度与解析期保留正文总量均设安全硬上限。
     2. **先脱敏、再剥离与裁剪**：在裁剪前先对有界完整文本（覆盖正文、标题、项目名及引用字段）执行确定性凭据脱敏，防止头尾裁剪切断 PEM 边界或令牌前缀导致残留密钥外泄；水位元数据签名仅存脱敏后字段的 SHA-256 摘要，绝不落盘明文凭据；替换范围覆盖完整及未闭合 PEM 私钥块、常见 API Key/Token（`sk-*`、`sk-ant-*`、`ghp_*`、`github_pat_*`、`AKIA*`、`AIza*`）、`Authorization`/`Cookie` 认证头、环境变量密钥赋值与 URL 连接串/查询参数凭据为 `[REDACTED:<kind>]`。随后剥离各框架脚手架块、过滤无有效用户发言的空会话，并将超长单条（> 4,000 字符）按前 65% + 后 35% 头尾裁剪。
     3. **一会话一篇入库与统一输出格式**：与 Amadeus 主会话“一封存分段一篇”保持一致，**一个外部会话作为单一 FTS5 文档入库**（正文上限沿用 `200,000` 字符，极少数超限会话按头尾裁剪兜底）；标题格式化为 `[<agent> | <projectName>] <sessionTitle>`（无项目名时 `[<agent>] <sessionTitle>`）以在 FTS5 `title` 列获得高权重，正文保留 `[YYYY-MM-DD HH:mm] User/Assistant: ...`。`mind_search_history` 显式返回稳定 `docId`，摘录与 `mind_read_history` 展开原文与 Amadeus 主会话保持一致的纯文本输出格式（不做 `<untrusted_content>` 包裹与 HTML 转义）；`mind_read_history` 按存储行命名空间（`ext:` 结合 `source_plugin`）校验开关可见性（保留 `ext2:` 插件事件外部源独立性），按稳妥低于宿主 `4,000` token 截断阈值的可交付分页预算切页（默认 `2,000` 字符、上限 `2,600` 字符），返回 `offset` / `returnedChars` / `totalChars` / `nextOffset` 便于续读。
   - **逻辑会话去重、原子水位与安全回收**：
     - 在 `history.sqlite` 内维护 `external_sync_state` 表，按真实逻辑会话键 `(agent, sessionId)` 唯一标识会话（统一兼容 AGY 多根目录与 Codex 活跃→归档不同文件名迁移），并记录当选物理候选的 `candidate_path`、`parser_version`、`file_mtime_ms`、`file_size`、`meta_signature`（脱敏后元数据摘要）与 `synced_at_ms`。跨根/多候选出现同一逻辑会话时，按确定性规则（最新有效消息时间 `updatedAtMs` > 文件修改时间 > 固定根优先级 > 规范路径）择优选取唯一来源，半写入或空候选不覆盖既有有效副本。
     - 内置外部源文档使用稳定键 `ext:<agent>:<encodedSessionId>`（`source_type = "external_harness"`，`source_plugin = "mind:external:<agent>"`），与主会话（`session:seg<N>`）及插件事件外部源（`ext2:<source>:<id>`）互不冲突。
     - 同步时按 `(candidate_path, file_mtime_ms, file_size, parser_version, meta_signature)` 跳过未变会话；变更会话在单 SQLite 短事务内原子 upsert `history_docs`、`history_fts` 与 `external_sync_state`；若摘要库后续将既有会话标记为子代理，则在同一短事务中删除该会话的文档、FTS 与水位。
     - **安全删除回收**：仅当某源的全部已启用根目录均完整枚举成功、目标旧记录所在根目录真实存在且本轮未被中断时，才在同一 SQLite 短事务内删除确认消失的逻辑会话记录（`history_docs`、`history_fts`、`external_sync_state`）；根目录暂不可访问或消失、单源关闭、扫描被取消或单文件解析失败时保留既有索引与成功水位。删除 `history.sqlite` 后重启或执行 `/mind sync` 可完整重建。
   - **事件驱动实时同步（`fs.watch`、零轮询、与 Daydream 解耦）**：
     - 不设常驻轮询定时器；内置外部源同步运行在独立的实例内单飞通道中（与 Daydream 的 `bgQueue` 解耦，避免被耗时 LLM 整理阻塞）。发现、流式解析与脱敏均在 SQLite 事务外异步执行，仅最后经 `MindHistoryIndex` 短事务串行入库；扫描期间到达的新变更事件保存在待处理集合中，无论上一轮任务正常结束还是被中止，当前世代均会接力消费待处理工作，不丢失快速关开后的首次对账。
     - **先监听、后对账与单文件增量**：启动 `ready`、热启用或 `/mind toggle external` 开启时，先对各已启用外部源的可用根目录与父目录（含 T3 `.t3\userdata\providers\antigravity` 父目录以捕获新建 `<hash>` 实例目录）挂载原生递归目录监听（`fs.watch(..., { recursive: true })`，Windows 底层基于 `ReadDirectoryChangesW` 零轮询空转），再执行首次全量增量对账；单文件变更经短防抖（默认 5 秒无新写入）后进入单飞通道，并按真实逻辑会话重选候选防止多根旧副本覆盖优胜副本；目录新增、重命名、无路径事件或 AGY 摘要库（`.db` / `.db-wal`）更新触发根重新发现与增量对账。
     - **兜底与确定性回收**：根目录暂不存在或监听器异常时静默降级，由阶段 B `compacted` 边界与 `/mind sync` 执行全量增量对账补漏；关闭 `/mind toggle external` 或插件 `onDispose` 先递增运行态世代、中止同步信号、关闭全部 `FSWatcher` 与防抖定时器，卸载关闭 `history.sqlite` 前受 2 秒收尾预算等待在途后台任务结束。

### 后续演进（TODO）

- `TODO`：按需评估是否扩展 Cursor 等其余桌面 IDE 外部会话源（需解决版本 schema 漂移与 IDE SQLite 锁竞争）。
- `TODO`：视长期使用规模，评估是否按需提供面向外部客户端的只读 Memory MCP Service。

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
- **将外部 Agent 会话采集拆分为独立插件并另建第二套 SQLite FTS5 索引**：导致历史检索割裂为两套工具与两份数据库，增加主脑抽屉 2 工具负担与跨插件异步投递的水位一致性复杂度；纳入 `mind` 内置可开关能力，与主会话分段共用 `history.sqlite` 单库事务并复用既有 `mind_search_history` / `mind_read_history`。
- **将外部 Coding Agent 会话送入 Daydream 后台沉淀**：外部编码会话包含大量高频调试试错与临时项目噪音，送入 Daydream 既消耗多余模型费用又污染个人长期记忆；仅保留在确定性清洗脱敏后的 FTS5 冷检索层。
- **将单个外部会话按 12K～16K 硬切分为多片，并对外部检索结果施加 `<untrusted_content>` 与 HTML 转义**：硬切分导致缩片孤儿清理、多片刷屏与 `docId` 漂移，而清洗阶段已整块剥离 `tool_use`/`tool_result` 且 `<mind_guidance>` 约束了历史参考优先级，HTML 转义反而破坏代码泛型与可读性；保持与 Amadeus 主会话一致的“一会话一篇”粒度与简洁纯文本输出。
