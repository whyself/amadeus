import {
  bold,
  BoxRenderable,
  fg,
  MarkdownRenderable,
  ScrollBoxRenderable,
  TextRenderable,
} from "@opentui/core";
import type {
  MarkdownInlineSpan,
  MouseEvent,
  RenderContext,
  SyntaxStyle,
  TextChunk,
} from "@opentui/core";
import { computeRunningToolGlyphColor } from "../brand/logo.ts";
import { TUI_GLYPHS } from "../design/tokens.ts";
import type { TuiThemeTokens } from "../design/tokens.ts";
import type { HerdrChatEntry } from "../ports/types.ts";
import {
  canRenderFullHerdrBlockedPrompt,
  computeHerdrBlockedViewport,
  describeHerdrUnavailableReason,
  formatHerdrToolSummary,
  wrapHerdrBlockedPromptLines,
} from "../state/herdr-session.ts";
import type { HerdrSessionState } from "../state/herdr-session.ts";
import { sanitizeSingleLine, sanitizeUntrustedText } from "../state/sanitize.ts";
import type { TuiFocusLayer } from "../state/types.ts";
import {
  createHumanMessageBlock,
  createThinkingLineNode,
  plainChunk,
  styledLine,
} from "../ui/primitives.ts";

export interface HerdrSessionViewCallbacks {
  readonly onCtrlClickLink: (displayText: string, url: string) => void;
  readonly onScrollPinnedChange: (pinned: boolean) => void;
  readonly onRequestLoadOlder: () => void;
  readonly onRequestFocusWindow: () => void;
}

interface CachedEntryNode {
  readonly signature: string;
  readonly node: BoxRenderable;
}

function buildEntrySignature(entry: HerdrChatEntry, maxWidth: number): string {
  const tools = entry.toolCalls
    .map((tc) => `${tc.name}|${tc.summary ?? ""}|${tc.resultSummary ?? ""}|${tc.isError ? "1" : "0"}`)
    .join(";");
  return `${maxWidth}|${entry.role}|${entry.text}|${entry.thinking ?? ""}|${tools}`;
}

export class HerdrSessionView {
  readonly scrollBox: ScrollBoxRenderable;

  private readonly ctx: RenderContext;
  private readonly callbacks: HerdrSessionViewCallbacks;
  private syntaxStyle: SyntaxStyle;
  private activeAddress: string | null = null;
  private readonly entryNodeMap = new Map<string, CachedEntryNode>();
  private renderedOrder: string[] = [];
  private headerNoticeNode: BoxRenderable | null = null;
  private emptyOrErrorNode: BoxRenderable | null = null;
  private readonly optimisticNodes: BoxRenderable[] = [];
  private statusFooterNode: TextRenderable | null = null;
  private blockedCardNode: BoxRenderable | null = null;
  private renderedBlockedMeta: {
    readonly address: string;
    readonly terminalInstanceId: string;
    readonly turn: number;
    readonly screenFingerprint: string;
  } | null = null;

  constructor(
    ctx: RenderContext,
    theme: TuiThemeTokens,
    syntaxStyle: SyntaxStyle,
    callbacks: HerdrSessionViewCallbacks,
  ) {
    this.ctx = ctx;
    this.syntaxStyle = syntaxStyle;
    this.callbacks = callbacks;

    this.scrollBox = new ScrollBoxRenderable(this.ctx, {
      id: "tui-herdr-stream",
      visible: false,
      width: "100%",
      flexGrow: 1,
      flexShrink: 1,
      minHeight: 0,
      overflow: "hidden",
      flexDirection: "column",
      scrollY: true,
      scrollX: false,
      stickyScroll: true,
      stickyStart: "bottom",
      backgroundColor: theme.canvas,
      contentOptions: {
        flexDirection: "column",
        gap: 0,
        paddingBottom: 1,
      },
      verticalScrollbarOptions: {
        showArrows: false,
        trackOptions: {
          backgroundColor: theme.canvas,
          foregroundColor: theme.hairline,
        },
      },
      onMouseScroll: () => {
        this.syncPinnedState();
        if (this.scrollBox.scrollTop <= 0) {
          this.callbacks.onRequestLoadOlder();
        }
      },
    });
  }

  applyTheme(theme: TuiThemeTokens, syntaxStyle: SyntaxStyle): void {
    this.syntaxStyle = syntaxStyle;
    this.scrollBox.backgroundColor = theme.canvas;
    this.scrollBox.verticalScrollbarOptions = {
      showArrows: false,
      trackOptions: {
        backgroundColor: theme.canvas,
        foregroundColor: theme.hairline,
      },
    };
    this.clearAllNodes();
  }

