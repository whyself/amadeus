# AGENTS.md

Amadeus 是集长期记忆、连接器（MCP / 浏览器外设等）与外部 harness 共生的 Windows 原生 Personal Agent，使用 TypeScript + Bun 编写。

## 工作纪律
- 讨论与文档使用简体中文；代码、类型标识符与 Git 提交信息使用英文。
- 代码中不写注释，用代码体现逻辑。
- 后端模块坚持无全局单例、显式传参可实例化（仅应用启动入口负责组装依赖）。
- 仅在用户明确要求时执行 `git commit` / `git push`。
- 未经用户明确允许，不修改 `AGENTS.md`。
- 编写或修缮文档时，遵守 [docs/AGENTS.md](docs/AGENTS.md)。

## 常用命令
- `bun install` — 安装依赖
- `bun run typecheck` — 严格类型检查（`tsc --noEmit`）
- `bun run lint` — 静态代码检查（`oxlint`）
- `bun run check:arch` — 校验代码类型底线与安全红线
- `bun run check:arch-docs` — 校验 `docs/architecture/` 与 `docs/plugins/` 文档格式与相关代码路径
- `bun run chat` — 启动终端交互对话脚本
- `bun test` — 运行测试

## 目录
- `docs/` — 文档规范、核心架构文档（`docs/architecture/`）与基于 `SessionHost` 的扩展插件架构文档（`docs/plugins/`）
- `scripts/` — 校验脚本与终端交互脚本
- `src/core/` — 单模型微内核循环、流式归并与工具调度
- `src/session/` — Append-Only JSONL 事件溯源存储、图片 Blob 外置与投影
- `src/providers/` — 多协议模型适配器（Anthropic / OpenAI Completions / OpenAI Responses）与首字前重试
- `src/runtime/` — 工具注册表、Tighten-Only 权限门、路径策略、生命周期 Hook、插件宿主与默认内置工具
- `src/context/` — 静态前缀冻结、超长输出落盘截断与两段递进上下文减压
- `src/mcp/` — 基于 `SessionHost` 的通用 MCP 客户端插件（`stdio` / `streamable-http`、OAuth 2.1、延迟加载与穿透权限门）
- `tests/` — 自动化测试
