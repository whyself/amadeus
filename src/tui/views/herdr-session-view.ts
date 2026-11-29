import {
  bold,
  BoxRenderable,
  fg,
  MarkdownRenderable,
  ScrollBoxRenderable,
  TextRenderable,
} from "@opentui/core";
import type {
  MouseEvent,
  RenderContext,
  SyntaxStyle,
} from "@opentui/core";
import {
  computeSpinnerGlyph,
  renderThinkingLineStyledText,
} from "../design/animation.ts";
import { TUI_GLYPHS } from "../design/tokens.ts";
import type { TuiThemeTokens } from "../design/tokens.ts";
import {
  canRenderFullHerdrBlockedPrompt,
  computeHerdrBlockedViewport,
  describeHerdrUnavailableReason,
  projectHerdrMessagesToTuiItems,
  wrapHerdrBlockedPromptLines,
} from "../state/herdr-session.ts";
import type { HerdrSessionState } from "../state/herdr-session.ts";
import { sanitizeSingleLine, sanitizeUntrustedText } from "../state/sanitize.ts";
import type { TuiFocusLayer } from "../state/types.ts";
import {
  buildRenderableMessageBlocks,
  buildToolGroupSignature,
  buildToolGroupStructureSignature,
  createHumanMessageBlock,
  createStreamMarkdownNode,
  createThinkingDetailBlock,
  createThinkingLineNode,
  createToolGroupBlock,
  plainChunk,
  styledLine,
  updateTextNodeChunksIfChanged,
  updateToolGroupBlock,
} from "../ui/primitives.ts";
import type { RenderableMessageBlock, TuiHoveredLink } from "../ui/primitives.ts";

export interface HerdrSessionViewCallbacks {
  readonly onCtrlClickLink: (displayText: string, url: string) => void;
  readonly onHoverLinkChange?: (link: TuiHoveredLink | null, ctrlActive?: boolean) => void;
  readonly onScrollPinnedChange: (pinned: boolean) => void;
  readonly onRequestLoadOlder: () => void;
  readonly onRequestFocusWindow: () => void;
}

interface CachedBlockEntry {
  readonly kind: RenderableMessageBlock["kind"];
  readonly node: BoxRenderable | MarkdownRenderable;
  signature: string;
  toolStructureSignature?: string;
}

function buildBlockSignature(
  block: RenderableMessageBlock,
  themeId: string,
  toolDetailsExpanded: boolean,
  spinnerGlyph: string,
  maxWidth: number,
): string {
  switch (block.kind) {
    case "human":
      return `human|${themeId}|${maxWidth}|${block.text}|${block.attachmentLabels.join("\u001f")}`;
    case "thinking":
      return `thinking|${themeId}|${maxWidth}|${block.content}`;
    case "assistant":
      return `assistant|${themeId}|${maxWidth}|${block.content}`;
    case "tool_group":
      return `tool_group|${themeId}|${buildToolGroupSignature(block.items, toolDetailsExpanded, spinnerGlyph, maxWidth)}`;
    case "compaction":
      return `compaction|${themeId}|${maxWidth}|${block.summary}`;
    case "trigger":
    case "notice":
    case "mind_sync":
    case "error":
      return `${block.kind}|${themeId}|${block.id}|${maxWidth}`;
  }
}

export class HerdrSessionView {
  readonly scrollBox: ScrollBoxRenderable;

