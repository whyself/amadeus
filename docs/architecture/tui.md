---
date: 2026-11-27
code:
  - src/tui/design/tokens.ts
  - src/tui/design/animation.ts
  - src/tui/brand/logo.ts
  - src/tui/state/types.ts
  - src/tui/state/sanitize.ts
  - src/tui/state/reducer.ts
  - src/tui/state/herdr-session.ts
  - src/tui/state/mind-doc.ts
  - src/tui/ui/primitives.ts
  - src/tui/views/main-view.ts
  - src/tui/views/herdr-session-view.ts
  - src/tui/views/mind-doc-view.ts
  - src/tui/views/overlay-view.ts
  - src/tui/views/panels/model-panel.ts
  - src/tui/ports/types.ts
  - src/tui/control/arbiter.ts
  - src/tui/control/herdr-arbiter.ts
  - src/tui/control/controller.ts
  - src/tui/control/herdr-session-controller.ts
  - src/tui/control/mind-doc.ts
  - src/tui/platform/lnk.ts
  - src/tui/platform/dib-png.ts
  - src/tui/platform/clipboard-worker.ts
  - src/tui/platform/windows.ts
  - src/tui/platform/storage.ts
  - src/tui/app.ts
  - scripts/model-assembly.ts
  - scripts/tui.ts
  - assets/icons/amadeus-icon-512.png
---

# Tui

## 是什么

Amadeus 的全屏终端交互界面：基于 OpenTUI 原生渲染，作为 [Session Host](session-host.md) 的本地可信通道消费宿主事件流与各插件窄端口，将单会话对话、原位审批、附件管理与按需浮层面板收纳为一块聚焦对话的纯净屏幕。功能范围清单见 [tui-features.md](../tui-features.md)，具体色值、快捷键与视图组件见 `src/tui/` 源码。

### 设计宪法

1. **屏幕属于对话**：无常驻顶栏、侧栏与装饰分割线，主屏只留消息流、输入区与一行弱化底注；插件与模型管理全部按需以居中浮层呼出。
2. **信息按需点亮**：排队预览、附件标签、告警与审批卡仅在存在时出现；按键提示只出现在需要决策的审批卡与浮层底部。
3. **颜色即语义**：视图层只引用语义色板，不写硬编码色值（品牌与进行中、成功、待确认/风险、失败各司其职）；未保存自定义偏好时探测终端明暗自动匹配默认浅/暗主题，并同步终端前背景色与输入法可见单元格前景色，解决 Windows 终端浅色主题下输入法预编辑字隐身问题。
4. **界面层无业务真相**：会话真相在事件存储，插件真相在插件内部；界面仅持有纯交互状态（草稿、本地排队、会话放行记忆、偏好与滚动位置），从不直接读取会话日志或插件内部文件。
5. **动效有预算且可确定性复现**：启动/退出粒子与斜扫大标采用预烘焙掩模与确定性种子帧函数（运行时不解码 PNG），空闲时全屏静止，非交互或降动效环境自动回退静态呈现。

### 七层单向分层与数据流

```mermaid
flowchart TB
    L6["L6 启动装配入口\n配置与插件构造 · 端口绑定 · 进程生命周期"]
    L5["L5 控制器与平台适配\n按键仲裁 · 意图执行 · 本地排队 · 放行记忆 · 窄端口"]
    L4["L4 视图\n主对话 · 全屏子视角 · 审批卡 · 联想弹层 · 居中面板"]
    L3["L3 无业务 UI 原语\n文本/链接段 · 标签 · 卡片 · 列表 · 浮层框"]
    L2["L2 纯函数状态投影器\n事件归约 · 历史回放 · 视图模型选择器"]
    L1["L1 品牌帧生成\n预烘焙掩模 · 粒子与斜扫帧"]
    L0["L0 设计宪法与语义色板\n主题 Token · 字形与动效预算"]

    L6 --> L5
    L6 --> L4
    L5 --> L2
    L4 --> L2
    L4 --> L3
    L3 --> L1
    L3 --> L0
    L1 --> L0
    L2 --> L0
```

- **单向副作用隔离**：视图与原语只读选择器输出并产生意图，从不直接调用宿主、端口或平台适配；投影器严格纯函数（不读时钟、不起计时器、不做 I/O），所有时间作为参数显式传入，无全局可变单例，支撑完全离线的逐帧视觉与行为测试。
- **插件窄端口隔离**：插件句柄的具体类型仅出现在 L6 装配绑定处，L2～L5 只认识按能力命名的可选窄端口；插件未装配或停用时自动优雅降级，上游接口演进不穿透界面内核。
- **订阅先于启动与性能边界**：启动时先向宿主订阅事件流并声明审批者身份再启动宿主，防止遗漏启动期事件；流式文本按帧合并节流，Markdown 仅对末尾未闭合块增量重排，长历史默认窗口化挂载最近区块并在向上翻阅时按锚点锁位分批前插。云端原生搜索与读网页活动（契约见 [Model Provider](model-provider.md)、[Agent Loop](agent-loop.md) 与 [Event Sourcing](event-sourcing.md)）实时复用工具单行流光进度按标识原地更新，完成后收束进当轮相邻工具折叠摘要行并支持 `Ctrl+O` 与历史回放展开查看查询词、状态、命中数及经安全判定的来源链接；中断或未收到终态的活动自动收敛为静止中性未完成态，避免空转帧预算。