  private syncPinnedState(): void {
    const maxScroll = Math.max(0, this.scrollBox.scrollHeight - this.scrollBox.height);
    const pinned = this.scrollBox.scrollTop >= maxScroll - 1;
    this.callbacks.onScrollPinnedChange(pinned);
  }

  scrollByPage(direction: "up" | "down"): void {
    const wasAtTop = this.scrollBox.scrollTop <= 0;
    const step = Math.max(3, Math.floor(this.scrollBox.height * 0.8));
    this.scrollBox.scrollBy(direction === "up" ? -step : step);
    this.syncPinnedState();
    if (direction === "up" && (wasAtTop || this.scrollBox.scrollTop <= 0)) {
      this.callbacks.onRequestLoadOlder();
    }
  }

  scrollToEdge(edge: "top" | "bottom"): void {
    if (edge === "top") {
      this.scrollBox.scrollTo(0);
      this.callbacks.onScrollPinnedChange(false);
      this.callbacks.onRequestLoadOlder();
    } else {
      this.scrollBox.scrollTo(Number.POSITIVE_INFINITY);
      this.callbacks.onScrollPinnedChange(true);
    }
  }

  isBlockedCardFullyVisible(expected?: {
    readonly address: string;
    readonly terminalInstanceId: string;
    readonly turn: number;
    readonly screenFingerprint: string;
  }): boolean {
    if (!this.scrollBox.visible || !this.blockedCardNode || !this.renderedBlockedMeta) {
      return false;
    }
    if (
      expected &&
      (this.renderedBlockedMeta.address !== expected.address ||
        this.renderedBlockedMeta.terminalInstanceId !== expected.terminalInstanceId ||
        this.renderedBlockedMeta.turn !== expected.turn ||
        this.renderedBlockedMeta.screenFingerprint !== expected.screenFingerprint)
    ) {
      return false;
    }
    const vpHeight = this.scrollBox.height;
    const scrollHeight = this.scrollBox.scrollHeight;
    if (vpHeight > 0 && scrollHeight > vpHeight) {
      const maxScroll = Math.max(0, scrollHeight - vpHeight);
      if (this.scrollBox.scrollTop < maxScroll - 1) {
        return false;
      }
    }
    if (vpHeight > 0 && this.blockedCardNode.height > 0 && this.blockedCardNode.height > vpHeight) {
      return false;
    }
    return true;
  }

  private detachNode(node: BoxRenderable | TextRenderable): void {
    if (node.parent) {
      node.parent.remove(node);
    }
    node.destroy();
  }

  private clearEphemeralNodes(): void {
    if (this.headerNoticeNode) {
      this.detachNode(this.headerNoticeNode);
      this.headerNoticeNode = null;
    }
    if (this.emptyOrErrorNode) {
      this.detachNode(this.emptyOrErrorNode);
      this.emptyOrErrorNode = null;
    }
    for (const node of this.optimisticNodes) {
      this.detachNode(node);
    }
    this.optimisticNodes.length = 0;
    if (this.statusFooterNode) {
      this.detachNode(this.statusFooterNode);
      this.statusFooterNode = null;
    }
    if (this.blockedCardNode) {
      this.detachNode(this.blockedCardNode);
      this.blockedCardNode = null;
    }
    this.renderedBlockedMeta = null;
  }

  private clearEntryNodes(): void {
    for (const cached of this.entryNodeMap.values()) {
      this.detachNode(cached.node);
    }
    this.entryNodeMap.clear();
    this.renderedOrder = [];
  }

  private clearAllNodes(): void {
    this.clearEphemeralNodes();
    this.clearEntryNodes();
  }

