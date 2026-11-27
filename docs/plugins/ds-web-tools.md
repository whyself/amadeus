---
date: 2026-11-27
code:
  - src/plugins/ds-web-tools/types.ts
  - src/plugins/ds-web-tools/policy.ts
  - src/plugins/ds-web-tools/client.ts
  - src/plugins/ds-web-tools/plugin.ts
  - src/host/types.ts
  - src/runtime/types.ts
  - src/index.ts
  - scripts/model-assembly.ts
  - scripts/tui.ts
  - scripts/chat.ts
---

# Ds Web Tools

## 是什么

Amadeus 基于 [Session Host](../architecture/session-host.md) 的可选独立联网搜索与网页抓取插件：当用户显式提供专属 DeepSeek API Key 时，直连 DeepSeek 官方独立 Web Tools 接口，以标准本地只读工具形式为当前会话提供公开网页检索与正文提取能力，弥补无原生联网模型的能力缺口或在本地历史中完整保留检索轨迹。完整接口、工具契约与配置见 [types.ts](../../src/plugins/ds-web-tools/types.ts) 与 [plugin.ts](../../src/plugins/ds-web-tools/plugin.ts)。

```mermaid
flowchart TB
    Host["Session Host 基座\n条件注册工具 · 静态规程 · 控制指令 · 后置落盘"]

    subgraph Plugin["Ds Web Tools 插件（每次激活独立）"]
        Gate["专属密钥与原生联网能力级避让"]
        Guard["URL/域名策略 · 密钥脱敏 · 不可信边界包裹"]
        Client["原生 fetch 客户端（超时 / 体积上限 / 取消透传）"]
    end

    Upstream["DeepSeek 独立 Web Tools 接口\n搜索与网页正文抓取"]

    Host --> Plugin
    Plugin --> Gate
    Gate --> Guard --> Client --> Upstream
```

### 关键架构约束与设计意图

1. **专属密钥隔离与静默待机**
   - 仅接受显式配置的专属密钥，绝不隐式复用主力模型密钥，避免跨厂商凭据外泄或未经授权产生独立计费。
   - 未配置密钥时允许正常挂载并进入待机态：不注册工具、不注入无效提示词、不阻塞宿主启动，并在状态查询中清晰说明原因。

2. **与主力模型云端原生联网的能力级避让**
   - 装配层显式注入当前主力模型已开启的原生联网能力与冲突策略：默认按能力项精确避让（搜索与抓取各自独立判定，模型已开启哪项就退让哪项，避免双工具冲突与二次计费）；显式配置强制接管时则由本插件接管并由装配层关闭模型对应原生声明。
   - 运行期热切换模型导致原生联网能力变化时，由外层装配层经 [Session Host](../architecture/session-host.md) 同槽协同回调在单一调度槽内原子重绑并触发前缀刷新，保持运行期内工具表与静态前缀稳定。

3. **只读并发、端点安全与不可信网页防线**
   - 两个工具均为无本地副作用的只读并发原语；默认强制校验合法 HTTPS 上游根地址且禁止工作区插件配置文件篡改基址；入站搜索与抓取结果经域名/IP 黑白名单过滤、响应体积限额、全链路密钥脱敏与防闭合逃逸的不可信内容边界包裹，停用或卸载时立即取消在途请求。

## 与其他架构的关系

- **[Session Host](../architecture/session-host.md)**：作为标准插件挂载，复用工具注册、抽屉 3 前缀、可信指令、同槽重绑与逆序回收。
- **[Model Provider](../architecture/model-provider.md)**：在装配层读取主力模型原生云端联网能力标志作为避让输入，确保同一能力只在云端原生与独立插件间二选一。
- **[Context Engine](../architecture/context-engine.md)**：激活后保持工具与规程冻结守护前缀缓存，超长网页正文经后置钩子自动落盘截断。
- **[Tool Permission Hook Plugin](../architecture/tool-permission-hook-plugin.md)**：工具声明只读并发并纳入统一权限门，可随时经静态规则收紧，不触碰本地文件系统。
- **[Mcp Client](./mcp-client.md)**：正交互补——公开网页查询与轻量正文提取优先使用本插件，需登录态网页、动态交互或视觉检查时按需经 MCP 接入 Playwright MCP 等外部服务。

## 曾经否决的方案

- **隐式复用主力模型 API Key**：主模型使用其他厂商或中转时既会鉴权失败，更会造成跨厂商密钥泄露；必须显式配置专属密钥。
- **在插件内自建本地网页抓取与 HTML 清洗引擎**：需自行维护内网探测防护、重定向链、反爬与正文抽取，安全面大且质量不稳定；直接调用专业抓取接口保持极简可靠。
- **将联网工具硬编码进内核内置工具**：使内核绑定特定厂商接口与计费，违背内核厂商无关原则且无法热启停；必须作为独立插件存在。
- **在主模型已开启原生云端联网时无条件同时注册同类搜索工具**：会导致模型摇摆误选、重复检索与额外计费；默认按能力项自动避让，仅显式覆盖时接管。
