---
date: 2026-11-27
code:
  - src/runtime/types.ts
  - src/runtime/tool-registry.ts
  - src/runtime/permission.ts
  - src/runtime/path-policy.ts
  - src/runtime/hooks.ts
  - src/runtime/plugin-host.ts
  - src/runtime/bridge.ts
  - src/runtime/builtin-tools.ts
  - src/runtime/image-validation.ts
---

# Tool Permission Hook Plugin

## 是什么

Amadeus 的能力扩展与安全裁决底座，由四个正交且零重框架依赖的轻量组件构成：`ToolRegistry`（工具注册表）、`PermissionGate`（Tighten-Only 权限门）、`HookRunner`（四大生命周期切面）与 `PluginHost`（注册式插件宿主与 LIFO 自动卸载）。

### 模块分工

- `src/runtime/types.ts`：`ToolDefinition`、`PermissionPolicyConfig`、`PathPolicyConfig`、四大 `LifecycleHookMap` 与 `PluginApi` 强类型契约。
- `src/runtime/tool-registry.ts`：`ToolRegistry`（禁重名、字典序稳定 `getSchemas()`、`isConcurrencySafe()`）。
- `src/runtime/permission.ts`：`matchesToolPattern`、`mergeTightenOnly`、`evaluateStaticPolicy` 与 `PermissionGate`（纯领域无关权限门，支持 `default` / `full_access` 双模式与并发审批串行排队，不持有会话状态）。
- `src/runtime/path-policy.ts`：`isSensitivePath` 与 `evaluatePathAccess`（文件域路径策略、符号链接解析、敏感凭证与受保护路径双向拦截）。
- `src/runtime/hooks.ts`：`HookRunner`（四大生命周期切面与异常隔离）。
- `src/runtime/plugin-host.ts`：`PluginHost`（最小能力闭包、`setup()` 失败 LIFO 原子回滚与逆序卸载）。
- `src/runtime/bridge.ts`：`createRuntimeBridge`（零侵入包装 `runAgentLoop` 依赖回调）。
- `src/runtime/builtin-tools.ts`：`createBuiltinToolsPlugin`（9 个默认内置工具、可覆盖的默认权限等级与逐工具特制的内置 `pre_tool_use` 路径审查钩子）。
- `src/runtime/image-validation.ts`：共享图片校验与有界读盘工具（强制校验有限非负安全整数上限，执行魔数、扩展名/媒体类型匹配及 PNG chunk/CRC32、JPEG SOF/SOS 实际熵字节/EOI、GIF 非空图像子块、WebP RIFF/VP8 首分区长度/VP8L 版本与 ANMF 嵌套帧结构校验，供 `read_image`、`SessionHost` 图片附件与事件存储共用）。

### 核心设计约束与不变量

1. **四维概念正交（Tool / Permission / Hook / Channel）**
   - **Tool**：纯粹的能力执行单元，接收结构化参数并返回字符串或附带可选 `images` 的结构化结果（经 `post_tool_use` 透传），显式声明 `riskLevel`（`"read_only" | "local_write" | "external_effect"`）与 `concurrencySafe: boolean`；绝不自行弹窗、裁决权限或操作特定 UI。
   - **Permission**：确定性安全门禁，负责工具调用前的 `allow / ask / deny` 裁决，不修改工具业务逻辑。
   - **Hook**：寄生在推理循环固定节点的被动切面，负责拦截、脱敏、截断与审计，不主动发起循环，也无权绕过权限门放行高危操作。
   - **Channel**：外部输入输出与审批交互入口（CLI、Web、IM、定时巡检虚拟通道），承接流式事件渲染与 `ask` 审批回调。

2. **确定性工具注册表（`ToolRegistry`）**
   - 禁止重复注册同名工具；支持按名注册、注销与查询。
   - `getSchemas()` 强制按 `tool.name` 字典序稳定排序，消除插件加载顺序抖动对 Prompt Cache 静态前缀的影响。
   - 向微内核提供 `isConcurrencySafe(name)` 查询，未注册工具默认返回 `false`。