  private createMarkdownNode(
    id: string,
    theme: TuiThemeTokens,
    content: string,
    maxWidth: number,
  ): MarkdownRenderable {
    const md = new MarkdownRenderable(this.ctx, {
      id,
      content,
      syntaxStyle: this.syntaxStyle,
      fg: theme.ink,
      conceal: true,
      streaming: false,
      maxWidth,
      tableOptions: {
        style: "columns",
        borderColor: theme.hairlineSoft,
      },
      inlineHook: (spans: MarkdownInlineSpan[]) => {
        for (const span of spans) {
          if (span.link?.url) {
            span.target = JSON.stringify({ text: span.text, url: span.link.url });
          }
        }
        return spans;
      },
      onMouseDown: (event: MouseEvent) => {
        if (event.button === 0 && event.modifiers.ctrl) {
          const rawTarget = md.targetAt(event.x, event.y);
          if (rawTarget) {
            event.preventDefault();
            event.stopPropagation();
            try {
              const parsed: unknown = JSON.parse(rawTarget);
              if (
                typeof parsed === "object" &&
                parsed !== null &&
                "url" in parsed &&
                typeof (parsed as Record<string, unknown>)["url"] === "string"
              ) {
                const rec = parsed as Record<string, unknown>;
                const url = String(rec["url"]);
                const text = typeof rec["text"] === "string" ? rec["text"] : url;
                this.callbacks.onCtrlClickLink(text, url);
              }
            } catch {
              this.callbacks.onCtrlClickLink(rawTarget, rawTarget);
            }
          }
        }
      },
    });
    return md;
  }

  private createEntryNode(
    entry: HerdrChatEntry,
    theme: TuiThemeTokens,
    maxWidth: number,
  ): BoxRenderable {
    const cleanText = sanitizeUntrustedText(entry.text);
    const baseId = `herdr-msg-${entry.id}`;

    if (entry.role === "user") {
      return createHumanMessageBlock({
        ctx: this.ctx,
        id: baseId,
        theme,
        text: cleanText,
        attachmentLabels: [],
        maxWidth,
      });
    }

    const box = new BoxRenderable(this.ctx, {
      id: baseId,
      maxWidth,
      flexDirection: "column",
      gap: 0,
    });

    if (entry.role === "system") {
      if (cleanText.trim().length > 0) {
        box.add(
          new TextRenderable(this.ctx, {
            id: `${baseId}-sys`,
            content: styledLine([
              fg(theme.inkMuted)(`· ${sanitizeSingleLine(cleanText, 160)}`),
            ]),
            wrapMode: "word",
          }),
        );
      }
      return box;
    }

    if (entry.thinking && entry.thinking.trim().length > 0) {
      box.add(
        createThinkingLineNode(
          this.ctx,
          `${baseId}-th`,
          theme,
          `思考 · ${sanitizeSingleLine(entry.thinking, 120)}`,
        ),
      );
    }

    for (let i = 0; i < entry.toolCalls.length; i++) {
      const tc = entry.toolCalls[i];
      if (!tc) continue;
      const formatted = formatHerdrToolSummary(tc);
      const glyph = tc.isError ? TUI_GLYPHS.failure : TUI_GLYPHS.success;
      const glyphColor = tc.isError ? theme.danger : theme.success;
      const chunks: TextChunk[] = [
        fg(glyphColor)(glyph),
        plainChunk(" "),
        fg(theme.inkSecondary)(formatted.name),
      ];
      if (formatted.detail) {
        chunks.push(plainChunk("  "), fg(theme.inkMuted)(formatted.detail));
      }
      box.add(
        new TextRenderable(this.ctx, {
          id: `${baseId}-tc-${i}`,
          content: styledLine(chunks),
          wrapMode: "word",
        }),
      );
      if (tc.isError && formatted.errorLine) {
        box.add(
          new TextRenderable(this.ctx, {
            id: `${baseId}-tc-err-${i}`,
            content: styledLine([plainChunk("  "), fg(theme.danger)(formatted.errorLine)]),
            wrapMode: "word",
          }),
        );
      }
    }

    if (cleanText.trim().length > 0) {
      const md = this.createMarkdownNode(`${baseId}-md`, theme, cleanText, maxWidth);
      if (entry.thinking || entry.toolCalls.length > 0) {
        md.marginTop = 1;
      }
      box.add(md);
    }

    return box;
  }

