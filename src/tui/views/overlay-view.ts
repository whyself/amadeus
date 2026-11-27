import {
  bold,
  BoxRenderable,
  fg,
  TextRenderable,
} from "@opentui/core";
import type { MouseEvent, RenderContext, TextChunk } from "@opentui/core";
import { TUI_GLYPHS, TUI_LAYOUT } from "../design/tokens.ts";
import type { TuiThemeTokens } from "../design/tokens.ts";
import {
  formatHerdrCompactName,
  getHerdrStatusMeta,
} from "../state/herdr-session.ts";
import { sanitizeSingleLine } from "../state/sanitize.ts";
import type { TuiOverlayKind, TuiOverlayState, TuiState } from "../state/types.ts";
import {
  createCenteredOverlayShell,
  createClickableLinkText,
  plainChunk,
  styledLine,
} from "../ui/primitives.ts";
import { renderModelPanelBody } from "./panels/model-panel.ts";

export interface OverlayViewCallbacks {
  readonly onCtrlClickLink: (displayText: string, url: string) => void;
}

const OVERLAY_TITLES: Readonly<Record<TuiOverlayKind, string>> = {
  models: "模型与思考档位 · Model",
  plugins: "插件管理",
  mind: "长期记忆 · Mind",
  mcp: "外部工具连接器 · MCP",
  herdr: "外部编程助手 · Herdr",
  scheduler: "定时任务与触发器 · Scheduler",
};

function estimateDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0xff ? 2 : 1;
  }
  return width;
}

