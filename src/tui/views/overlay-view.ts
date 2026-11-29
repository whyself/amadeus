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
  selectVisibleHerdrOverlayTerminals,
} from "../state/herdr-session.ts";
import { estimateCurrentContextTokens } from "../state/reducer.ts";
import { sanitizeSingleLine } from "../state/sanitize.ts";
import type { TuiOverlayKind, TuiOverlayState, TuiState } from "../state/types.ts";
import {
  createCenteredOverlayShell,
  createClickableLinkText,
  plainChunk,
  styledLine,
} from "../ui/primitives.ts";
import type { TuiHoveredLink } from "../ui/primitives.ts";
import { renderModelPanelBody } from "./panels/model-panel.ts";

export interface OverlayViewCallbacks {
  readonly onCtrlClickLink: (displayText: string, url: string) => void;
  readonly onHoverLinkChange?: (link: TuiHoveredLink | null, ctrlActive?: boolean) => void;
  readonly onBackdropMouseMove?: (ctrlActive?: boolean) => void;
  readonly onBackdropMouseDown?: (ctrlActive: boolean) => void;
  readonly onBackdropMouseScroll?: (ctrlActive: boolean) => void;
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
      return "←→/Tab 选档位  Enter 切换  R 重载配置";
    case "plugins":
      return "Space 启停";
    case "mind":
      return overlay.selectedIndex >= 4 && overlay.mindDocuments.length > 0
        ? "Enter 全屏阅读"
        : "Space 切换开关";
    case "mcp":
      return "L 登录  O 登出  R 重连  Space 连接/断开";
    case "herdr":
      return "Enter 进入全屏会话  G 切焦点  D 关闭  R 重连";
    case "scheduler":
      return overlay.schedulerDetailRule ? "D 删除" : "Enter 查看  D 删除";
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
  leftColor?: string,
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
      content: styledLine([fg(selected ? theme.ink : (leftColor ?? theme.ink))(left)]),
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

interface HerdrRichOverviewCompat {
  readonly localMachineName?: string;
  readonly machines: readonly {
    readonly name: string;
    readonly connected: boolean;
    readonly isLocal?: boolean;
  }[];
  readonly spaces?: readonly {
    readonly id: string;
    readonly name: string;
    readonly machine?: string;
  }[];
}

interface HerdrRichTerminalCompat {
  readonly spaceId?: string;
  readonly spaceName?: string;
  readonly tabName?: string;
  readonly inActiveSpace?: boolean;
}

function formatHerdrMachinesSummary(ov: HerdrRichOverviewCompat): string {
  const localHint =
    typeof ov.localMachineName === "string" ? sanitizeSingleLine(ov.localMachineName, 32) : "";
  let hasLocalEntry = false;
  const localParts: string[] = [];
  const remoteParts: string[] = [];

  for (const m of ov.machines) {
    const safeName = sanitizeSingleLine(m.name, 32);
    const isLocal =
      m.isLocal === true ||
      safeName.toLowerCase() === "local" ||
      (localHint.length > 0 && safeName === localHint);
    if (isLocal) {
      hasLocalEntry = true;
      const label =
        safeName.length > 0 && safeName.toLowerCase() !== "local"
          ? `本机(${safeName})`
          : "本机";
      localParts.push(m.connected ? label : `${label}(离线)`);
    } else if (safeName.length > 0) {
      remoteParts.push(m.connected ? safeName : `${safeName}(离线)`);
    }
  }

  if (!hasLocalEntry) {
    const label =
      localHint.length > 0 && localHint.toLowerCase() !== "local"
        ? `本机(${localHint})`
        : "本机";
    localParts.push(label);
  }

  return [...localParts, ...remoteParts].join(" · ");
}

function computeOverlayWindow(
  total: number,
  selectedIndex: number,
  maxVisible: number,
): { readonly startIdx: number; readonly endIdx: number; readonly clampedIdx: number } {
  if (total <= 0) {
    return { startIdx: 0, endIdx: 0, clampedIdx: 0 };
  }
  const safeMax = Math.max(1, maxVisible);
  const clampedIdx = Math.max(0, Math.min(selectedIndex, total - 1));
  const startIdx = Math.max(
    0,
    Math.min(clampedIdx - Math.floor(safeMax / 2), Math.max(0, total - safeMax)),
  );
  const endIdx = Math.min(total, startIdx + safeMax);
  return { startIdx, endIdx, clampedIdx };
}

function getOverlayDimensions(terminalWidth: number, terminalHeight: number): {
  readonly cols: number;
  readonly maxHeight: number;
} {
  const cols = Math.min(
    Math.max(
      TUI_LAYOUT.minOverlayColumns,
      Math.floor((terminalWidth * TUI_LAYOUT.overlayWidthPercent) / 100),
    ),
    Math.max(20, terminalWidth - 4),
  );
  const maxHeight = Math.max(
    10,
    Math.floor((terminalHeight * TUI_LAYOUT.overlayMaxHeightPercent) / 100),
  );
  return { cols, maxHeight };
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

  const dims = getOverlayDimensions(params.terminalWidth, params.terminalHeight);
  const statusReserve = overlay.statusLine ? 2 : 0;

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
        currentContextTokens: estimateCurrentContextTokens(params.state),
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
      const win = computeOverlayWindow(
        params.state.plugins.length,
        overlay.selectedIndex,
        Math.max(1, dims.maxHeight - 6 - statusReserve),
      );
      for (let i = win.startIdx; i < win.endIdx; i++) {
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
          i === win.clampedIdx,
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

      if (overlay.mindDocuments.length > 0) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-mind-docs-title",
            marginTop: 1,
            content: styledLine([fg(theme.inkSecondary)("记忆与人格文档")]),
            wrapMode: "none",
          }),
        );

        const rowInnerCols = Math.max(24, dims.cols - 6);
        const summaryWrappedLines = Math.max(
          1,
          Math.ceil(estimateDisplayWidth(summary) / rowInnerCols),
        );
        const maxVisibleDocs = Math.max(
          1,
          dims.maxHeight - 12 - summaryWrappedLines - statusReserve,
        );
        const docWin = computeOverlayWindow(
          overlay.mindDocuments.length,
          Math.max(0, overlay.selectedIndex - 4),
          maxVisibleDocs,
        );

        for (let di = docWin.startIdx; di < docWin.endIdx; di++) {
          const doc = overlay.mindDocuments[di];
          if (!doc) continue;
          const rowIdx = 4 + di;
          const safeId = sanitizeSingleLine(doc.id, 48);
          const metaParts = doc.exists
            ? `${doc.lines} 行 · ${doc.bytes}B`
            : "未创建";
          const safeSummary = sanitizeSingleLine(doc.summary, 42);
          const rightText =
            doc.exists && safeSummary.length > 0 ? `${metaParts} · ${safeSummary}` : metaParts;
          const maxRightCols = Math.max(10, Math.floor(rowInnerCols * 0.58));
          const clippedRight = truncateToColumns(rightText, maxRightCols);
          const maxLeftCols = Math.max(10, rowInnerCols - estimateDisplayWidth(clippedRight) - 2);
          const clippedLeft = truncateToColumns(safeId, maxLeftCols);
          addSelectableRow(
            ctx,
            body,
            `ov-mind-doc-${di}`,
            theme,
            rowIdx === overlay.selectedIndex,
            clippedLeft,
            clippedRight,
            doc.exists ? theme.inkMuted : theme.inkSecondary,
          );
        }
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
      const mcpAuthReserve = overlay.mcpAuthPrompt ? 4 : 0;
      const selectedServer = overlay.mcpServers[
        Math.max(0, Math.min(overlay.selectedIndex, Math.max(0, overlay.mcpServers.length - 1)))
      ];
      const mcpRowCols = Math.max(24, dims.cols - 6);
      const selectedErrLines = selectedServer?.lastError
        ? Math.max(1, Math.ceil((estimateDisplayWidth(selectedServer.lastError) + 4) / mcpRowCols))
        : 0;
      const mcpWin = computeOverlayWindow(
        overlay.mcpServers.length,
        overlay.selectedIndex,
        Math.max(1, dims.maxHeight - 7 - statusReserve - mcpAuthReserve - selectedErrLines),
      );
      for (let i = mcpWin.startIdx; i < mcpWin.endIdx; i++) {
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
          i === mcpWin.clampedIdx,
          left,
          statusLabel,
          statusColor,
        );
        if (i === mcpWin.clampedIdx && s.lastError) {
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
            ...(callbacks.onHoverLinkChange
              ? { onHoverChange: callbacks.onHoverLinkChange }
              : {}),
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
      const richOv = ov as typeof ov & HerdrRichOverviewCompat;
      const machineNames = formatHerdrMachinesSummary(richOv);
      body.add(
        new TextRenderable(ctx, {
          id: "ov-herdr-conn",
          content: styledLine([
            fg(ov.connected ? theme.success : theme.danger)(
              ov.connected ? `${TUI_GLYPHS.notice} 调度核心已连接` : `${TUI_GLYPHS.notice} 调度核心未连接`,
            ),
            plainChunk("  "),
            fg(theme.inkSecondary)(machineNames),
          ]),
          wrapMode: "word",
        }),
      );

      const visibleTerminals = selectVisibleHerdrOverlayTerminals(ov);
      if (visibleTerminals.length === 0) {
        body.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-none",
            marginTop: 1,
            content: styledLine([fg(theme.inkMuted)("暂无活跃外部助手")]),
          }),
        );
        break;
      }

      const spaceNameById = new Map<string, string>();
      if (richOv.spaces) {
        for (const sp of richOv.spaces) {
          const safeSpaceName = sp.name ? sanitizeSingleLine(sp.name, 32) : "";
          if (sp.id && safeSpaceName.length > 0) {
            spaceNameById.set(sp.id, safeSpaceName);
          }
        }
      }

      const rowInnerCols = Math.max(24, dims.cols - 6);
      const connLineCols = estimateDisplayWidth(`● 调度核心已连接  ${machineNames}`);
      const connWrappedLines = Math.max(1, Math.ceil(connLineCols / rowInnerCols));
      const maxVisible = Math.max(
        1,
        dims.maxHeight - 6 - statusReserve - connWrappedLines,
      );
      const herdrWin = computeOverlayWindow(
        visibleTerminals.length,
        overlay.selectedIndex,
        maxVisible,
      );

      const activeAddr = params.state.herdrSession?.address ?? null;

      for (let i = herdrWin.startIdx; i < herdrWin.endIdx; i++) {
        const term = visibleTerminals[i];
        if (!term) continue;
        const richTerm = term as typeof term & HerdrRichTerminalCompat;
        const badge = term.managedByCurrentSession ? "*" : "";
        const safeAddr = sanitizeSingleLine(term.address, 32);
        const safeTab =
          typeof richTerm.tabName === "string" ? sanitizeSingleLine(richTerm.tabName, 32) : "";
        const shortName = safeTab || formatHerdrCompactName(term.name) || safeAddr;
        const rawSpaceName =
          typeof richTerm.spaceName === "string" && richTerm.spaceName.trim().length > 0
            ? sanitizeSingleLine(richTerm.spaceName, 24)
            : richTerm.spaceId
              ? (spaceNameById.get(richTerm.spaceId) ?? sanitizeSingleLine(richTerm.spaceId, 24))
              : "";
        const spaceTag = rawSpaceName.length > 0 ? `[${rawSpaceName}] ` : "";
        const safeMachine = sanitizeSingleLine(term.machine, 24);
        const localHint =
          typeof richOv.localMachineName === "string"
            ? sanitizeSingleLine(richOv.localMachineName, 24)
            : "";
        const isLocalMachine =
          safeMachine.toLowerCase() === "local" ||
          (localHint.length > 0 && safeMachine === localHint);
        const machineTag = safeMachine.length > 0 && !isLocalMachine ? `@${safeMachine}` : "";
        const safeAgent = term.agent ? sanitizeSingleLine(term.agent, 24) : "";
        const agentTag = safeAgent ? ` · ${safeAgent}` : "";
        const turnTag = term.turn > 0 ? ` · T${term.turn}` : "";
        const activeTag = activeAddr === term.address ? " · 当前" : "";
        const meta = getHerdrStatusMeta(term.status);
        const statusText =
          term.status === "blocked"
            ? `${TUI_GLYPHS.approvalBar} ${meta.label}`
            : meta.label;
        const rawLabel = `${spaceTag}${badge}${shortName}${machineTag}${agentTag}${turnTag}${activeTag}`;
        const maxLabelCols = Math.max(10, rowInnerCols - estimateDisplayWidth(statusText) - 2);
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
          i === herdrWin.clampedIdx,
          label,
          statusText,
          stColor,
          term.status === "blocked" ? theme.warningSoft : undefined,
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
        const confirmReserve = overlay.inputMode === "scheduler_delete_confirm" ? 2 : 0;
        const schWin = computeOverlayWindow(
          overlay.schedulerRules.length,
          overlay.selectedIndex,
          Math.max(1, dims.maxHeight - 8 - statusReserve - confirmReserve),
        );
        for (let i = schWin.startIdx; i < schWin.endIdx; i++) {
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
            i === schWin.clampedIdx,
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
    callbacks.onBackdropMouseDown?.(event.modifiers.ctrl);
  };
  backdrop.onMouseOver = () => {
    callbacks.onBackdropMouseMove?.();
  };
  backdrop.onMouseMove = (event: MouseEvent) => {
    callbacks.onBackdropMouseMove?.(event.modifiers.ctrl);
  };
  backdrop.onMouseOut = () => {
    callbacks.onHoverLinkChange?.(null);
  };
  backdrop.onMouseScroll = (event: MouseEvent) => {
    event.stopPropagation();
    callbacks.onBackdropMouseScroll?.(event.modifiers.ctrl);
  };

  return backdrop;
}