  private createBlockedCardNode(params: {
    readonly session: HerdrSessionState;
    readonly focusLayer: TuiFocusLayer;
    readonly theme: TuiThemeTokens;
    readonly maxWidth: number;
    readonly terminalWidth: number;
    readonly terminalHeight: number;
  }): BoxRenderable | null {
    const prompt = params.session.blockedPrompt;
    if (!prompt || !prompt.blocked) return null;

    const { theme, maxWidth } = params;
    const viewport = computeHerdrBlockedViewport(params.terminalWidth, params.terminalHeight);
    const rawText = sanitizeUntrustedText(prompt.text);
    const wrappedLines = wrapHerdrBlockedPromptLines(
      rawText.trim().length > 0 ? rawText : "(空屏幕)",
      Math.max(12, viewport.textCols),
    );
    const fitsViewport = canRenderFullHerdrBlockedPrompt(
      rawText,
      params.terminalWidth,
      params.terminalHeight,
    );
    const visibleLines =
      viewport.maxLines > 0
        ? wrappedLines.slice(0, viewport.maxLines)
        : [wrappedLines[0] ?? "(空屏幕)"];

    const card = new BoxRenderable(this.ctx, {
      id: "herdr-blocked-card",
      backgroundColor: theme.warningSoft,
      paddingLeft: 1,
      paddingRight: 1,
      marginTop: 1,
      maxWidth,
      flexDirection: "column",
    });

    const bar = fg(theme.warning)(TUI_GLYPHS.approvalBar);
    const focusTag =
      params.focusLayer === "herdr_blocked" || params.focusLayer === "herdr_blocked_reply"
        ? " · 已聚焦"
        : " · 按 Tab 聚焦";
    card.add(
      new TextRenderable(this.ctx, {
        id: "herdr-blocked-head",
        content: styledLine([
          bar,
          plainChunk(" "),
          bold(fg(theme.warning)(`需要确认 · ${params.session.name} · 当前可见屏原文${focusTag}`)),
        ]),
        wrapMode: "word",
      }),
    );

    for (let i = 0; i < visibleLines.length; i++) {
      card.add(
        new TextRenderable(this.ctx, {
          id: `herdr-blocked-line-${i}`,
          content: styledLine([bar, plainChunk(" "), fg(theme.ink)(visibleLines[i] ?? "")]),
          wrapMode: "none",
        }),
      );
    }

    if (!prompt.complete || !fitsViewport) {
      const warnMsg = !prompt.complete
        ? "当前屏幕快照不完整，已禁用快捷发送，请按 G 切回原窗口亲自确认"
        : "提示内容超出当前窗口显示范围，已禁用快捷发送，请按 G 切回原窗口亲自确认";
      card.add(
        new TextRenderable(this.ctx, {
          id: "herdr-blocked-warn",
          content: styledLine([bar, plainChunk(" "), bold(fg(theme.warning)(warnMsg))]),
          wrapMode: "word",
        }),
      );
      card.add(
        new TextRenderable(this.ctx, {
          id: "herdr-blocked-hints",
          content: styledLine([
            bar,
            plainChunk(" "),
            fg(theme.inkSecondary)("G 切原窗口亲自确认  R 刷新  Tab 切输入框  Esc 返回主会话"),
          ]),
          wrapMode: "word",
        }),
      );
      return card;
    }

    if (params.focusLayer === "herdr_blocked_reply") {
      card.add(
        new TextRenderable(this.ctx, {
          id: "herdr-blocked-reply-input",
          content: styledLine([
            bar,
            plainChunk(" "),
            fg(theme.warning)("回复弹窗: "),
            fg(theme.ink)(`${params.session.blockedReplyDraft}█`),
            plainChunk("  "),
            fg(theme.inkMuted)("Enter 发送  Esc 返回"),
          ]),
          wrapMode: "word",
        }),
      );
      return card;
    }

    card.add(
      new TextRenderable(this.ctx, {
        id: "herdr-blocked-hints",
        content: styledLine([
          bar,
          plainChunk(" "),
          fg(theme.inkSecondary)(
            "Y 允许(y)  N 拒绝(n)  1-9 选项  B 输入回复  G 切原窗口  R 刷新  Tab 切输入框",
          ),
        ]),
        wrapMode: "word",
      }),
    );
    return card;
  }

