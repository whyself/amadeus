import {
  bold,
  BoxRenderable,
  fg,
  italic,
  TextRenderable,
} from "@opentui/core";
import type { MouseEvent, RenderContext, TextChunk } from "@opentui/core";
import { TUI_GLYPHS, TUI_LAYOUT } from "../design/tokens.ts";
import type { TuiThemeTokens } from "../design/tokens.ts";
import type { TuiOverlayKind, TuiOverlayState, TuiState } from "../state/types.ts";
import {
  createCenteredOverlayShell,
  createClickableLinkText,
  plainChunk,
  styledLine,
} from "../ui/primitives.ts";

export interface OverlayViewCallbacks {
  readonly onCtrlClickLink: (displayText: string, url: string) => void;
}

const OVERLAY_TITLES: Readonly<Record<TuiOverlayKind, string>> = {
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

function splitLongToken(token: string, maxCols: number): readonly string[] {
  const out: string[] = [];
  let cur = "";
  let curWidth = 0;
  for (const ch of token) {
    const w = (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    if (cur.length > 0 && curWidth + w > maxCols) {
      out.push(cur);
      cur = ch;
      curWidth = w;
    } else {
      cur += ch;
      curWidth += w;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function expandTabsToSpaces(line: string, tabWidth = 4): string {
  let out = "";
  let col = 0;
  for (const ch of line) {
    if (ch === "\t") {
      const spaces = tabWidth - (col % tabWidth);
      out += " ".repeat(spaces);
      col += spaces;
    } else {
      out += ch;
      col += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    }
  }
  return out;
}

export function wrapBlockedPromptLines(text: string, maxCols: number): readonly string[] {
  const cols = Math.max(1, maxCols);
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    const expandedLine = expandTabsToSpaces(rawLine);
    if (expandedLine.length === 0) {
      out.push("");
      continue;
    }
    const tokens = expandedLine.match(/\S+|\s+/g) ?? [expandedLine];
    let cur = "";
    let curWidth = 0;
    for (const token of tokens) {
      const tokenWidth = estimateDisplayWidth(token);
      const isSpace = /^\s+$/.test(token);
      if (curWidth === 0) {
        if (tokenWidth <= cols) {
          cur = token;
          curWidth = tokenWidth;
        } else {
          const pieces = splitLongToken(token, cols);
          for (let i = 0; i < pieces.length - 1; i++) {
            out.push(pieces[i] ?? "");
          }
          cur = pieces[pieces.length - 1] ?? "";
          curWidth = estimateDisplayWidth(cur);
        }
        continue;
      }
      if (curWidth + tokenWidth <= cols) {
        cur += token;
        curWidth += tokenWidth;
        continue;
      }
      out.push(cur.trimEnd());
      if (isSpace) {
        cur = "";
        curWidth = 0;
      } else if (tokenWidth <= cols) {
        cur = token;
        curWidth = tokenWidth;
      } else {
        const pieces = splitLongToken(token, cols);
        for (let i = 0; i < pieces.length - 1; i++) {
          out.push(pieces[i] ?? "");
        }
        cur = pieces[pieces.length - 1] ?? "";
        curWidth = estimateDisplayWidth(cur);
      }
    }
    if (cur.length > 0) {
      out.push(cur.trimEnd());
    }
  }
  return out;
}

function formatCompactTerminalName(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) return trimmed;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("/")) {
    const parts = trimmed.split(/[\\/]+/).filter(Boolean);
    const leaf = parts[parts.length - 1];
    if (leaf && leaf.length > 0) {
      return leaf;
    }
  }
  return trimmed;
}

function computeBlockedPromptViewport(
  terminalWidth: number,
  terminalHeight: number,
): { readonly rightCols: number; readonly maxLines: number } {
  const overlayCols = Math.min(
    Math.max(
      TUI_LAYOUT.minOverlayColumns,
      Math.floor((terminalWidth * TUI_LAYOUT.overlayWidthPercent) / 100),
    ),
    Math.max(20, terminalWidth - 4),
  );
  const innerCols = overlayCols - 4;
  const leftCols = Math.floor(innerCols * 0.42);
  const rightCols = innerCols - leftCols - 4;
  const overlayRows = Math.min(terminalHeight - 2, Math.floor(terminalHeight * 0.8));
  const maxLines = overlayRows - 11;
  return { rightCols, maxLines };
}

export function canRenderFullBlockedPrompt(
  text: string,
  terminalWidth: number,
  terminalHeight: number,
): boolean {
  if (text.trim().length === 0) return false;
  const { rightCols, maxLines } = computeBlockedPromptViewport(terminalWidth, terminalHeight);
  if (rightCols < 12 || maxLines < 2) return false;
  const wrapped = wrapBlockedPromptLines(text, rightCols);
  return wrapped.length <= maxLines;
}

function getOverlayHintLine(
  overlay: TuiOverlayState,
  terminalWidth: number,
  terminalHeight: number,
): string {
  if (overlay.inputMode === "herdr_send") {
    return "输入消息后 Enter 发送  Esc 取消";
  }
  if (overlay.inputMode === "herdr_blocked_reply") {
    return "输入弹窗回复后 Enter 发送  Esc 取消";
  }
  if (overlay.inputMode === "scheduler_delete_confirm") {
    return "Enter 确认删除  Esc 取消";
  }
  switch (overlay.kind) {
    case "plugins":
      return "↑↓ 选择  Space 启停  R 重载配置  Esc 关闭";
    case "mind":
      return "↑↓ 选择  Space 切换开关  S 立即整理与同步  Esc 关闭";
    case "mcp":
      return "↑↓ 选择  L 登录  O 登出  R 重连  Space 连接/断开  Esc 关闭";
    case "herdr": {
      if (overlay.herdrBlockedPrompt?.blocked) {
        const canDirect =
          overlay.herdrBlockedPrompt.complete &&
          canRenderFullBlockedPrompt(
            overlay.herdrBlockedPrompt.text,
            terminalWidth,
            terminalHeight,
          );
        return canDirect
          ? "Y 允许(y)  N 拒绝(n)  B 输入回复  G 切焦点  R 刷新  Esc 关闭"
          : "提示未完整显示 · G 切原窗口处理  R 刷新  Esc 关闭";
      }
      return "Tab 切区域  ↑↓ 选择  PgUp 更早消息  I 发消息  X 打断  G 切焦点  D 关闭  R 重连  Esc 关闭";
    }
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
): void {
  const row = new BoxRenderable(ctx, {
    id,
    backgroundColor: selected ? theme.human : theme.surface,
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
    hintLine: getOverlayHintLine(overlay, params.terminalWidth, params.terminalHeight),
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
        .map((m) => `${m.name}${m.connected ? "" : "(离线)"}`)
        .join(", ");
      body.add(
        new TextRenderable(ctx, {
          id: "ov-herdr-conn",
          content: styledLine([
            fg(ov.connected ? theme.success : theme.danger)(
              ov.connected ? `${TUI_GLYPHS.notice} 已连接` : `${TUI_GLYPHS.notice} 未连接`,
            ),
            plainChunk("  "),
            fg(theme.inkSecondary)(machineNames || "无机器"),
          ]),
          wrapMode: "word",
        }),
      );

      const split = new BoxRenderable(ctx, {
        id: "ov-herdr-split",
        flexDirection: "row",
        flexGrow: 1,
        gap: 1,
      });

      const leftPane = new BoxRenderable(ctx, {
        id: "ov-herdr-left",
        width: "42%",
        flexDirection: "column",
        border: ["right"],
        borderStyle: "single",
        borderColor: overlay.herdrFocusArea === "list" ? theme.accent : theme.hairlineSoft,
        paddingRight: 1,
      });
      if (ov.terminals.length === 0) {
        leftPane.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-none",
            content: styledLine([fg(theme.inkMuted)("暂无活跃外部助手")]),
          }),
        );
      } else {
        const overlayCols = Math.min(
          Math.max(
            TUI_LAYOUT.minOverlayColumns,
            Math.floor((params.terminalWidth * TUI_LAYOUT.overlayWidthPercent) / 100),
          ),
          Math.max(20, params.terminalWidth - 4),
        );
        const leftPaneCols = Math.floor((overlayCols - 4) * 0.42);
        const rowInnerCols = Math.max(12, leftPaneCols - 4);
        for (let i = 0; i < ov.terminals.length; i++) {
          const term = ov.terminals[i];
          if (!term) continue;
          const badge = term.managedByCurrentSession ? "*" : "";
          const shortName = formatCompactTerminalName(term.name);
          const machineTag = term.machine !== "local" ? `@${term.machine}` : "";
          const rawLabel = `${badge}${shortName}${machineTag}`;
          const maxLabelCols = Math.max(6, rowInnerCols - estimateDisplayWidth(term.status) - 3);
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
            leftPane,
            `ov-herdr-term-${i}`,
            theme,
            i === overlay.selectedIndex,
            label,
            term.status,
            stColor,
          );
        }
      }

      const rightPane = new BoxRenderable(ctx, {
        id: "ov-herdr-right",
        flexGrow: 1,
        flexDirection: "column",
        gap: 0,
      });

      if (overlay.herdrBlockedPrompt?.blocked) {
        const vp = computeBlockedPromptViewport(params.terminalWidth, params.terminalHeight);
        const wrappedLines = wrapBlockedPromptLines(
          overlay.herdrBlockedPrompt.text || "(空屏幕)",
          Math.max(12, vp.rightCols),
        );
        const fitsViewport =
          overlay.herdrBlockedPrompt.text.trim().length > 0 &&
          vp.rightCols >= 12 &&
          vp.maxLines >= 2 &&
          wrappedLines.length <= vp.maxLines;
        const visibleText =
          vp.maxLines > 0
            ? wrappedLines.slice(0, vp.maxLines).join("\n")
            : (wrappedLines[0] ?? "");
        const blockedBox = new BoxRenderable(ctx, {
          id: "ov-herdr-blocked",
          backgroundColor: theme.warningSoft,
          paddingLeft: 1,
          paddingRight: 1,
          marginBottom: 1,
          flexDirection: "column",
          flexShrink: 0,
        });
        blockedBox.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-blocked-title",
            content: styledLine([
              bold(fg(theme.warning)(`${TUI_GLYPHS.approvalBar} 等待确认 · 原文`)),
            ]),
          }),
        );
        blockedBox.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-blocked-body",
            content: styledLine([fg(theme.ink)(visibleText)]),
            wrapMode: "none",
          }),
        );
        if (!overlay.herdrBlockedPrompt.complete || !fitsViewport) {
          blockedBox.add(
            new TextRenderable(ctx, {
              id: "ov-herdr-blocked-incomplete",
              content: styledLine([
                fg(theme.warning)(
                  !overlay.herdrBlockedPrompt.complete
                    ? "当前屏幕快照不完整，请按 G 切回原窗口亲自确认"
                    : "提示内容超出当前窗口显示范围，请按 G 切回原窗口亲自确认",
                ),
              ]),
              wrapMode: "word",
            }),
          );
        }
        rightPane.add(blockedBox);
      }

      if (overlay.herdrLoading) {
        rightPane.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-loading",
            content: styledLine([fg(theme.accent)("正在读取结构化聊天记录…")]),
          }),
        );
      } else if (!overlay.herdrChat) {
        rightPane.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-pick",
            content: styledLine([fg(theme.inkMuted)("选择左侧外部助手查看结构化聊天视图")]),
          }),
        );
      } else if (!overlay.herdrChat.available) {
        rightPane.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-unavail",
            content: styledLine([
              fg(theme.warning)("请在原窗口查看（远端或暂未匹配本机对话记录），按 G 切换桌面焦点"),
            ]),
            wrapMode: "word",
          }),
        );
      } else {
        const chatLimit = overlay.herdrBlockedPrompt?.blocked ? 2 : 8;
        const recent = overlay.herdrChat.messages.slice(-chatLimit);
        if (overlay.herdrChat.hasMore) {
          rightPane.add(
            new TextRenderable(ctx, {
              id: "ov-herdr-more",
              content: styledLine([fg(theme.inkMuted)("↑ 按 PgUp 加载更早消息")]),
            }),
          );
        }
        for (let i = 0; i < recent.length; i++) {
          const msg = recent[i];
          if (!msg) continue;
          if (msg.thinking) {
            rightPane.add(
              new TextRenderable(ctx, {
                id: `ov-hc-th-${i}`,
                content: styledLine([italic(fg(theme.inkMuted)(`思考 · ${msg.thinking.slice(0, 60)}`))]),
                wrapMode: "word",
              }),
            );
          }
          for (let j = 0; j < msg.toolCalls.length; j++) {
            const tc = msg.toolCalls[j];
            if (!tc) continue;
            rightPane.add(
              new TextRenderable(ctx, {
                id: `ov-hc-tc-${i}-${j}`,
                content: styledLine([
                  fg(tc.isError ? theme.danger : theme.success)(
                    tc.isError ? TUI_GLYPHS.failure : TUI_GLYPHS.success,
                  ),
                  plainChunk(" "),
                  fg(theme.inkSecondary)(tc.name),
                  ...(tc.summary ? [plainChunk(" "), fg(theme.inkMuted)(tc.summary)] : []),
                ]),
                wrapMode: "word",
              }),
            );
          }
          if (msg.text.trim().length > 0) {
            const rolePrefix = msg.role === "user" ? "› " : "";
            const textColor = msg.role === "user" ? theme.accent : theme.ink;
            rightPane.add(
              new TextRenderable(ctx, {
                id: `ov-hc-tx-${i}`,
                content: styledLine([fg(textColor)(`${rolePrefix}${msg.text.slice(0, 240)}`)]),
                wrapMode: "word",
              }),
            );
          }
        }
      }

      if (overlay.inputMode === "herdr_send") {
        rightPane.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-input",
            content: styledLine([
              fg(theme.accent)("发往该助手: "),
              fg(theme.ink)(`${overlay.inputText}█`),
            ]),
            wrapMode: "word",
          }),
        );
      } else if (overlay.inputMode === "herdr_blocked_reply") {
        rightPane.add(
          new TextRenderable(ctx, {
            id: "ov-herdr-blocked-input",
            content: styledLine([
              fg(theme.warning)("响应弹窗: "),
              fg(theme.ink)(`${overlay.inputText}█`),
            ]),
            wrapMode: "word",
          }),
        );
      }

      split.add(leftPane);
      split.add(rightPane);
      body.add(split);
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