  private readonly ctx: RenderContext;
  private readonly callbacks: HerdrSessionViewCallbacks;
  private syntaxStyle: SyntaxStyle;
  private activeAddress: string | null = null;
  private lastToolDetailsExpanded = false;
  private lastProseWidth = 0;
  private readonly blockNodeMap = new Map<string, CachedBlockEntry>();
  private renderedOrder: string[] = [];
  private pendingAnchorRelease: (() => void) | null = null;
  private headerNoticeNode: BoxRenderable | null = null;
  private headerNoticeTextNode: TextRenderable | null = null;
  private headerLoadingOlder = false;
  private lastHeaderNoticeSig = "";
  private emptyOrErrorNode: BoxRenderable | null = null;
  private lastEmptyOrErrorSig = "";
  private statusFooterNode: TextRenderable | null = null;
  private lastStatusFooterSignature = "";
  private blockedCardNode: BoxRenderable | null = null;
  private lastBlockedCardSig = "";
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
      onMouseScroll: (event: MouseEvent) => {
        this.callbacks.onHoverLinkChange?.(null);
        const isScrollUp = event.scroll?.direction === "up";
        queueMicrotask(() => {
          if (!this.scrollBox.visible) return;
          this.syncPinnedState();
          if (isScrollUp && this.scrollBox.scrollTop <= 1) {
            this.callbacks.onRequestLoadOlder();
          }
        });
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
    const wasAtTop = this.scrollBox.scrollTop <= 1;
    const step = Math.max(3, Math.floor(this.scrollBox.height * 0.8));
    this.scrollBox.scrollBy(direction === "up" ? -step : step);
    this.syncPinnedState();
    if (direction === "up" && (wasAtTop || this.scrollBox.scrollTop <= 1)) {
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

  private releasePendingAnchor(): void {
    if (this.pendingAnchorRelease) {
      const release = this.pendingAnchorRelease;
      this.pendingAnchorRelease = null;
      release();
    }
  }

  private detachNode(node: BoxRenderable | MarkdownRenderable | TextRenderable): void {
    if (node.parent) {
      node.parent.remove(node);
    }
    node.destroyRecursively();
  }

  private removeHeaderNoticeNode(): void {
    if (this.headerNoticeNode) {
      this.detachNode(this.headerNoticeNode);
      this.headerNoticeNode = null;
      this.headerNoticeTextNode = null;
      this.headerLoadingOlder = false;
      this.lastHeaderNoticeSig = "";
    }
  }

  private removeEmptyOrErrorNode(): void {
    if (this.emptyOrErrorNode) {
      this.detachNode(this.emptyOrErrorNode);
      this.emptyOrErrorNode = null;
      this.lastEmptyOrErrorSig = "";
    }
  }

  private removeStatusFooterNode(): void {
    if (this.statusFooterNode) {
      this.detachNode(this.statusFooterNode);
      this.statusFooterNode = null;
      this.lastStatusFooterSignature = "";
    }
  }

  private removeBlockedCardNode(): void {
    if (this.blockedCardNode) {
      this.detachNode(this.blockedCardNode);
      this.blockedCardNode = null;
      this.lastBlockedCardSig = "";
    }
    this.renderedBlockedMeta = null;
  }

  private clearEphemeralNodes(): void {
    this.removeHeaderNoticeNode();
    this.removeEmptyOrErrorNode();
    this.removeStatusFooterNode();
    this.removeBlockedCardNode();
  }

  private clearBlockNodes(): void {
    this.releasePendingAnchor();
    for (const cached of this.blockNodeMap.values()) {
      this.detachNode(cached.node);
    }
    this.blockNodeMap.clear();
    this.renderedOrder = [];
  }

  private clearAllNodes(): void {
    this.callbacks.onHoverLinkChange?.(null);
    this.clearEphemeralNodes();
    this.clearBlockNodes();
  }

  private createBlockNode(
    block: RenderableMessageBlock,
    theme: TuiThemeTokens,
    toolDetailsExpanded: boolean,
    spinnerGlyph: string,
    maxWidth: number,
  ): BoxRenderable | MarkdownRenderable {
    switch (block.kind) {
      case "human":
        return createHumanMessageBlock({
          ctx: this.ctx,
          id: block.id,
          theme,
          text: block.text,
          attachmentLabels: block.attachmentLabels,
          maxWidth,
        });

      case "thinking":
        return createThinkingDetailBlock({
          ctx: this.ctx,
          id: block.id,
          theme,
          content: block.content,
          maxWidth,
        });

      case "assistant":
        return createStreamMarkdownNode({
          ctx: this.ctx,
          id: block.id,
          theme,
          syntaxStyle: this.syntaxStyle,
          content: block.content,
          streaming: block.streaming,
          maxWidth,
          onCtrlClickLink: this.callbacks.onCtrlClickLink,
          ...(this.callbacks.onHoverLinkChange
            ? { onHoverLinkChange: this.callbacks.onHoverLinkChange }
            : {}),
        });

      case "tool_group":
        return createToolGroupBlock({
          ctx: this.ctx,
          id: block.id,
          theme,
          items: block.items,
          expanded: toolDetailsExpanded,
          spinnerGlyph,
          maxWidth,
          onCtrlClickLink: this.callbacks.onCtrlClickLink,
          ...(this.callbacks.onHoverLinkChange
            ? { onHoverLinkChange: this.callbacks.onHoverLinkChange }
            : {}),
        });

      case "compaction":
      case "trigger":
      case "notice":
      case "mind_sync":
      case "error": {
        const box = new BoxRenderable(this.ctx, {
          id: block.id,
          maxWidth,
          flexDirection: "column",
        });
        const summary = block.kind === "compaction" ? block.summary : "";
        if (summary.length > 0) {
          box.add(
            new TextRenderable(this.ctx, {
              id: `${block.id}-c`,
              content: styledLine([fg(theme.inkMuted)(`· ${summary}`)]),
              wrapMode: "word",
            }),
          );
        }
        return box;
      }
    }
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

  private getWorkingStatusSignature(
    session: HerdrSessionState,
    themeId: string,
    elapsedMs: number,
    reducedMotion: boolean,
    maxWidth: number,
  ): string {
    const animStep = reducedMotion ? 0 : Math.floor(Math.max(0, elapsedMs) / 70);
    return `working|${themeId}|${session.name}|${animStep}|${maxWidth}`;
  }

  private buildWorkingStatusContent(
    session: HerdrSessionState,
    theme: TuiThemeTokens,
    elapsedMs: number,
    reducedMotion: boolean,
    maxWidth: number,
  ): ReturnType<typeof renderThinkingLineStyledText> {
    return renderThinkingLineStyledText({
      theme,
      label: `${session.name} 运行中`,
      summary: null,
      elapsedMs,
      durationSec: null,
      reducedMotion,
      maxWidth,
    });
  }

  renderAnimationTick(params: {
    readonly session: HerdrSessionState;
    readonly theme: TuiThemeTokens;
    readonly elapsedMs: number;
    readonly reducedMotion: boolean;
    readonly maxWidth: number;
  }): void {
    const { session, theme, elapsedMs, reducedMotion, maxWidth } = params;
    if (!this.scrollBox.visible || session.exited || session.errorLine || session.status !== "working") {
      return;
    }
    if (!this.statusFooterNode || this.statusFooterNode.id !== "herdr-working-note") {
      return;
    }
    const nextSig = this.getWorkingStatusSignature(
      session,
      theme.id,
      elapsedMs,
      reducedMotion,
      maxWidth,
    );
    if (this.lastStatusFooterSignature !== nextSig) {
      this.statusFooterNode.content = this.buildWorkingStatusContent(
        session,
        theme,
        elapsedMs,
        reducedMotion,
        maxWidth,
      );
      this.lastStatusFooterSignature = nextSig;
    }
  }

  renderSession(params: {
    readonly session: HerdrSessionState;
    readonly focusLayer: TuiFocusLayer;
    readonly theme: TuiThemeTokens;
    readonly elapsedMs: number;
    readonly reducedMotion: boolean;
    readonly toolDetailsExpanded: boolean;
    readonly maxWidth: number;
    readonly terminalWidth: number;
    readonly terminalHeight: number;
  }): void {
    const { session, theme, maxWidth, toolDetailsExpanded, elapsedMs, reducedMotion } = params;
    const switchedTarget = this.activeAddress !== session.queueKey;
    const toggledToolDetails = !switchedTarget && this.lastToolDetailsExpanded !== toolDetailsExpanded;
    this.lastToolDetailsExpanded = toolDetailsExpanded;

    if (switchedTarget) {
      this.clearAllNodes();
      this.activeAddress = session.queueKey;
    } else if (toggledToolDetails) {
      this.callbacks.onHoverLinkChange?.(null);
    }

    if (maxWidth !== this.lastProseWidth) {
      this.lastProseWidth = maxWidth;
      for (const entry of this.blockNodeMap.values()) {
        entry.node.maxWidth = maxWidth;
      }
    }

    const spinnerGlyph = computeSpinnerGlyph(elapsedMs, reducedMotion);
    const hasTopHeader = session.chatAvailable && (session.hasMore || session.loadingOlder);

    const standardItems = session.chatAvailable
      ? projectHerdrMessagesToTuiItems(session.messages, session.optimisticMessages)
      : projectHerdrMessagesToTuiItems([], session.optimisticMessages);
    const blocks = buildRenderableMessageBlocks(standardItems, toolDetailsExpanded);
    const prevBlockCount = this.renderedOrder.length;
    let blocksMutated = switchedTarget || prevBlockCount !== blocks.length;
    let ephemeralMutated = false;

    const nextIds = new Set(blocks.map((b) => b.id));
    const survivingRenderedOrder: string[] = [];
    for (const id of this.renderedOrder) {
      if (nextIds.has(id)) {
        survivingRenderedOrder.push(id);
      }
    }

    const prevFirstId = survivingRenderedOrder[0];
    const prependOffset =
      prevFirstId !== undefined ? blocks.findIndex((b) => b.id === prevFirstId) : 0;

    let orderAligned = !switchedTarget && session.chatAvailable;
    if (orderAligned) {
      let searchIdx = 0;
      for (const id of survivingRenderedOrder) {
        let foundAt = -1;
        for (let j = searchIdx; j < blocks.length; j++) {
          if (blocks[j]?.id === id) {
            foundAt = j;
            break;
          }
        }
        if (foundAt === -1) {
          orderAligned = false;
          break;
        }
        searchIdx = foundAt + 1;
      }
    }

    let viewportAnchorNode: BoxRenderable | MarkdownRenderable | undefined;
    if (orderAligned && this.pendingAnchorRelease === null) {
      if (prependOffset > 0 && prevFirstId !== undefined) {
        viewportAnchorNode = this.blockNodeMap.get(prevFirstId)?.node;
      } else if (
        toggledToolDetails &&
        !session.scrollPinnedBottom &&
        survivingRenderedOrder.length > 0
      ) {
        const viewportTop = this.scrollBox.y;
        const visibleId =
          survivingRenderedOrder.find((id) => {
            const node = this.blockNodeMap.get(id)?.node;
            return node !== undefined && node.y + Math.max(1, node.height) > viewportTop;
          }) ?? survivingRenderedOrder[0];
        if (visibleId !== undefined) {
          viewportAnchorNode = this.blockNodeMap.get(visibleId)?.node;
        }
      }
    }

    if (viewportAnchorNode) {
      const release = this.scrollBox.anchor(viewportAnchorNode);
      this.pendingAnchorRelease = release;
      this.scrollBox.afterLayout(() => {
        if (this.pendingAnchorRelease === release) {
          this.pendingAnchorRelease = null;
          release();
          this.syncPinnedState();
        }
      });
    }

    if (!orderAligned) {
      this.clearBlockNodes();
      blocksMutated = true;
    } else {
      for (const id of this.renderedOrder) {
        if (!nextIds.has(id)) {
          const entry = this.blockNodeMap.get(id);
          if (entry) {
            this.detachNode(entry.node);
            this.blockNodeMap.delete(id);
            blocksMutated = true;
          }
        }
      }
    }

    if (hasTopHeader) {
      this.headerLoadingOlder = session.loadingOlder;
      const headerLabel = session.loadingOlder
        ? `${spinnerGlyph} 正在加载更早消息…`
        : "↑ 滑到顶部 / 按 Ctrl+P 或点击此处加载更早消息";
      const headerSig = `${theme.id}|${maxWidth}|${session.loadingOlder ? "1" : "0"}|${headerLabel}`;
      if (this.headerNoticeNode && this.headerNoticeTextNode) {
        if (this.headerNoticeNode.maxWidth !== maxWidth) {
          this.headerNoticeNode.maxWidth = maxWidth;
        }
        if (this.lastHeaderNoticeSig !== headerSig) {
          updateTextNodeChunksIfChanged(this.headerNoticeTextNode, [
            fg(session.loadingOlder ? theme.accent : theme.inkMuted)(headerLabel),
          ]);
          this.lastHeaderNoticeSig = headerSig;
        }
      } else {
        const box = new BoxRenderable(this.ctx, {
          id: "herdr-load-older-box",
          maxWidth,
          marginBottom: 1,
          flexDirection: "column",
        });
        const textNode = new TextRenderable(this.ctx, {
          id: "herdr-load-older-text",
          content: styledLine([
            fg(session.loadingOlder ? theme.accent : theme.inkMuted)(headerLabel),
          ]),
          onMouseDown: (event: MouseEvent) => {
            if (event.button === 0 && !this.headerLoadingOlder) {
              event.preventDefault();
              this.callbacks.onRequestLoadOlder();
            }
          },
        });
        box.add(textNode);
        this.headerNoticeNode = box;
        this.headerNoticeTextNode = textNode;
        this.lastHeaderNoticeSig = headerSig;
        const firstChild = this.scrollBox.getChildren()[0];
        if (firstChild) {
          this.scrollBox.insertBefore(box, firstChild);
        } else {
          this.scrollBox.add(box);
        }
        ephemeralMutated = true;
      }
    } else if (this.headerNoticeNode) {
      this.removeHeaderNoticeNode();
      ephemeralMutated = true;
    }

    const showLoadingEmpty = session.loading && session.messages.length === 0;
    const showUnavailable = !showLoadingEmpty && !session.chatAvailable;
    const showEmpty =
      !showLoadingEmpty &&
      session.chatAvailable &&
      session.messages.length === 0 &&
      session.optimisticMessages.length === 0;

    if (showLoadingEmpty) {
      this.clearBlockNodes();
      const animStep = reducedMotion ? 0 : Math.floor(Math.max(0, elapsedMs) / 70);
      const loadingSig = `loading|${theme.id}|${maxWidth}|${session.name}|${animStep}`;
      const loadingContent = renderThinkingLineStyledText({
        theme,
        label: `正在读取 ${session.name} 的对话记录`,
        summary: null,
        elapsedMs,
        durationSec: null,
        reducedMotion,
        maxWidth,
      });
      if (this.emptyOrErrorNode && this.emptyOrErrorNode.id === "herdr-loading-box") {
        if (this.emptyOrErrorNode.maxWidth !== maxWidth) {
          this.emptyOrErrorNode.maxWidth = maxWidth;
        }
        if (this.lastEmptyOrErrorSig !== loadingSig) {
          const textNode = this.emptyOrErrorNode
            .getChildren()
            .find((child) => child.id === "herdr-loading-text");
          if (textNode instanceof TextRenderable) {
            textNode.content = loadingContent;
          }
          this.lastEmptyOrErrorSig = loadingSig;
        }
      } else {
        this.removeEmptyOrErrorNode();
        const loadingBox = new BoxRenderable(this.ctx, {
          id: "herdr-loading-box",
          maxWidth,
          flexDirection: "column",
        });
        loadingBox.add(
          createThinkingLineNode(this.ctx, "herdr-loading-text", theme, loadingContent, "none"),
        );
        this.emptyOrErrorNode = loadingBox;
        this.lastEmptyOrErrorSig = loadingSig;
        const anchor = this.statusFooterNode ?? this.blockedCardNode;
        if (anchor) {
          this.scrollBox.insertBefore(loadingBox, anchor);
        } else {
          this.scrollBox.add(loadingBox);
        }
        ephemeralMutated = true;
      }
    } else if (showUnavailable) {
      this.clearBlockNodes();
      const unavailSig = `unavail|${theme.id}|${maxWidth}|${session.unavailableReason ?? ""}|${session.status}|${session.exited ? "1" : "0"}`;
      if (!this.emptyOrErrorNode || this.lastEmptyOrErrorSig !== unavailSig) {
        this.removeEmptyOrErrorNode();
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
              bold(fg(theme.warning)(`${TUI_GLYPHS.notice} 无法加载结构化对话记录`)),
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
        this.lastEmptyOrErrorSig = unavailSig;
        const firstBlock = this.renderedOrder[0]
          ? this.blockNodeMap.get(this.renderedOrder[0])?.node ?? null
          : null;
        const anchor = firstBlock ?? this.statusFooterNode ?? this.blockedCardNode;
        if (anchor) {
          this.scrollBox.insertBefore(unavailBox, anchor);
        } else {
          this.scrollBox.add(unavailBox);
        }
        ephemeralMutated = true;
      }
    } else if (showEmpty) {
      this.clearBlockNodes();
      const emptySig = `empty|${theme.id}|${maxWidth}|${session.name}`;
      if (!this.emptyOrErrorNode || this.lastEmptyOrErrorSig !== emptySig) {
        this.removeEmptyOrErrorNode();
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
        this.lastEmptyOrErrorSig = emptySig;
        const anchor = this.statusFooterNode ?? this.blockedCardNode;
        if (anchor) {
          this.scrollBox.insertBefore(emptyBox, anchor);
        } else {
          this.scrollBox.add(emptyBox);
        }
        ephemeralMutated = true;
      }
    } else if (this.emptyOrErrorNode) {
      this.removeEmptyOrErrorNode();
      ephemeralMutated = true;
    }

    if (!showLoadingEmpty && !showEmpty && blocks.length > 0) {
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        if (!block) continue;
        const topGap = i === 0 && !showUnavailable ? 0 : 1;
        const signature = buildBlockSignature(
          block,
          theme.id,
          toolDetailsExpanded,
          spinnerGlyph,
          maxWidth,
        );
        const existing = this.blockNodeMap.get(block.id);

        if (existing && existing.kind === block.kind) {
          if (existing.node.marginTop !== topGap) {
            existing.node.marginTop = topGap;
          }
          if (existing.signature === signature) {
            continue;
          }
          blocksMutated = true;
          if (block.kind === "assistant") {
            const md = existing.node as MarkdownRenderable;
            if (md.content !== block.content) {
              md.content = block.content;
            }
            if (md.maxWidth !== maxWidth) {
              md.maxWidth = maxWidth;
            }
            existing.signature = signature;
            continue;
          }
          if (block.kind === "tool_group") {
            const structureSig = `${theme.id}|${buildToolGroupStructureSignature(
              block.items,
              toolDetailsExpanded,
              maxWidth,
            )}`;
            updateToolGroupBlock(existing.node as BoxRenderable, {
              ctx: this.ctx,
              id: block.id,
              theme,
              items: block.items,
              expanded: toolDetailsExpanded,
              spinnerGlyph,
              maxWidth,
              spinnerOnly: existing.toolStructureSignature === structureSig,
              onCtrlClickLink: this.callbacks.onCtrlClickLink,
              ...(this.callbacks.onHoverLinkChange
                ? { onHoverLinkChange: this.callbacks.onHoverLinkChange }
                : {}),
            });
            existing.signature = signature;
            existing.toolStructureSignature = structureSig;
            continue;
          }
          this.detachNode(existing.node);
          this.blockNodeMap.delete(block.id);
        } else if (existing) {
          this.detachNode(existing.node);
          this.blockNodeMap.delete(block.id);
          blocksMutated = true;
        }

        blocksMutated = true;
        const node = this.createBlockNode(block, theme, toolDetailsExpanded, spinnerGlyph, maxWidth);
        node.marginTop = topGap;
        const entry: CachedBlockEntry = {
          kind: block.kind,
          node,
          signature,
          ...(block.kind === "tool_group"
            ? {
                toolStructureSignature: `${theme.id}|${buildToolGroupStructureSignature(
                  block.items,
                  toolDetailsExpanded,
                  maxWidth,
                )}`,
              }
            : {}),
        };
        this.blockNodeMap.set(block.id, entry);

        let insertBeforeNode: BoxRenderable | MarkdownRenderable | TextRenderable | null = null;
        for (let j = i + 1; j < blocks.length; j++) {
          const nextBlock = blocks[j];
          if (!nextBlock) continue;
          const mounted = this.blockNodeMap.get(nextBlock.id);
          if (mounted) {
            insertBeforeNode = mounted.node;
            break;
          }
        }
        if (!insertBeforeNode) {
          insertBeforeNode = this.statusFooterNode ?? this.blockedCardNode;
        }
        if (insertBeforeNode) {
          this.scrollBox.insertBefore(node, insertBeforeNode);
        } else {
          this.scrollBox.add(node);
        }
      }
      this.renderedOrder = blocks.map((b) => b.id);
    }

    if (session.exited) {
      const nextSig = `exited|${theme.id}`;
      if (this.statusFooterNode?.id !== "herdr-exited-note" || this.lastStatusFooterSignature !== nextSig) {
        this.removeStatusFooterNode();
        this.statusFooterNode = new TextRenderable(this.ctx, {
          id: "herdr-exited-note",
          marginTop: 1,
          content: styledLine([
            fg(theme.danger)(`${TUI_GLYPHS.failure} 该外部助手已退出 · 按 Esc 返回 Amadeus 主会话`),
          ]),
          wrapMode: "word",
        });
        this.lastStatusFooterSignature = nextSig;
        if (this.blockedCardNode) {
          this.scrollBox.insertBefore(this.statusFooterNode, this.blockedCardNode);
        } else {
          this.scrollBox.add(this.statusFooterNode);
        }
        ephemeralMutated = true;
      }
    } else if (session.errorLine) {
      const nextSig = `error|${theme.id}|${session.errorLine}`;
      if (this.statusFooterNode?.id !== "herdr-error-note" || this.lastStatusFooterSignature !== nextSig) {
        this.removeStatusFooterNode();
        this.statusFooterNode = new TextRenderable(this.ctx, {
          id: "herdr-error-note",
          marginTop: 1,
          content: styledLine([
            fg(theme.danger)(`${TUI_GLYPHS.failure} ${sanitizeSingleLine(session.errorLine, 140)}`),
          ]),
          wrapMode: "word",
        });
        this.lastStatusFooterSignature = nextSig;
        if (this.blockedCardNode) {
          this.scrollBox.insertBefore(this.statusFooterNode, this.blockedCardNode);
        } else {
          this.scrollBox.add(this.statusFooterNode);
        }
        ephemeralMutated = true;
      }
    } else if (session.status === "working") {
      const nextSig = this.getWorkingStatusSignature(
        session,
        theme.id,
        elapsedMs,
        reducedMotion,
        maxWidth,
      );
      if (this.statusFooterNode?.id === "herdr-working-note") {
        if (this.lastStatusFooterSignature !== nextSig) {
          this.statusFooterNode.content = this.buildWorkingStatusContent(
            session,
            theme,
            elapsedMs,
            reducedMotion,
            maxWidth,
          );
          this.lastStatusFooterSignature = nextSig;
        }
      } else {
        this.removeStatusFooterNode();
        this.statusFooterNode = createThinkingLineNode(
          this.ctx,
          "herdr-working-note",
          theme,
          this.buildWorkingStatusContent(session, theme, elapsedMs, reducedMotion, maxWidth),
          "none",
        );
        this.statusFooterNode.marginTop = 1;
        this.lastStatusFooterSignature = nextSig;
        if (this.blockedCardNode) {
          this.scrollBox.insertBefore(this.statusFooterNode, this.blockedCardNode);
        } else {
          this.scrollBox.add(this.statusFooterNode);
        }
        ephemeralMutated = true;
      }
    } else if (this.statusFooterNode) {
      this.removeStatusFooterNode();
      ephemeralMutated = true;
    }

    const prompt = session.blockedPrompt;
    if (prompt && prompt.blocked) {
      const blockedSig = [
        theme.id,
        maxWidth,
        params.terminalWidth,
        params.terminalHeight,
        params.focusLayer,
        session.name,
        prompt.address,
        prompt.terminalInstanceId,
        prompt.turn,
        prompt.screenFingerprint,
        prompt.complete ? "1" : "0",
        prompt.text,
        params.focusLayer === "herdr_blocked_reply" ? session.blockedReplyDraft : "",
      ].join("|");
      if (!this.blockedCardNode || this.lastBlockedCardSig !== blockedSig) {
        this.removeBlockedCardNode();
        this.blockedCardNode = this.createBlockedCardNode({
          session,
          focusLayer: params.focusLayer,
          theme,
          maxWidth,
          terminalWidth: params.terminalWidth,
          terminalHeight: params.terminalHeight,
        });
        if (this.blockedCardNode) {
          this.lastBlockedCardSig = blockedSig;
          this.renderedBlockedMeta = {
            address: prompt.address,
            terminalInstanceId: prompt.terminalInstanceId,
            turn: prompt.turn,
            screenFingerprint: prompt.screenFingerprint,
          };
          this.scrollBox.add(this.blockedCardNode);
          ephemeralMutated = true;
        }
      }
    } else if (this.blockedCardNode) {
      this.removeBlockedCardNode();
      ephemeralMutated = true;
    }

    if (
      prependOffset === 0 &&
      session.scrollPinnedBottom &&
      (switchedTarget || blocksMutated || ephemeralMutated)
    ) {
      this.scrollBox.scrollTo(Number.POSITIVE_INFINITY);
    }
  }

  destroy(): void {
    this.clearAllNodes();
  }
}
