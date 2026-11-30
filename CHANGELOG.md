# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0-alpha.1] - 2026-11-30

### Added

- **核心内核与会话底座**
  - 单模型微内核推理循环（`src/core/`）：零编排框架依赖的流式推理闭环、只读并发/写操作串行工具调度、连续重复与预算熔断、取消无损收尾以及服务端云端工具活动只读归并。
  - 事件溯源存储（`src/session/`）：Append-Only 分段 JSONL 事件流、目录独占写锁、可验证封存链、图片 Blob 外置与校验、单段自包含投影及离线请求重建。
  - 上下文引擎（`src/context/`）：四抽屉静态前缀冻结、中英区分用量估算、写入时超长工具输出落盘截断、单压力水位两段递进减压（零成本清理与热缓存复用摘要切段）。
  - 工具、权限与钩子运行时（`src/runtime/`）：按名稳定排序的工具注册表、单调收紧权限门（`deny > ask > allow`）、Windows 三层路径安全策略（敏感凭据硬拒绝与回收站删除）、四大生命周期钩子及内置只读/文件/时间原语。
  - 多协议模型接入层（`src/providers/`）：支持 `anthropic-messages`、`openai-completions`、`openai-responses` 三套协议，提供统一互不重叠用量口径、零发射前指数退避重试、声明式 `models.yaml` 多模型档案、思考档位校验与运行期热切换。
  - 单会话运行基座（`src/host/`）：传输无关且领域无关的串行调度宿主，提供事务性插件注册与热启停、统一事件目录、审批桥接、斜杠控制指令、附件安全解析与系统触发调度总闸。
- **扩展插件生态**
  - 长期记忆（`src/plugins/mind/`）：分层沉淀 Markdown 记忆（只读 `SOUL.md`、`MEMORY.md` 与专题文档）与 SQLite FTS5 历史冷检索、压缩边界后台自动整理（Daydream），以及可选只读采集本机 Claude Code / Codex / AGY 历史会话。
  - 通用 MCP 客户端（`src/plugins/mcp/`）：支持 `stdio`（最小环境白名单清洗）与 `streamable-http` 双传输层、OAuth 2.1（PKCE / Device Flow）端点绑定凭据隔离、固定静态元工具两阶段渐进披露与宿主双层权限裁决。
  - 外部编程助手管控（`src/plugins/herdr/`）：三通道连接本机已运行 `herdr-core`、只读原生日志结构化聊天流映射（本机与 POSIX 远端无 Shell 受控探针）、句柄绑定文件投递、存活身份复核与阻塞弹窗双重复核。
  - 定时任务与事件触发器（`src/plugins/scheduler/`）：统一周期定时与宿主事件目录声明式触发规则、搭便车/独立唤醒调度、反递归权限底线、分段壁钟与幂等冷恢复对账。
  - 独立联网工具（`src/plugins/ds-web-tools/`）：可选接入 DeepSeek 独立 Web Search / Web Fetch 接口，支持专属密钥隔离、域名/IP 过滤以及与主力模型原生云端联网能力的自动避让。
- **Windows 原生全屏终端界面（TUI）**
  - 基于 OpenTUI 的全屏对话界面（`src/tui/`）：浅/暗语义主题自适应、流式 Markdown 与代码块渲染、思考链与工具明细全局展开/收起、原位权限审批卡与运行中消息本地排队/插话。
  - 原生交互能力：`@` 近期文件与路径补全、拖拽文件与剪贴板截图粘贴、`/` 多级指令联想、安全链接高亮与 `Ctrl+Click` 本机图片/文档双通道打开、Windows 原生桌面通知（`/notify`）以及按需居中浮层面板（模型与思考档位热切换、插件管理、Mind 记忆文档阅读与编辑、MCP 授权与启停、Herdr 结构化聊天流视角、Scheduler 规则管理）。
- **开源发布与工程门禁**
  - 新增 MIT 开源协议（`LICENSE`）、完善 `package.json` 包元信息、提供脱敏配置示例（`examples/models.yaml`、`examples/mcp.json`）。
  - 内置严格类型检查（`tsc --noEmit`）、静态检查（`oxlint`）、架构依赖与安全红线校验（`check:arch`）与架构文档规范校验（`check:arch-docs`）。