3. **Tighten-Only 权限门（`PermissionGate`）**
   - **单调收紧不变量**：静态策略、可选的代理目标解析策略（`ToolDefinition.resolvePolicyTarget`）与所有 `pre_tool_use` Hook 的决策按 **`deny > ask > allow`** 合并，始终取最严结果。任何插件或 Hook 均无权把 `deny` 或 `ask` 放宽为 `allow`。
   - **代理目标同快照双层裁决**：对于路由分发型工具（如 MCP 代理调用与资源工具），`createRuntimeBridge` 在执行前调用 `tool.resolvePolicyTarget(args)` 生成冻结目标快照（解析失败或抛错按 Fail-Closed 拒绝），`PermissionGate` 对外层工具与内层目标同时评估静态策略与 `turnPolicy`（含 `untrustedChannelPolicy`、`disableFullAccess` 与参数敏感标记 `sessionMemoryAllowed`），并在批准后将同一份冻结快照经 `ctx.policyTarget` 传入 `tool.execute` 核验防漂移。
   - **规则匹配与默认基线**：规则支持工具名精确匹配、`prefix*` 前缀通配与 `*` 全局通配，并可选附加参数正则匹配。匹配优先级固定为 `deny` → `ask` → `allow` → `riskLevel` 默认基线（`read_only` 默认 `allow`，`local_write` 与 `external_effect` 默认 `ask`）；默认工具的 `riskLevel` 支持在外部装配插件时按工具名覆写；未知工具直接 `deny`。
   - **双运行模式与零会话耦合**：
     - `mode: "default"`：命中 `ask` 时经由内部串行队列调用注入的 `requestApproval` 回调（并发工具同时触发多次 `ask` 时严格逐一询问，透传调用参数、工具定义、解析目标摘要、`sessionMemoryAllowed` 标志与汇总后的 `reasons` 列表，不生成 UI 展示文案），向外只索要纯粹的 `allow` 或 `deny` 裁决；无审批回调（如无人值守场景）按 Fail-Closed 转为 `deny`。
     - `mode: "full_access"`：自动跳过普通 `ask` 审批直接放行；静态 `deny`、`pre_tool_use` 动态 `deny` 仍具绝对否决权，且单回合强制审批 `turnPolicy.ask`（`forced: true`，见 [Session Host](./session-host.md)）仍必须走审批。
     - 审批记忆（如按工具名或按目录在单次会话内免再问）全部归属外层会话或通道组装层，不进入 `PermissionGate` 内核；凡强制审批、参数级 `argPattern` 规则或 hook 触发的 `ask`，`sessionMemoryAllowed` 为 `false`。
   - **逐工具内置 `pre_tool_use` 审查与文件域路径策略**：每个默认内置工具在插件内部绑定专属的 `pre_tool_use` 审查函数（支持外部按工具名替换自定义 Hook 或显式关闭，也可在外部继续叠加全局 `pre_tool_use` 钩子）；文件工具默认复用 `path-policy.ts` 的无强制工作区三层路径授权（Windows 下结合真实路径解析与大小写不敏感比对防 `..` 与符号链接穿越）：
     - 敏感凭证路径（`.env`、`.ssh`、私钥、`mcp-auth.json*`、`models.yaml*` 基名硬拒及由启动入口将实际模型配置文件绝对路径注入 `extraDenyPaths`（模型配置仅由用户外部维护、运行时只读）、Amadeus 私密凭据目录与浏览器凭证目录）、系统目录（如 `C:\Windows`、`C:\Program Files`）与受保护只读路径（如核心记忆文件与运行期会话日志目录）永远硬 `deny`，写/移/删操作同时拦截包含受保护路径的祖先目录，在 `full_access` 模式下同样不可绕过；
     - 用户可选配置的常用目录白名单（`allowedRoots`）内的只读操作直接 `allow`；
     - 白名单之外的普通目录在 `default` 模式下自动升级为 `ask`，在 `full_access` 模式下放行。
     - 内置文本文件工具仅面向 UTF-8 纯文本文件，检测到二进制内容（如 NUL 字节）或超体积阈值时拒绝读写，避免损坏 `.docx` / `.pdf` / 图片等非文本文件。

4. **四大生命周期 Hook（`HookRunner`）与错误隔离**
   - 仅保留 4 个固定切面节点：
     - `before_llm`：上下文投影后、模型请求前触发，供外层或插件执行消息列表观测与尾部动态变换（严禁篡改静态前缀）；
     - `pre_tool_use`：工具执行前触发，可返回收紧决策（`ask` / `deny`）或校验敏感参数；
     - `post_tool_use`：工具执行返回后、`tool_exec_end` 发射与落盘前触发，可对输出做截断、脱敏或边界标记；
     - `on_turn_end`：单次交互循环收敛或熔断收尾时触发，用于指标审计与后置通知。
   - **异常边界**：`pre_tool_use` 抛出异常按 Fail-Closed 视为 `deny`；`post_tool_use` 与 `on_turn_end` 抛出异常记录错误并继续执行，不破坏已完成的主回复。

5. **注册式 `PluginHost` 与 LIFO 原子卸载**
   - 每个插件接收专属最小能力对象 `PluginApi`（`registerTool`、`addHook`、`onDispose`），不暴露微内核全局实例。
   - **初始化原子回滚**：`load(plugin)` 期间若 `setup()` 抛错，立即按 LIFO 逆序执行前半段已登记的全部清理函数，绝不留下半残工具或孤儿监听器。
   - **逆序无泄漏卸载**：`unload(name)` 与 `unloadAll()` 严格按 LIFO 逆序执行清理，单个清理函数抛错不阻断其余资源释放。

6. **与微内核零侵入桥接**
   - 运行时组合层通过包装 `getContext`（接入 `before_llm`）、`executeTool`（串联 `pre_tool_use` → `PermissionGate` → `Tool.execute` → `post_tool_use` 与拒绝审计回调）和 `onEvent`（接入 `on_turn_end`）驱动 `runAgentLoop`，保持微内核本身零插件耦合。