  renderSession(params: {
    readonly session: HerdrSessionState;
    readonly focusLayer: TuiFocusLayer;
    readonly theme: TuiThemeTokens;
    readonly elapsedMs: number;
    readonly reducedMotion: boolean;
    readonly maxWidth: number;
    readonly terminalWidth: number;
    readonly terminalHeight: number;
  }): void {
    const { session, theme, maxWidth } = params;
    const prevScrollTop = this.scrollBox.scrollTop;
    const prevScrollHeight = this.scrollBox.scrollHeight;
    const switchedTarget = this.activeAddress !== session.queueKey;
    if (switchedTarget) {
      this.clearAllNodes();
      this.activeAddress = session.queueKey;
    } else {
      this.clearEphemeralNodes();
    }

    const prevCount = this.renderedOrder.length;
    const prevIds = new Set(this.renderedOrder);
    const nextIds = new Set(session.messages.map((m) => m.id));

    let orderAligned = session.chatAvailable && this.renderedOrder.length <= session.messages.length;
    if (orderAligned) {
      for (const id of this.renderedOrder) {
        if (!nextIds.has(id)) {
          orderAligned = false;
          break;
        }
      }
    }
    if (orderAligned) {
      for (let i = 0; i < this.renderedOrder.length; i++) {
        const entry = session.messages[i];
        if (!entry || entry.id !== this.renderedOrder[i]) {
          orderAligned = false;
          break;
        }
        const existing = this.entryNodeMap.get(entry.id);
        if (existing && existing.signature !== buildEntrySignature(entry, maxWidth)) {
          orderAligned = false;
          break;
        }
      }
    }

    const hasTopHeader = session.chatAvailable && (session.hasMore || session.loadingOlder);
    if (!orderAligned || hasTopHeader) {
      this.clearEntryNodes();
    }

    if (hasTopHeader) {
      const box = new BoxRenderable(this.ctx, {
        id: "herdr-load-older-box",
        maxWidth,
        marginBottom: 1,
        flexDirection: "column",
      });
      box.add(
        new TextRenderable(this.ctx, {
          id: "herdr-load-older-text",
          content: styledLine([
            fg(session.loadingOlder ? theme.accent : theme.inkMuted)(
              session.loadingOlder
                ? `${TUI_GLYPHS.running} 正在加载更早消息…`
                : "↑ 滑到顶部 / 按 Ctrl+P 或点击此处加载更早消息",
            ),
          ]),
          onMouseDown: (event: MouseEvent) => {
            if (event.button === 0 && !session.loadingOlder) {
              event.preventDefault();
              this.callbacks.onRequestLoadOlder();
            }
          },
        }),
      );
      this.headerNoticeNode = box;
      this.scrollBox.add(box);
    }

    if (session.loading && session.messages.length === 0) {
      const loadingBox = new BoxRenderable(this.ctx, {
        id: "herdr-loading-box",
        maxWidth,
        flexDirection: "column",
      });
      loadingBox.add(
        new TextRenderable(this.ctx, {
          id: "herdr-loading-text",
          content: styledLine([
            fg(computeRunningToolGlyphColor(theme, params.elapsedMs, params.reducedMotion))(
              TUI_GLYPHS.running,
            ),
            plainChunk(" "),
            fg(theme.inkSecondary)(`正在读取 ${session.name} 的对话记录…`),
          ]),
        }),
      );
      this.emptyOrErrorNode = loadingBox;
      this.scrollBox.add(loadingBox);
    } else if (!session.chatAvailable) {
      const unavailBox = new BoxRenderable(this.ctx, {
        id: "herdr-unavail-box",
        backgroundColor: theme.surface,
        paddingLeft: 1,
        paddingRight: 1,
        maxWidth,
        flexDirection: "column",
        gap: 0,
      });
      unavailBox.add(
        new TextRenderable(this.ctx, {
          id: "herdr-unavail-title",
          content: styledLine([
            bold(fg(theme.warning)(`${TUI_GLYPHS.notice} 无法在本机加载结构化对话记录`)),
          ]),
        }),
      );
      unavailBox.add(
        new TextRenderable(this.ctx, {
          id: "herdr-unavail-reason",
          content: styledLine([
            fg(theme.inkSecondary)(describeHerdrUnavailableReason(session.unavailableReason)),
          ]),
          wrapMode: "word",
        }),
      );
      unavailBox.add(
        new TextRenderable(this.ctx, {
          id: "herdr-unavail-action",
          content: styledLine([
            fg(theme.accent)("按 Alt+G / 输入 /focus 或点击此处切回原窗口查看"),
            fg(theme.inkMuted)(
              session.status === "working" && !session.exited
                ? " · Esc 打断 · Alt+B 返回主会话"
                : " · Esc 返回主会话",
            ),
          ]),
          wrapMode: "word",
          onMouseDown: (event: MouseEvent) => {
            if (event.button === 0) {
              event.preventDefault();
              this.callbacks.onRequestFocusWindow();
            }
          },
        }),
      );
      this.emptyOrErrorNode = unavailBox;
      this.scrollBox.add(unavailBox);
    } else if (session.messages.length === 0 && session.optimisticMessages.length === 0) {
      const emptyBox = new BoxRenderable(this.ctx, {
        id: "herdr-empty-box",
        maxWidth,
        flexDirection: "column",
      });
      emptyBox.add(
        new TextRenderable(this.ctx, {
          id: "herdr-empty-text",
          content: styledLine([
            fg(theme.inkMuted)(`暂无消息记录 · 直接在下方输入向 ${session.name} 发送消息`),
          ]),
          wrapMode: "word",
        }),
      );
      this.emptyOrErrorNode = emptyBox;
      this.scrollBox.add(emptyBox);
    } else {
      for (let i = 0; i < session.messages.length; i++) {
        const entry = session.messages[i];
        if (!entry) continue;
        const topGap = i === 0 ? 0 : 1;
        const signature = buildEntrySignature(entry, maxWidth);
        const existing = this.entryNodeMap.get(entry.id);
        if (existing && existing.signature === signature) {
          if (existing.node.marginTop !== topGap) {
            existing.node.marginTop = topGap;
          }
          continue;
        }
        if (existing) {
          this.detachNode(existing.node);
          this.entryNodeMap.delete(entry.id);
        }
        const node = this.createEntryNode(entry, theme, maxWidth);
        node.marginTop = topGap;
        this.entryNodeMap.set(entry.id, { signature, node });
        this.scrollBox.add(node);
      }
      this.renderedOrder = session.messages.map((m) => m.id);
    }

    for (let i = 0; i < session.optimisticMessages.length; i++) {
      const opt = session.optimisticMessages[i];
      if (!opt) continue;
      const node = createHumanMessageBlock({
        ctx: this.ctx,
        id: `herdr-opt-${opt.id}`,
        theme,
        text: sanitizeUntrustedText(opt.text),
        attachmentLabels: [],
        maxWidth,
      });
      node.marginTop = 1;
      this.optimisticNodes.push(node);
      this.scrollBox.add(node);
    }

    if (session.exited) {
      this.statusFooterNode = new TextRenderable(this.ctx, {
        id: "herdr-exited-note",
        marginTop: 1,
        content: styledLine([
          fg(theme.danger)(`${TUI_GLYPHS.failure} 该外部助手已退出 · 按 Esc 返回 Amadeus 主会话`),
        ]),
        wrapMode: "word",
      });
      this.scrollBox.add(this.statusFooterNode);
    } else if (session.errorLine) {
      this.statusFooterNode = new TextRenderable(this.ctx, {
        id: "herdr-error-note",
        marginTop: 1,
        content: styledLine([
          fg(theme.danger)(`${TUI_GLYPHS.failure} ${sanitizeSingleLine(session.errorLine, 140)}`),
        ]),
        wrapMode: "word",
      });
      this.scrollBox.add(this.statusFooterNode);
    } else if (session.status === "working") {
      this.statusFooterNode = new TextRenderable(this.ctx, {
        id: "herdr-working-note",
        marginTop: 1,
        content: styledLine([
          fg(computeRunningToolGlyphColor(theme, params.elapsedMs, params.reducedMotion))(
            TUI_GLYPHS.running,
          ),
          plainChunk(" "),
          fg(theme.inkMuted)(`${session.name} 正在运行中…（Enter 排队 · Ctrl+Enter/Ctrl+G 立即打断发送 · Esc 打断）`),
        ]),
        wrapMode: "word",
      });
      this.scrollBox.add(this.statusFooterNode);
    }

    this.blockedCardNode = this.createBlockedCardNode({
      session,
      focusLayer: params.focusLayer,
      theme,
      maxWidth,
      terminalWidth: params.terminalWidth,
      terminalHeight: params.terminalHeight,
    });
    if (this.blockedCardNode && session.blockedPrompt?.blocked) {
      this.renderedBlockedMeta = {
        address: session.blockedPrompt.address,
        terminalInstanceId: session.blockedPrompt.terminalInstanceId,
        turn: session.blockedPrompt.turn,
        screenFingerprint: session.blockedPrompt.screenFingerprint,
      };
      this.scrollBox.add(this.blockedCardNode);
    }

    const prependedOlder =
      !switchedTarget &&
      prevCount > 0 &&
      session.messages.length > prevCount &&
      !prevIds.has(session.messages[0]?.id ?? "");

    if (prependedOlder) {
      const heightDelta = Math.max(0, this.scrollBox.scrollHeight - prevScrollHeight);
      if (heightDelta > 0) {
        this.scrollBox.scrollTo(Math.max(0, prevScrollTop + heightDelta));
      }
    } else if (session.scrollPinnedBottom) {
      this.scrollBox.scrollTo(Number.POSITIVE_INFINITY);
    }
  }

  destroy(): void {
    this.clearAllNodes();
  }
}
