# AGENTS.md

Amadeus 是集长期记忆、连接器（MCP 等）与外部 harness 共生的插件化的单 session Windows 原生 Personal Agent，使用 TypeScript + Bun 编写。

## 工作纪律
- 讨论与文档使用简体中文；代码、类型标识符与 Git 提交信息使用英文。
- 向用户解释架构与原理时，非必要不加入代码名词。
- 新模块或架构改动在未编写架构文档或未得到用户明确允许前，严禁提前动手编写实现代码；架构文档编写完成后也必须等用户审核通过后再动手实施。
- 代码中不写注释，用代码体现逻辑。
- 后端模块坚持无全局单例、显式传参可实例化（仅应用启动入口负责组装依赖）。
- 仅在用户明确要求时执行 `git commit` / `git push`。
- 未经用户明确允许，不修改 `AGENTS.md`。
- 编写或修缮文档时，遵守 [docs/AGENTS.md](docs/AGENTS.md)。
- 可以调用 codex gpt-6.2-sol high 进行文档和代码的技术的审核与讨论，审核适合是否符合我们的设计哲学、有无安全漏洞、功能架构缺陷，讨论认可的问题直接修复，涉及到功能架构缺陷可以先探索开源实践，再汇报给 user 决定。此模型后端能力强，但是容易防御式编程。

## 常用命令
- `bun install` — 安装依赖
- `bun run typecheck` — 严格类型检查（`tsc --noEmit`）
- `bun run lint` — 静态代码检查（`oxlint`）
- `bun run check:arch` — 校验代码类型底线、安全红线与内核/插件单向依赖边界
- `bun run check:arch-docs` — 校验 `docs/architecture/` 与 `docs/plugins/` 文档格式与相关代码路径
- `bun run tui` — 启动终端交互界面
- `bun test` — 运行测试

## 目录
- `assets/` — 静态品牌资产，含 Amadeus 透明背景 PNG 图标（`assets/icons/amadeus-icon-512.png`、`assets/icons/amadeus-icon-256.png`、`assets/icons/amadeus-icon-192.png`；界面、文档与桌面端打包默认复用，需派生 `.ico` 或其他尺寸时以 512×512 为基准）
- `docs/` — 文档规范、核心架构文档（`docs/architecture/`）与基于 `SessionHost` 的扩展插件架构文档（`docs/plugins/`）
- `scripts/` — 校验脚本与终端交互脚本
- `src/core/` — 单模型微内核循环、流式归并与工具调度
- `src/session/` — Append-Only JSONL 事件溯源存储、图片 Blob 外置与投影
- `src/providers/` — 多协议模型适配器（Anthropic / OpenAI Completions / OpenAI Responses）与首字前重试
- `src/runtime/` — 工具注册表、Tighten-Only 权限门、路径策略、生命周期 Hook、插件宿主与默认内置工具
- `src/context/` — 静态前缀冻结、超长输出落盘截断与两段递进上下文减压
- `src/host/` — 单会话运行基座（`SessionHost`）、统一事件流、审批桥接与扩展插件 API
- `src/plugins/` — 基于 `SessionHost` 的扩展插件目录，与 `docs/plugins/` 一一对应（含 `mind/` 长期记忆、`mcp/` 通用 MCP 客户端、`herdr/` 外部编程助手管控、`scheduler/` 定时调度与 `ds-web-tools/` 独立联网工具等）
- `tests/` — 自动化测试