### 默认内置工具清单

以下最小内置工具集合以默认插件形式挂载至 `PluginHost`（其余能力如长期记忆检索、MCP 代理、浏览器外设与外部 Harness 协同按独立插件扩展）：

| 工具名 | 职责 | `riskLevel` | `concurrencySafe` | 安全边界 |
| :--- | :--- | :--- | :--- | :--- |
| `get_current_time` | 按需返回精确到秒的当前时间与时区（避免把秒级时间放进静态 System Prompt 打穿缓存） | `read_only` | `true` | 无外部 I/O |
| `read_file` | 按行范围读取文本文件及超长工具输出的 `offloadPath` 落盘文件 | `read_only` | `true` | 遵循三层路径授权，硬禁敏感凭证路径 |
| `read_image` | 读取本地图片（PNG/JPEG/WebP/GIF）并以多模态图片附件返回给模型 | `read_only` | `true` | 遵循三层路径授权，校验体积上限、扩展名匹配与基础帧完整性，经事件存储外置 Blob |
| `list_dir` | 列出目录内文件与子目录结构（附带文件大小与修改日期） | `read_only` | `true` | 遵循三层路径授权，硬禁敏感凭证路径 |
| `search_files` | 在指定目录内按文件名或关键词检索文本片段 | `read_only` | `true` | 遵循三层路径授权，跳过敏感文件与大体积二进制 |
| `write_file` | 创建或覆写本地文本文件（笔记、草稿、配置等） | `local_write` | `false` | 串行执行；`default` 模式走 `ask`；硬禁敏感凭证与核心只读记忆文件 |
| `edit_file` | 对既有本地文本文件执行精确片段替换 | `local_write` | `false` | 串行执行；`default` 模式走 `ask`；硬禁敏感凭证与核心只读记忆文件 |
| `move_file` | 移动或重命名本地文件与目录（含非文本文件归档） | `local_write` | `false` | 串行执行；源与目标双端校验写权限；禁止静默覆盖既有目标与移动顶级目录 |
| `trash_file` | 将本地文件或目录移入 Windows 原生回收站（可一键还原） | `local_write` | `false` | 串行执行；通过 Win32 FFI 直调回收站零 Shell；禁止通配符与顶级目录；绝不永久删除 |

## 与其他架构的关系

- **[Agent Loop](./agent-loop.md)**：运行时桥接层为 `runAgentLoop` 提供 `getContext`、`executeTool`、`isConcurrencySafe` 与 `onEvent` 包装实现；`ToolRegistry` 的字典序 Schema 直接喂给模型上下文。
- **[Event Sourcing](./event-sourcing.md)**：权限门与 `pre_tool_use` 拦截产生的拒绝事实通过审计回调写入 `hook_blocked` 事件；`post_tool_use` 截断落盘后的精简内容与路径指针写入 `tool_result`。
- **[Model Provider](./model-provider.md)**：单次活跃会话期间保持工具注册表稳定，确保发往各协议适配器的 `tools` 列表字节级一致以保护 Prompt Cache。
- **[Context Engine](./context-engine.md)**：以标准 `AgentPlugin` 挂载至 `PluginHost`，在 `post_tool_use` 执行超长输出落盘截断，并基于冻结前缀与两段减压保护单会话 Prompt Cache。
- **MCP / 浏览器外设 / 多通道（TODO）**：后续模块均以标准 `AgentPlugin` 形式挂载至 `PluginHost`，复用同一套工具注册、Hook 流水线与权限门。

## 曾经否决的方案

- **引入重型依赖注入 / 时空组合插件框架（如 Cordis Fiber / Coeffect 代理）**：对单人个人 Agent 而言概念过重、隐式异步注入链路难以排错；轻量注册式 `PluginHost` 叠加 LIFO 回收栈已覆盖无泄漏卸载与原子回滚需求。
- **后注册插件或 Hook 可覆盖放宽 `deny`/`ask` 权限**：会引入隐蔽提权后门，迫使人类审查每个插件是否暗中放行；系统坚持代码级 Tighten-Only 单调合并。
- **在 `full_access` 模式下同时绕过硬 `deny` 规则**：全自动放行旨在消除高频确认摩擦，硬 `deny` 规则（如敏感凭证与物理禁 Shell 红线）必须在任何模式下保持不可逾越。
- **将权限询问弹窗硬编码进具体 Tool 实现**：会把工具与终端 `stdin` 焊死，接入 Web、IM 或无人值守定时任务时直接卡死；审批交互必须通过回调反转交由通道层处理。
- **在主脑内置 `run_skill` 本地脚本执行器**：引入额外的本地进程管理与参数校验攻击面；日常自动化交由受控 MCP 与浏览器外设，重度命令行任务交由外部专业 Coding Harness。
- **向个人助手暴露不可逆的永久 `delete_file`（`unlink` / `rm`）**：上下文错觉或路径误判会造成用户桌面与个人文档永久丢失；文件清理统一收口为可逆的原生回收站工具 `trash_file`。