function truncateToColumns(text: string, maxCols: number): string {
  if (maxCols <= 1) return "…";
  if (estimateDisplayWidth(text) <= maxCols) return text;
  let out = "";
  let width = 0;
  for (const ch of text) {
    const w = (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    if (width + w > maxCols - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

function getOverlayHintLine(overlay: TuiOverlayState): string {
  if (overlay.inputMode === "scheduler_delete_confirm") {
    return "Enter 确认删除  Esc 取消";
  }
  switch (overlay.kind) {
    case "models":
      return "↑↓ 选择档案  ←→/Tab 选档位  Enter 切换  R 重载配置  Esc 关闭";
    case "plugins":
      return "↑↓ 选择  Space 启停  R 重载配置  Esc 关闭";
    case "mind":
      return "↑↓ 选择  Space 切换开关  Esc 关闭";
    case "mcp":
      return "↑↓ 选择  L 登录  O 登出  R 重连  Space 连接/断开  Esc 关闭";
    case "herdr":
      return "↑↓ 选择  Enter 进入全屏会话  G 切焦点  D 关闭  R 重连  Esc 关闭";
    case "scheduler":
      return overlay.schedulerDetailRule
        ? "D 删除  Esc 返回列表"
        : "↑↓ 选择  Enter 详情  D 删除  R 重载  Esc 关闭";
  }
}

function formatCountdown(iso: string | undefined, nowMs: number): string {
  if (!iso) return "-";
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return "-";
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h${min % 60}m`;
}

function addSelectableRow(
  ctx: RenderContext,
  parent: BoxRenderable,
  id: string,
  theme: TuiThemeTokens,
  selected: boolean,
  left: string,
  right: string,
  rightColor: string,
  unselectedBg?: string,
): void {
  const row = new BoxRenderable(ctx, {
    id,
    backgroundColor: selected ? theme.human : (unselectedBg ?? theme.surface),
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 1,
    paddingLeft: 1,
    paddingRight: 1,
  });
  row.add(
    new TextRenderable(ctx, {
      id: `${id}-l`,
      flexShrink: 1,
      overflow: "hidden",
      content: styledLine([
        fg(selected ? theme.accent : theme.inkMuted)(selected ? "▸ " : "  "),
        fg(theme.ink)(left),
      ]),
      wrapMode: "none",
    }),
  );
  row.add(
    new TextRenderable(ctx, {
      id: `${id}-r`,
      flexShrink: 0,
      content: styledLine([fg(rightColor)(right)]),
      wrapMode: "none",
    }),
  );
  parent.add(row);
}

export function buildOverlayRenderable(params: {
  readonly ctx: RenderContext;
  readonly state: TuiState;
  readonly theme: TuiThemeTokens;
  readonly nowMs: number;
  readonly terminalWidth: number;
  readonly terminalHeight: number;
  readonly callbacks: OverlayViewCallbacks;
}): BoxRenderable | null {
  const overlay = params.state.overlay;
  if (!overlay) return null;

  const { ctx, theme, nowMs, callbacks } = params;
  const { backdrop, body } = createCenteredOverlayShell({
    ctx,
    id: "tui-overlay",
    theme,
    title: OVERLAY_TITLES[overlay.kind],
    terminalWidth: params.terminalWidth,
    terminalHeight: params.terminalHeight,
    hintLine: getOverlayHintLine(overlay),
  });

  if (overlay.statusLine) {
    body.add(
      new TextRenderable(ctx, {
        id: "ov-status",
        content: styledLine([fg(theme.accent)(overlay.statusLine)]),
        wrapMode: "word",
      }),
    );
  }

  switch (overlay.kind) {
    case "models": {
      renderModelPanelBody({
        ctx,
        body,
        theme,
        activeModel: params.state.activeModel,
        profiles: overlay.modelProfiles,
        selectedIndex: overlay.selectedIndex,
        selectedEffort: overlay.selectedModelEffort,
      });
      break;
    }

    case "plugins": {
      if (params.state.plugins.length === 0) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-plugins-empty",
            content: styledLine([fg(theme.inkMuted)("暂无已装配插件")]),
          }),
        );
        break;
      }
      for (let i = 0; i < params.state.plugins.length; i++) {
        const p = params.state.plugins[i];
        if (!p) continue;
        const left = `${p.name}  (${p.toolNames.length} 工具 · ${p.commandNames.length} 指令)`;
        const right = p.active ? "已就绪" : p.enabled ? "已启用" : "已停用";
        const rightColor = p.active ? theme.success : p.enabled ? theme.accent : theme.inkMuted;
        addSelectableRow(
          ctx,
          body,
          `ov-plugin-${i}`,
          theme,
          i === overlay.selectedIndex,
          left,
          right,
          rightColor,
        );
      }
      break;
    }

    case "mind": {
      const ov = overlay.mindOverview;
      if (!ov) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-mind-missing",
            content: styledLine([fg(theme.inkMuted)("长期记忆插件未装配或已停用")]),
          }),
        );
        break;
      }
      const agentParts = Object.entries(ov.externalByAgent)
        .map(([k, v]) => `${k} ${v}`)
        .join(" · ");
      const summary = `专题 ${ov.topicCount}/${ov.maxTopics} · 历史检索库 ${ov.totalDocuments} 篇（主会话 ${ov.sessionDocuments} · 外部 ${ov.externalDocuments}${agentParts ? ` [${agentParts}]` : ""}）`;
      body.add(
        new TextRenderable(ctx, {
          id: "ov-mind-summary",
          content: styledLine([fg(theme.inkSecondary)(summary)]),
          wrapMode: "word",
        }),
      );
      const toggleRows: readonly { readonly label: string; readonly enabled: boolean }[] = [
        { label: "人格设定注入", enabled: ov.injectSoul },
        { label: "长期记忆注入", enabled: ov.injectMemory },
        { label: "后台自动整理", enabled: ov.autoDaydream },
        { label: "外部历史同步", enabled: ov.indexExternalSessions },
      ];
      for (let i = 0; i < toggleRows.length; i++) {
        const row = toggleRows[i];
        if (!row) continue;
        addSelectableRow(
          ctx,
          body,
          `ov-mind-${i}`,
          theme,
          i === overlay.selectedIndex,
          row.label,
          row.enabled ? "开" : "关",
          row.enabled ? theme.success : theme.inkMuted,
        );
      }
      break;
    }

    case "mcp": {
      if (overlay.mcpServers.length === 0 && !overlay.mcpAuthPrompt) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-mcp-empty",
            content: styledLine([fg(theme.inkMuted)("未配置或未装配 MCP 连接器")]),
          }),
        );
        break;
      }
      for (let i = 0; i < overlay.mcpServers.length; i++) {
        const s = overlay.mcpServers[i];
        if (!s) continue;
        const left = `${s.id} · ${s.transport} · ${s.toolCount} 工具`;
        const statusLabel =
          s.status === "connected"
            ? "已连接"
            : s.status === "auth_required"
              ? "等待登录"
              : s.status === "connecting"
                ? "连接中"
                : s.status === "error"
                  ? "出错"
                  : s.status === "disabled"
                    ? "已禁用"
                    : "未连接";
        const statusColor =
          s.status === "connected"
            ? theme.success
            : s.status === "auth_required"
              ? theme.warning
              : s.status === "error"
                ? theme.danger
                : theme.inkMuted;
        addSelectableRow(
          ctx,
          body,
          `ov-mcp-${i}`,
          theme,
          i === overlay.selectedIndex,
          left,
          statusLabel,
          statusColor,
        );
        if (i === overlay.selectedIndex && s.lastError) {
          body.add(
            new TextRenderable(ctx, {
              id: `ov-mcp-err-${i}`,
              content: styledLine([plainChunk("    "), fg(theme.danger)(s.lastError)]),
              wrapMode: "word",
            }),
          );
        }
      }
      if (overlay.mcpAuthPrompt) {
        const prompt = overlay.mcpAuthPrompt;
        const authBox = new BoxRenderable(ctx, {
          id: "ov-mcp-auth",
          backgroundColor: theme.warningSoft,
          paddingLeft: 1,
          paddingRight: 1,
          marginTop: 1,
          flexDirection: "column",
        });
        const remaining = prompt.expiresAtMs
          ? `剩余 ${Math.max(0, Math.floor((prompt.expiresAtMs - nowMs) / 1000))}s`
          : "";
        authBox.add(
          new TextRenderable(ctx, {
            id: "ov-mcp-auth-title",
            content: styledLine([
              bold(fg(theme.warning)(`授权引导 · ${prompt.serverId}`)),
              ...(prompt.userCode
                ? [plainChunk("  验证码 "), bold(fg(theme.ink)(prompt.userCode))]
                : []),
              ...(remaining ? [plainChunk("  "), fg(theme.inkMuted)(remaining)] : []),
            ]),
            wrapMode: "word",
          }),
        );
        authBox.add(
          createClickableLinkText({
            ctx,
            id: "ov-mcp-auth-link",
            theme,
            label: prompt.verificationUrl,
            url: prompt.verificationUrl,
            onCtrlClick: callbacks.onCtrlClickLink,
          }),
        );
        body.add(authBox);
      }
      break;
    }

    case "herdr": {
      const ov = overlay.herdrOverview;
      if (!ov) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-missing",
            content: styledLine([fg(theme.inkMuted)("外部编程助手插件未装配或已停用")]),
          }),
        );
        break;
      }
      const machineNames = ov.machines
        .map((m) => `${sanitizeSingleLine(m.name, 32)}${m.connected ? "" : "(离线)"}`)
        .join(", ");
      body.add(
        new TextRenderable(ctx, {
          id: "ov-herdr-conn",
          content: styledLine([
            fg(ov.connected ? theme.success : theme.danger)(
              ov.connected ? `${TUI_GLYPHS.notice} 调度核心已连接` : `${TUI_GLYPHS.notice} 调度核心未连接`,
            ),
            plainChunk("  "),
            fg(theme.inkSecondary)(machineNames || "无机器"),
          ]),
          wrapMode: "word",
        }),
      );

      if (ov.terminals.length === 0) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-none",
            marginTop: 1,
            content: styledLine([fg(theme.inkMuted)("暂无活跃外部助手")]),
          }),
        );
        break;
      }

      const overlayCols = Math.min(
        Math.max(
          TUI_LAYOUT.minOverlayColumns,
          Math.floor((params.terminalWidth * TUI_LAYOUT.overlayWidthPercent) / 100),
        ),
        Math.max(20, params.terminalWidth - 4),
      );
      const overlayMaxHeight = Math.max(
        10,
        Math.floor((params.terminalHeight * TUI_LAYOUT.overlayMaxHeightPercent) / 100),
      );
      const maxVisible = Math.max(3, overlayMaxHeight - 9);
      const total = ov.terminals.length;
      const clampedIdx = Math.max(0, Math.min(overlay.selectedIndex, total - 1));
      const startIdx = Math.max(
        0,
        Math.min(clampedIdx - Math.floor(maxVisible / 2), Math.max(0, total - maxVisible)),
      );
      const endIdx = Math.min(total, startIdx + maxVisible);
      const hiddenAbove = startIdx;
      const hiddenBelow = total - endIdx;

      if (hiddenAbove > 0) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-more-above",
            content: styledLine([fg(theme.inkMuted)(`  ↑ 上方还有 ${hiddenAbove} 个助手`)]),
            wrapMode: "none",
          }),
        );
      }

      const rowInnerCols = Math.max(24, overlayCols - 6);
      const activeAddr = params.state.herdrSession?.address ?? null;

      for (let i = startIdx; i < endIdx; i++) {
        const term = ov.terminals[i];
        if (!term) continue;
        const badge = term.managedByCurrentSession ? "*" : "";
        const safeAddr = sanitizeSingleLine(term.address, 32);
        const shortName = formatHerdrCompactName(term.name) || safeAddr;
        const safeMachine = sanitizeSingleLine(term.machine, 24);
        const machineTag = safeMachine !== "local" ? `@${safeMachine}` : "";
        const safeAgent = term.agent ? sanitizeSingleLine(term.agent, 24) : "";
        const agentTag = safeAgent ? ` · ${safeAgent}` : "";
        const turnTag = term.turn > 0 ? ` · T${term.turn}` : "";
        const activeTag = activeAddr === term.address ? " · 当前" : "";
        const meta = getHerdrStatusMeta(term.status);
        const statusText =
          term.status === "blocked"
            ? `${TUI_GLYPHS.approvalBar} ${meta.label}`
            : meta.label;
        const rawLabel = `${badge}${shortName}${machineTag}${agentTag}${turnTag}${activeTag}`;
        const maxLabelCols = Math.max(10, rowInnerCols - estimateDisplayWidth(statusText) - 4);
        const label = truncateToColumns(rawLabel, maxLabelCols);
        const stColor =
          term.status === "blocked"
            ? theme.warning
            : term.status === "error"
              ? theme.danger
              : term.status === "working"
                ? theme.accent
                : term.status === "done"
                  ? theme.success
                  : theme.inkMuted;
        addSelectableRow(
          ctx,
          body,
          `ov-herdr-term-${i}`,
          theme,
          i === clampedIdx,
          label,
          statusText,
          stColor,
          term.status === "blocked" ? theme.warningSoft : undefined,
        );
      }

      if (hiddenBelow > 0) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-more-below",
            content: styledLine([fg(theme.inkMuted)(`  ↓ 下方还有 ${hiddenBelow} 个助手`)]),
            wrapMode: "none",
          }),
        );
      }

      const selectedTerm = ov.terminals[clampedIdx];
      if (selectedTerm) {
        const safeSelectedAddr = sanitizeSingleLine(selectedTerm.address, 32);
        const capabilityNote = selectedTerm.chatTranscriptSupported
          ? "按 Enter 进入全屏沉浸式会话流（支持分页、原位确认与排队发送）"
          : "远端或未适配本机对话流，按 Enter 进入主屏视图或按 G 切回原窗口";
        body.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-meta",
            marginTop: 1,
            content: styledLine([
              fg(selectedTerm.status === "blocked" ? theme.warning : theme.inkSecondary)(
                `${safeSelectedAddr} · ${capabilityNote}`,
              ),
            ]),
            wrapMode: "word",
          }),
        );
      }
      break;
    }

    case "scheduler": {
      if (overlay.schedulerDetailRule) {
        const r = overlay.schedulerDetailRule;
        const lines: readonly { readonly k: string; readonly v: string; readonly color?: string }[] = [
          { k: "名称", v: `${r.name} (${r.kind === "schedule" ? "定时任务" : "事件触发"})` },
          {
            k: "状态",
            v: !r.sourceAvailable ? "来源不可用" : r.status,
            color: r.status === "circuit_broken" ? theme.danger : theme.accent,
          },
          { k: "条件", v: r.specSummary },
          { k: "动作", v: `${r.action} · 投递 ${r.deliveryMode}` },
          {
            k: "统计",
            v: `已运行 ${r.runCount}${r.maxRuns ? `/${r.maxRuns}` : ""} · 下次 ${formatCountdown(r.nextRunAt, nowMs)}`,
          },
          { k: "指令", v: r.prompt.slice(0, 180) },
        ];
        for (let i = 0; i < lines.length; i++) {
          const item = lines[i];
          if (!item) continue;
          body.add(
            new TextRenderable(ctx, {
              id: `ov-sch-detail-${i}`,
              content: styledLine([
                fg(theme.inkSecondary)(`${item.k}：`),
                fg(item.color ?? theme.ink)(item.v),
              ]),
              wrapMode: "word",
            }),
          );
        }
        if (overlay.inputMode === "scheduler_delete_confirm") {
          body.add(
            new TextRenderable(ctx, {
              id: "ov-sch-del-confirm",
              content: styledLine([bold(fg(theme.danger)("确认删除此规则？按 Enter 删除，Esc 取消"))]),
            }),
          );
        }
        break;
      }

      const activeCount = overlay.schedulerRules.filter((r) => r.enabled && r.status === "active").length;
      const brokenCount = overlay.schedulerRules.filter((r) => r.status === "circuit_broken").length;
      const headChunks: TextChunk[] = [
        fg(theme.inkSecondary)(`共 ${overlay.schedulerRules.length} 条规则 · 活跃 ${activeCount}`),
      ];
      if (brokenCount > 0) {
        headChunks.push(plainChunk(" · "), fg(theme.danger)(`${brokenCount} 条熔断`));
      }
      body.add(
        new TextRenderable(ctx, {
          id: "ov-sch-head",
          content: styledLine(headChunks),
        }),
      );

      if (overlay.schedulerRules.length === 0) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-sch-empty",
            content: styledLine([fg(theme.inkMuted)("暂无定时任务或事件触发器")]),
          }),
        );
      } else {
        for (let i = 0; i < overlay.schedulerRules.length; i++) {
          const r = overlay.schedulerRules[i];
          if (!r) continue;
          const nextStr = formatCountdown(r.nextRunAt, nowMs);
          const left = `${r.name} · ${r.specSummary}`;
          const right =
            !r.sourceAvailable
              ? "来源不可用"
              : r.status === "circuit_broken"
                ? "已熔断"
                : r.enabled
                  ? `运行中 ${nextStr}`
                  : "已暂停";
          const rightColor =
            r.status === "circuit_broken"
              ? theme.danger
              : !r.sourceAvailable
                ? theme.warning
                : r.enabled
                  ? theme.success
                  : theme.inkMuted;
          addSelectableRow(
            ctx,
            body,
            `ov-sch-row-${i}`,
            theme,
            i === overlay.selectedIndex,
            left,
            right,
            rightColor,
          );
        }
      }
      if (overlay.inputMode === "scheduler_delete_confirm") {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-sch-del-confirm-list",
            content: styledLine([bold(fg(theme.danger)("确认删除选中规则？按 Enter 删除，Esc 取消"))]),
          }),
        );
      }
      break;
    }
  }

  backdrop.onMouseDown = (event: MouseEvent) => {
    event.stopPropagation();
  };

  return backdrop;
}