```mermaid
flowchart LR
    HostEvents["宿主事件与历史回放"] --> Reducer["纯函数投影器"]
    Results["意图执行回执"] --> Reducer
    Input["按键与鼠标"] --> Arbiter["焦点与按键仲裁"]
    Arbiter --> Controller["控制器"]
    Controller --> SideEffects["宿主 / 窄端口 / 平台适配"]
    SideEffects --> Results
    SideEffects --> HostEvents
    Reducer --> Views["选择器 → 视图与原语"] --> Renderer["OpenTUI 原生渲染"]
```

### 交互边界与安全约束

- **唯一焦点与分层仲裁**：任意时刻焦点只有一个持有者，按键按“全局硬键 → 居中浮层 → 全屏文档子视角 → 原位审批/外部助手确认卡 → 联想弹层 → 输入区 → 消息流”自上而下分发，浮层打开期间到达的审批不抢焦点只点亮底注。
- **双视角统一消息流与薄外壳边界**：主会话与外部编程助手全屏流共用同一套标准消息块模型、流式 Markdown 安全链接原语、流光运行状态行与全局工具明细/历史思考链展开偏好；外部助手视角只保留极薄外壳（顶部分页触发与文件代次防漂移、不可用切原窗提示、尾部原位阻塞确认卡与视口可见性保护、底注视角标签），两视角各自独立保留滚动锚点。
- **本地排队可撤回与视角草稿隔离**：运行中默认入界面本地队列而非直接交给宿主，以便用户在投递前撤回修改，插话需显式打断组合键；打断当前回合时保留已有排队，待当前回合结束回到空闲后按序自动投递（空输入框按 `↑` 或点击排队条仍可取回修改）；切入外部编程助手全屏流或长期记忆文档全屏视图时，主会话草稿、附件、排队与滚动位置完整隔离保留，切回后无损恢复。
- **零命令行 Windows 适配与终端防注入**：遵循仓库禁通用 Shell 红线，纯代码解析最近访问快捷方式二进制格式，后台工作线程经原生 FFI 读写剪贴板位图与文本，以受控参数数组打开链接。所有不可信外部文本进入投影器时剥离终端控制字符与转义序列；超链接仅由界面自生成，采用应用命中检测与原生超链接双通道，按住 `Ctrl` 悬停时幂等切换终端指针（OSC 22）并在底注左侧实时预览目标网址，打开前强制 URL 安全判定与域名伪装二次确认（存在域名不一致需二次确认的链接不写入终端原生超链接序列，防止原生点击绕过确认）。
- **人类控制面与私有数据隔离**：面板操作由本地用户直接经插件句柄发起，不经过模型权限门；审批记忆仅保存在界面内存且强制确认永不记忆；界面输入历史与偏好（零密钥）通过单串行队列原子写入私有目录，并由装配层将运行数据目录与配置文件一并纳入宿主路径策略硬拒绝列表。

## 与其他架构的关系

- **[Session Host](session-host.md)**：唯一后端控制入口，负责消息投递、中止、压缩、指令、热切换、历史读取、事件订阅与带身份审批结算。
- **[Tool Permission Hook Plugin](tool-permission-hook-plugin.md)**：权限裁决与路径策略由运行时执行，界面仅呈现审批请求、翻译用户决定，并在装配层注入数据目录保护路径。
- **[Event Sourcing](event-sourcing.md)**与**[Context Engine](context-engine.md)**：消息流是对宿主历史与实时事件的只读投影，界面自身不持久化对话；减压结果随宿主事件原位展示。
- **[Model Provider](model-provider.md)**：经装配层对接预设档案目录，底注展示当前活跃模型与可选思考档位并随热切换事件刷新。
- **扩展插件**：[Mind](../plugins/mind.md)、[Mcp Client](../plugins/mcp-client.md)、[Browser Plugin](../plugins/browser-plugin.md)、[Herdr](../plugins/herdr.md)、[Scheduler](../plugins/scheduler.md) 与 [Ds Web Tools](../plugins/ds-web-tools.md) 定义各自句柄与事件契约，界面通过窄端口与事件流消费，浏览器操作直通斜杠指令不设独立面板。
- **CLI 入口**：[chat.ts](../../scripts/chat.ts) 保留为无渲染依赖的调试入口，与 TUI 共享可信通道与配置约定。

## 曾经否决的方案

- **React/Solid 绑定加 JSX 组件树或 Ink 框架**：额外协调器把状态藏进组件钩子，不利于纯函数投影与离线逐帧测试，重绘性能与 Windows 输入体验也不及 OpenTUI 原生原语。
- **在命令行逐行读取入口上增强**：无法实现居中浮层、原位审批卡、鼠标命中检测与精细滚动控制。
- **常驻顶栏加侧栏仪表盘布局**：常驻控件挤占对话空间，违背“屏幕属于对话”；低频管理收敛为按需浮层。
- **多会话列表、清空重开与工作区文件树**：与单会话、无工作区定位冲突，且在界面层直接重命名目录重置会话会导致记忆游标与定时任务失联。
- **借助 PowerShell 或 cmd 读取剪贴板与最近文件**：触犯禁通用命令行红线；当前采用纯代码解析快捷方式与工作线程原生 FFI。
- **把排队消息直接交给宿主队列，或运行中回车默认打断**：前者导致排队消息无法撤回修改，后者误触代价过高；当前回车安全入本地队，插话需显式组合键。
- **仅依赖终端原生超链接**：开启鼠标跟踪后终端把点击交给应用，导致原生点击失效；当前采用应用命中检测与原生超链接双通道。
- **运行时解码图标 PNG 生成大标**：引入图像解码负担并重复计算；当前使用离线预烘焙半块掩模加纯函数帧生成。
- **界面直接读写插件内部文件补齐功能缺口**：越过插件边界并可能与插件内部文件锁冲突；所有能力统一由插件经受控句柄与窄端口提供。
