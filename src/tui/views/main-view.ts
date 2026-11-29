import {
  bold,
  BoxRenderable,
  fg,
  MarkdownRenderable,
  RGBA,
  ScrollBoxRenderable,
  TextareaRenderable,
  TextRenderable,
} from "@opentui/core";
import type {
  CliRenderer,
  KeyEvent,
  MouseEvent,
  OptimizedBuffer,
  PasteEvent,
  RenderContext,
  SyntaxStyle,
  TextChunk,
} from "@opentui/core";
import {
  computeAutoscrollStep,
  computeSpinnerGlyph,
  PARTICLE_CANVAS_COLS,
  PARTICLE_CANVAS_ROWS,
  renderBootLogoStyledText,
  renderExitLogoStyledText,
  renderFineProgressTrackChunks,
  renderSteadyLogoCanvasStyledText,
  renderThinkingLineStyledText,
  renderWordmarkStyledText,
} from "../design/animation.ts";
import {
  createTuiMarkdownSyntaxStyle,
  getTuiTheme,
  TUI_GLYPHS,
  TUI_LAYOUT,
} from "../design/tokens.ts";
import type { TuiThemeId, TuiThemeTokens } from "../design/tokens.ts";
import { formatMindSyncMessageText, selectFooterViewModel } from "../state/reducer.ts";
import {
  estimateDisplayWidth,
  hasLinkHostMismatch,
  sanitizeSingleLine,
  truncateToDisplayColumns,
  validateOpenableUrl,
} from "../state/sanitize.ts";
import type {
  TuiAutoscrollState,
  TuiMessageItem,
  TuiState,
} from "../state/types.ts";
import {
  buildRenderableMessageBlocks,
  buildToolGroupSignature,
  buildToolGroupStructureSignature,
  createApprovalCardBlock,
  createClickableLinkText,
  createHumanMessageBlock,
  createStreamMarkdownNode,
  createThinkingDetailBlock,
  createThinkingLineNode,
  createToolGroupBlock,
  paintEditorImeForeground,
  plainChunk,
  styledLine,
  updateTextNodeChunksIfChanged,
  updateThinkingDetailBlock,
  updateToolGroupBlock,
} from "../ui/primitives.ts";
import type { RenderableMessageBlock, TuiHoveredLink } from "../ui/primitives.ts";
import { HerdrSessionView } from "./herdr-session-view.ts";
import { MindDocView } from "./mind-doc-view.ts";
import { buildOverlayRenderable } from "./overlay-view.ts";

export interface MainViewCallbacks {
  readonly onEditorContentChange: () => void;
  readonly onEditorCursorChange?: () => void;
  readonly onEditorPaste: (event: PasteEvent) => void;
  readonly onCtrlClickLink: (displayText: string, url: string) => void;
  readonly onClickQueued: () => void;
  readonly onClickRemoveAttachment: (id: string) => void;
  readonly onClickFooterAlert: () => void;
  readonly onClickUnreadHint: () => void;
  readonly onToggleMessageExpand: (id: string) => void;
  readonly onScrollPinnedChange: (pinned: boolean) => void;
  readonly onRequestLoadOlderMainHistory?: () => void;
  readonly onHerdrScrollPinnedChange: (pinned: boolean) => void;
  readonly onHerdrRequestLoadOlder: () => void;
  readonly onHerdrRequestFocusWindow: () => void;
  readonly onAutoscrollStart?: (target: "main" | "herdr", anchorY: number) => void;
  readonly onAutoscrollMove?: (currentY: number) => void;
  readonly onAutoscrollStop?: () => void;
  readonly onMindDocEditorContentChange?: () => void;
  readonly onSyncTerminalThemeColors?: (fgHex: string, bgHex: string) => void;
  readonly onResetTerminalThemeColors?: () => void;
}

export function computeMessageWindowSlice(
  totalBlocks: number,
  currentStartIndex: number | null,
  initialWindow = TUI_LAYOUT.mainHistoryInitialWindow,
): {
  readonly startIndex: number;
  readonly hiddenCount: number;
} {
  if (totalBlocks <= 0) {
    return { startIndex: 0, hiddenCount: 0 };
  }
  const safeWindow = Math.max(1, initialWindow);
  const startIndex =
    currentStartIndex === null
      ? Math.max(0, totalBlocks - safeWindow)
      : Math.max(0, Math.min(currentStartIndex, totalBlocks));
  return {
    startIndex,
    hiddenCount: startIndex,
  };
}

function asRenderCtx(renderer: CliRenderer): RenderContext {
  return renderer as RenderContext;
}

function formatHoveredLinkFooterPreview(link: TuiHoveredLink): {
  readonly text: string;
  readonly tone: "accent" | "warning";
} {
  const validated = validateOpenableUrl(link.url);
  if (!validated.ok || !validated.normalizedUrl) {
    return {
      text: `✕ 不可打开 ${sanitizeSingleLine(link.url, 120)}`,
      tone: "warning",
    };
  }
  if (validated.kind === "local_file" && validated.localFilePath) {
    return {
      text: `↗ Ctrl+点击打开 ${sanitizeSingleLine(validated.localFilePath, 120)}`,
      tone: "accent",
    };
  }
  const mismatch = hasLinkHostMismatch(link.displayText, validated.normalizedUrl);
  if (mismatch.mismatch) {
    return {
      text: `↗ Ctrl+点击核验 ${sanitizeSingleLine(validated.normalizedUrl, 120)}`,
      tone: "warning",
    };
  }
  return {
    text: `↗ Ctrl+点击打开 ${sanitizeSingleLine(validated.normalizedUrl, 120)}`,
    tone: "accent",
  };
}

const COMPOSER_MARGIN_TOP = 1;
const COMPOSER_MIN_HEIGHT = 1;
const FOOTER_HEIGHT = 1;
const SPLASH_BOTTOM_CHROME_HEIGHT = COMPOSER_MARGIN_TOP + COMPOSER_MIN_HEIGHT + FOOTER_HEIGHT;

export class TuiMainView {
  readonly renderer: CliRenderer;
  readonly ctx: RenderContext;
  readonly rootContainer: BoxRenderable;
  readonly scrollBox: ScrollBoxRenderable;
  readonly herdrView: HerdrSessionView;
  readonly mindDocView: MindDocView;
  readonly splashContainer: BoxRenderable;
  readonly splashLogoText: TextRenderable;
  readonly splashWordmarkText: TextRenderable;
  readonly splashBottomSpacer: BoxRenderable;
  readonly unreadHintText: TextRenderable;
  readonly queuePreviewText: TextRenderable;
  readonly attachmentsRow: BoxRenderable;
  readonly suggestBox: BoxRenderable;
  readonly composerRow: BoxRenderable;
  readonly composerCaret: TextRenderable;
  readonly editor: TextareaRenderable;
  readonly footerRow: BoxRenderable;
  readonly footerLeftText: TextRenderable;
  readonly footerRightText: TextRenderable;

  private readonly callbacks: MainViewCallbacks;
  private syntaxStyle: SyntaxStyle;
  private activeThemeId: TuiThemeId;
  private editorFgRgba: RGBA;
  private editorBgRgba: RGBA;
  private lastProseWidth = 0;
  private lastToolDetailsExpanded = false;
  private suggestScrollOffset = 0;
  private autoscrollActive = false;
  private overlayNode: BoxRenderable | null = null;
  private readonly messageNodeMap = new Map<
    string,
    {
      readonly kind: RenderableMessageBlock["kind"];
      readonly node: BoxRenderable | MarkdownRenderable;
      toolSignature?: string;
      toolStructureSignature?: string;
      mindSyncSignature?: string;
      expandSignature?: string;
    }
  >();
  private renderedOrder: string[] = [];
  private runningToolBlocks: readonly Extract<RenderableMessageBlock, { readonly kind: "tool_group" }>[] = [];
  private runningMindSyncBlocks: readonly Extract<TuiMessageItem, { readonly kind: "mind_sync" }>[] = [];
  private windowStartIndex: number | null = null;
  private loadOlderNode: BoxRenderable | null = null;
  private loadOlderTextNode: TextRenderable | null = null;
  private lastLoadOlderText = "";
  private pendingPrependAnchorRelease: (() => void) | null = null;
  private destroyed = false;
  private readonly editorImePostProcess: (buffer: OptimizedBuffer) => void;
  private thinkingNode: TextRenderable | null = null;
  private lastThinkingSignature = "";
  private liveThinkingDetailNode: BoxRenderable | null = null;
  private lastLiveThinkingDetailSig = "";
  private approvalNode: BoxRenderable | null = null;
  private lastApprovalSignature = "";
  private lastQueuePreviewSig = "";
  private lastAttachmentsSig = "";
  private lastSuggestSig = "";
  private lastFooterRightSig = "";
  private lastFooterLeftSig = "";
  private pointerLink: TuiHoveredLink | null = null;
  private pointerLinkTouchedThisMove = false;
  private ctrlPressed = false;
  private hoveredLink: TuiHoveredLink | null = null;
  private activeMousePointer: "default" | "pointer" = "default";
  private lastRenderedState: TuiState | null = null;
  private lastRenderedNowMs = 0;
  private lastViewSurface: "splash" | "main" | "herdr" | "mind_doc" = "splash";
  private lastOverlayLayoutSig = "";

  constructor(
    renderer: CliRenderer,
    initialThemeId: TuiThemeId,
    callbacks: MainViewCallbacks,
  ) {
    this.renderer = renderer;
    this.ctx = asRenderCtx(renderer);
    this.callbacks = callbacks;
    this.activeThemeId = initialThemeId;
    this.lastProseWidth = this.getProseWidth();

    const theme = getTuiTheme(initialThemeId);
    this.editorFgRgba = RGBA.fromHex(theme.ink);
    this.editorBgRgba = RGBA.fromHex(theme.canvas);
    this.renderer.setBackgroundColor(theme.canvas);
    this.renderer.setSelectionColors(theme.selectionBg, theme.selectionFg);
    this.syntaxStyle = createTuiMarkdownSyntaxStyle(theme, renderer.nativeScene);

    this.rootContainer = new BoxRenderable(this.ctx, {
      id: "tui-root",
      width: "100%",
      height: "100%",
      overflow: "hidden",
      flexDirection: "column",
      backgroundColor: theme.canvas,
      paddingLeft: TUI_LAYOUT.leftGutter,
      paddingRight: TUI_LAYOUT.leftGutter,
      paddingTop: 1,
      paddingBottom: 0,
      onMouseDown: (event: MouseEvent) => {
        if (this.ctrlPressed !== event.modifiers.ctrl) {
          this.ctrlPressed = event.modifiers.ctrl;
          if (event.modifiers.ctrl) {
            this.clearEmptyRendererSelectionIfPresent();
          }
          this.syncHoveredLinkFromState();
        } else if (event.modifiers.ctrl) {
          this.clearEmptyRendererSelectionIfPresent();
        }
        if (this.autoscrollActive) {
          event.preventDefault();
          event.stopPropagation();
          if (this.renderer.hasSelection) {
            this.renderer.clearSelection();
          }
          this.callbacks.onAutoscrollStop?.();
          return;
        }
        if (event.button === 1 && !this.overlayNode) {
          const activeTarget = this.resolveAutoscrollTargetAt(event.y);
          if (activeTarget) {
            event.preventDefault();
            event.stopPropagation();
            this.callbacks.onAutoscrollStart?.(activeTarget, event.y);
            return;
          }
        }
        if (event.button === 0 && event.target !== this.editor && this.editor.hasSelection()) {
          this.editor.clearSelection();
        }
      },
      onMouseOver: () => {
        const touched = this.pointerLinkTouchedThisMove;
        this.pointerLinkTouchedThisMove = false;
        if (this.autoscrollActive) {
          this.pointerLink = null;
          this.syncHoveredLinkFromState();
          return;
        }
        if (!touched) {
          this.pointerLink = null;
        }
        this.syncHoveredLinkFromState();
      },
      onMouseMove: (event: MouseEvent) => {
        const touched = this.pointerLinkTouchedThisMove;
        this.pointerLinkTouchedThisMove = false;
        this.ctrlPressed = event.modifiers.ctrl;
        if (event.modifiers.ctrl) {
          this.clearEmptyRendererSelectionIfPresent();
        }
        if (this.autoscrollActive) {
          this.pointerLink = null;
          this.syncHoveredLinkFromState();
          this.callbacks.onAutoscrollMove?.(event.y);
          return;
        }
        if (!touched) {
          this.pointerLink = null;
        }
        this.syncHoveredLinkFromState();
      },
      onMouseOut: () => {
        this.clearHoveredLink();
      },
      onMouseScroll: (event: MouseEvent) => {
        this.ctrlPressed = event.modifiers.ctrl;
        this.clearHoveredLink();
        if (this.autoscrollActive) {
          this.callbacks.onAutoscrollStop?.();
        }
      },
    });

    this.scrollBox = new ScrollBoxRenderable(this.ctx, {
      id: "tui-stream",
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
        this.ctrlPressed = event.modifiers.ctrl;
        this.clearHoveredLink();
        if (this.autoscrollActive) {
          this.callbacks.onAutoscrollStop?.();
        }
        const isScrollUp = event.scroll?.direction === "up";
        queueMicrotask(() => {
          if (this.destroyed || !this.scrollBox.visible) return;
          this.syncPinnedState();
          if (isScrollUp && this.scrollBox.scrollTop <= 2 && this.canLoadOlderMainHistory()) {
            this.callbacks.onRequestLoadOlderMainHistory?.();
          }
        });
      },
    });

    this.herdrView = new HerdrSessionView(this.ctx, theme, this.syntaxStyle, {
      onCtrlClickLink: (displayText, url) => this.handleChildCtrlClickLink(displayText, url),
      onHoverLinkChange: (link, ctrlActive) => this.handleChildHoverLinkChange(link, ctrlActive),
      onScrollPinnedChange: this.callbacks.onHerdrScrollPinnedChange,
      onRequestLoadOlder: this.callbacks.onHerdrRequestLoadOlder,
      onRequestFocusWindow: this.callbacks.onHerdrRequestFocusWindow,
    });

    this.mindDocView = new MindDocView(this.ctx, theme, this.syntaxStyle, {
      onCtrlClickLink: (displayText, url) => this.handleChildCtrlClickLink(displayText, url),
      onHoverLinkChange: (link, ctrlActive) => this.handleChildHoverLinkChange(link, ctrlActive),
      onEditorContentChange: () => {
        this.callbacks.onMindDocEditorContentChange?.();
      },
    });

    this.splashContainer = new BoxRenderable(this.ctx, {
      id: "tui-splash",
      width: "100%",
      flexGrow: 1,
      flexShrink: 1,
      minHeight: 0,
      flexDirection: "column",
      justifyContent: "center",
      alignItems: "center",
      gap: 1,
    });

    this.splashLogoText = new TextRenderable(this.ctx, {
      id: "tui-splash-logo",
      width: PARTICLE_CANVAS_COLS,
      height: PARTICLE_CANVAS_ROWS,
      flexShrink: 0,
      content: renderSteadyLogoCanvasStyledText(theme, 0, false),
    });

    this.splashWordmarkText = new TextRenderable(this.ctx, {
      id: "tui-splash-wordmark",
      height: 1,
      flexShrink: 0,
      content: renderWordmarkStyledText(theme, "ready", 0, false),
    });

    this.splashContainer.add(this.splashLogoText);
    this.splashContainer.add(this.splashWordmarkText);

    this.unreadHintText = new TextRenderable(this.ctx, {
      id: "tui-unread",
      visible: false,
      flexShrink: 0,
      content: styledLine([fg(theme.inkMuted)(`${TUI_GLYPHS.scrollDown} 新消息`)]),
      onMouseDown: (event: MouseEvent) => {
        if (this.autoscrollActive) return;
        if (event.button === 0) {
          event.preventDefault();
          event.stopPropagation();
          this.callbacks.onClickUnreadHint();
        }
      },
    });

    this.queuePreviewText = new TextRenderable(this.ctx, {
      id: "tui-queue",
      visible: false,
      flexShrink: 0,
      content: "",
      wrapMode: "word",
      onMouseDown: (event: MouseEvent) => {
        if (this.autoscrollActive) return;
        if (event.button === 0) {
          event.preventDefault();
          this.callbacks.onClickQueued();
        }
      },
    });

    this.attachmentsRow = new BoxRenderable(this.ctx, {
      id: "tui-attachments",
      visible: false,
      flexShrink: 0,
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 1,
    });

    this.suggestBox = new BoxRenderable(this.ctx, {
      id: "tui-suggest",
      visible: false,
      flexShrink: 0,
      flexDirection: "column",
      backgroundColor: theme.surface,
      border: true,
      borderStyle: "single",
      borderColor: theme.hairline,
      paddingLeft: 1,
      paddingRight: 1,
    });

    this.composerRow = new BoxRenderable(this.ctx, {
      id: "tui-composer-row",
      width: "100%",
      flexShrink: 0,
      minHeight: COMPOSER_MIN_HEIGHT,
      maxHeight: 6,
      marginTop: COMPOSER_MARGIN_TOP,
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 1,
      backgroundColor: theme.canvas,
      paddingTop: 0,
      paddingBottom: 0,
    });

    this.composerCaret = new TextRenderable(this.ctx, {
      id: "tui-composer-caret",
      flexShrink: 0,
      content: styledLine([fg(theme.accent)(TUI_GLYPHS.prompt)]),
    });

    this.editor = new TextareaRenderable(this.ctx, {
      id: "tui-editor",
      flexGrow: 1,
      height: 1,
      minHeight: 1,
      maxHeight: 6,
      wrapMode: "word",
      backgroundColor: theme.canvas,
      focusedBackgroundColor: theme.canvas,
      textColor: theme.ink,
      focusedTextColor: theme.ink,
      selectionBg: theme.selectionBg,
      selectionFg: theme.selectionFg,
      placeholder: null,
      placeholderColor: theme.inkMuted,
      cursorColor: theme.accent,
      onContentChange: () => {
        const nextH = Math.max(1, Math.min(6, this.editor.lineCount));
        if (this.editor.height !== nextH) {
          this.editor.height = nextH;
        }
        this.callbacks.onEditorContentChange();
      },
      onCursorChange: () => {
        this.callbacks.onEditorCursorChange?.();
      },
      onPaste: (event: PasteEvent) => {
        this.callbacks.onEditorPaste(event);
      },
    });

    this.composerRow.add(this.composerCaret);
    this.composerRow.add(this.editor);

    this.footerRow = new BoxRenderable(this.ctx, {
      id: "tui-footer",
      width: "100%",
      height: FOOTER_HEIGHT,
      flexShrink: 0,
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      gap: 1,
      backgroundColor: theme.canvas,
    });

    this.splashBottomSpacer = new BoxRenderable(this.ctx, {
      id: "tui-splash-bottom-spacer",
      width: "100%",
      height: SPLASH_BOTTOM_CHROME_HEIGHT,
      flexShrink: 0,
      visible: false,
    });

    this.footerLeftText = new TextRenderable(this.ctx, {
      id: "tui-footer-left",
      flexShrink: 1,
      overflow: "hidden",
      content: "",
      wrapMode: "none",
    });

    this.footerRightText = new TextRenderable(this.ctx, {
      id: "tui-footer-right",
      flexShrink: 0,
      content: "",
      wrapMode: "none",
      onMouseDown: (event: MouseEvent) => {
        if (this.autoscrollActive) return;
        if (event.button === 0) {
          event.preventDefault();
          this.callbacks.onClickFooterAlert();
        }
      },
    });

    this.footerRow.add(this.footerLeftText);
    this.footerRow.add(this.footerRightText);

    this.rootContainer.add(this.splashContainer);
    this.rootContainer.add(this.scrollBox);
    this.rootContainer.add(this.herdrView.scrollBox);
    this.rootContainer.add(this.mindDocView.container);
    this.rootContainer.add(this.unreadHintText);
    this.rootContainer.add(this.queuePreviewText);
    this.rootContainer.add(this.attachmentsRow);
    this.rootContainer.add(this.suggestBox);
    this.rootContainer.add(this.composerRow);
    this.rootContainer.add(this.footerRow);
    this.rootContainer.add(this.splashBottomSpacer);

    this.scrollBox.visible = false;
    this.renderer.root.add(this.rootContainer);
    this.editorImePostProcess = (buffer: OptimizedBuffer) => {
      if (
        this.destroyed ||
        !this.composerRow.visible ||
        !this.editor.visible ||
        this.overlayNode !== null
      ) {
        return;
      }
      paintEditorImeForeground(this.editor, buffer, this.editorFgRgba, this.editorBgRgba);
    };
    this.renderer.addPostProcessFn(this.editorImePostProcess);
    this.editor.focus();
  }

  private getProseWidth(): number {
    return Math.max(
      20,
      Math.min(TUI_LAYOUT.maxProseColumns, this.renderer.terminalWidth - TUI_LAYOUT.leftGutter * 2),
    );
  }

  private syncPinnedState(): void {
    const maxScroll = Math.max(0, this.scrollBox.scrollHeight - this.scrollBox.height);
    const pinned = this.scrollBox.scrollTop >= maxScroll - 1;
    this.callbacks.onScrollPinnedChange(pinned);
  }

  private resolveAutoscrollTargetAt(y: number): "main" | "herdr" | null {
    if (this.scrollBox.visible) {
      const top = this.scrollBox.y;
      const bottom = top + this.scrollBox.height;
      if (y >= top && y < bottom) return "main";
    }
    if (this.herdrView.scrollBox.visible) {
      const top = this.herdrView.scrollBox.y;
      const bottom = top + this.herdrView.scrollBox.height;
      if (y >= top && y < bottom) return "herdr";
    }
    return null;
  }

  stepAutoscroll(autoscroll: TuiAutoscrollState): boolean {
    const step = computeAutoscrollStep(autoscroll.anchorY, autoscroll.currentY);
    if (step === 0) return false;
    if (autoscroll.target === "herdr" && this.herdrView.scrollBox.visible) {
      this.herdrView.scrollBox.scrollBy(step);
      const maxScroll = Math.max(
        0,
        this.herdrView.scrollBox.scrollHeight - this.herdrView.scrollBox.height,
      );
      this.callbacks.onHerdrScrollPinnedChange(this.herdrView.scrollBox.scrollTop >= maxScroll - 1);
      return true;
    }
    if (autoscroll.target === "main" && this.scrollBox.visible) {
      this.scrollBox.scrollBy(step);
      this.syncPinnedState();
      if (step < 0 && this.scrollBox.scrollTop <= 2 && this.canLoadOlderMainHistory()) {
        this.callbacks.onRequestLoadOlderMainHistory?.();
      }
      return true;
    }
    return false;
  }

  resetHistoryWindow(): void {
    this.windowStartIndex = null;
  }

  canLoadOlderMainHistory(): boolean {
    return this.windowStartIndex !== null && this.windowStartIndex > 0;
  }

  expandOlderHistoryWindow(batchSize = TUI_LAYOUT.mainHistoryLoadBatch): boolean {
    if (!this.canLoadOlderMainHistory() || this.windowStartIndex === null) {
      return false;
    }
    const nextStart = Math.max(0, this.windowStartIndex - Math.max(1, batchSize));
    if (nextStart === this.windowStartIndex) return false;
    this.windowStartIndex = nextStart;
    return true;
  }

  scrollByPage(direction: "up" | "down"): void {
    this.clearHoveredLink();
    if (this.herdrView.scrollBox.visible) {
      this.herdrView.scrollByPage(direction);
      return;
    }
    const step = Math.max(3, Math.floor(this.scrollBox.height * 0.8));
    const wasNearTop = this.scrollBox.scrollTop <= 2;
    this.scrollBox.scrollBy(direction === "up" ? -step : step);
    this.syncPinnedState();
    if (
      direction === "up" &&
      (wasNearTop || this.scrollBox.scrollTop <= 2) &&
      this.canLoadOlderMainHistory()
    ) {
      this.callbacks.onRequestLoadOlderMainHistory?.();
    }
  }

  scrollToEdge(edge: "top" | "bottom"): void {
    this.clearHoveredLink();
    if (this.herdrView.scrollBox.visible) {
      this.herdrView.scrollToEdge(edge);
      return;
    }
    if (edge === "top") {
      const wasAtTop = this.scrollBox.scrollTop <= 1;
      this.scrollBox.scrollTo(0);
      this.callbacks.onScrollPinnedChange(false);
      if (wasAtTop && this.canLoadOlderMainHistory()) {
        this.callbacks.onRequestLoadOlderMainHistory?.();
      }
    } else {
      this.scrollBox.scrollTo(Number.POSITIVE_INFINITY);
      this.callbacks.onScrollPinnedChange(true);
    }
  }

  setCtrlPressed(pressed: boolean): void {
    if (this.destroyed) return;
    this.ctrlPressed = pressed;
    if (pressed) {
      this.clearEmptyRendererSelectionIfPresent();
    }
    this.syncHoveredLinkFromState();
  }

  clearHoveredLink(renderFooter = true): void {
    this.pointerLinkTouchedThisMove = false;
    this.pointerLink = null;
    this.syncHoveredLinkFromState(renderFooter);
  }

  private setMousePointerIfNeeded(style: "default" | "pointer"): void {
    if (this.activeMousePointer === style) return;
    this.activeMousePointer = style;
    this.renderer.setMousePointer(style);
  }

  private clearEmptyRendererSelectionIfPresent(): void {
    const current = this.renderer.getSelection();
    if (!current || current.isDragging) return;
    if (current.getSelectedText().length === 0) {
      this.renderer.clearSelection();
      this.renderer.requestRender();
    }
  }

  private handleChildCtrlClickLink(displayText: string, url: string): void {
    this.clearEmptyRendererSelectionIfPresent();
    this.callbacks.onCtrlClickLink(displayText, url);
  }

  private handleChildHoverLinkChange(link: TuiHoveredLink | null, ctrlActive?: boolean): void {
    if (ctrlActive !== undefined) {
      this.ctrlPressed = ctrlActive;
      if (ctrlActive) {
        this.clearEmptyRendererSelectionIfPresent();
      }
    }
    if (this.autoscrollActive) {
      this.pointerLinkTouchedThisMove = false;
      this.pointerLink = null;
      this.syncHoveredLinkFromState();
      return;
    }
    if (link !== null) {
      this.pointerLinkTouchedThisMove = true;
      this.pointerLink = link;
      this.syncHoveredLinkFromState();
      return;
    }
    this.pointerLink = null;
    this.syncHoveredLinkFromState();
  }

  private handleOverlayBackdropMouseMove(ctrlActive?: boolean): void {
    const touched = this.pointerLinkTouchedThisMove;
    this.pointerLinkTouchedThisMove = false;
    if (ctrlActive !== undefined) {
      this.ctrlPressed = ctrlActive;
      if (ctrlActive) {
        this.clearEmptyRendererSelectionIfPresent();
      }
    }
    if (!touched) {
      this.pointerLink = null;
    }
    this.syncHoveredLinkFromState();
  }

  private handleOverlayBackdropMouseDown(ctrlActive: boolean): void {
    this.ctrlPressed = ctrlActive;
    if (!ctrlActive) {
      this.clearHoveredLink();
      return;
    }
    this.clearEmptyRendererSelectionIfPresent();
    this.syncHoveredLinkFromState();
  }

  private handleOverlayBackdropMouseScroll(ctrlActive: boolean): void {
    this.ctrlPressed = ctrlActive;
    this.clearHoveredLink();
  }

  private syncHoveredLinkFromState(renderFooter = true): void {
    const effective =
      this.destroyed || this.autoscrollActive || !this.ctrlPressed ? null : this.pointerLink;
    const prev = this.hoveredLink;
    const same =
      (prev === null && effective === null) ||
      (prev !== null &&
        effective !== null &&
        prev.url === effective.url &&
        prev.displayText === effective.displayText);
    if (same) {
      if (effective === null) {
        this.setMousePointerIfNeeded("default");
      }
      return;
    }
    this.hoveredLink = effective;
    this.setMousePointerIfNeeded(effective !== null ? "pointer" : "default");
    if (renderFooter && !this.destroyed && this.lastRenderedState && this.footerRow.visible) {
      this.syncFooter(
        this.lastRenderedState,
        getTuiTheme(this.lastRenderedState.themeId),
        this.lastRenderedNowMs,
      );
      this.renderer.requestRender();
    }
  }

  applyThemeIfNeeded(themeId: TuiThemeId): TuiThemeTokens {
    const theme = getTuiTheme(themeId);
    if (this.activeThemeId === themeId) return theme;
    this.activeThemeId = themeId;
    this.editorFgRgba = RGBA.fromHex(theme.ink);
    this.editorBgRgba = RGBA.fromHex(theme.canvas);

    this.renderer.setBackgroundColor(theme.canvas);
    this.renderer.setSelectionColors(theme.selectionBg, theme.selectionFg);
    this.callbacks.onSyncTerminalThemeColors?.(theme.ink, theme.canvas);
    this.rootContainer.backgroundColor = theme.canvas;
    this.scrollBox.backgroundColor = theme.canvas;
    this.scrollBox.verticalScrollbarOptions = {
      showArrows: false,
      trackOptions: {
        backgroundColor: theme.canvas,
        foregroundColor: theme.hairline,
      },
    };
    this.composerRow.backgroundColor = theme.canvas;
    this.footerRow.backgroundColor = theme.canvas;
    this.suggestBox.backgroundColor = theme.surface;
    this.suggestBox.borderColor = theme.hairline;

    this.composerCaret.content = styledLine([fg(theme.accent)(TUI_GLYPHS.prompt)]);
    this.editor.backgroundColor = theme.canvas;
    this.editor.focusedBackgroundColor = theme.canvas;
    this.editor.textColor = theme.ink;
    this.editor.focusedTextColor = theme.ink;
    this.editor.selectionBg = theme.selectionBg;
    this.editor.selectionFg = theme.selectionFg;
    this.editor.placeholderColor = theme.inkMuted;
    this.editor.cursorColor = theme.accent;
    this.splashWordmarkText.content = styledLine([fg(theme.inkSecondary)("A M A D E U S")]);
    this.unreadHintText.content = styledLine([fg(theme.inkMuted)(`${TUI_GLYPHS.scrollDown} 新消息`)]);

    const prevStyle = this.syntaxStyle;
    this.syntaxStyle = createTuiMarkdownSyntaxStyle(theme, this.renderer.nativeScene);
    prevStyle.destroy();
    this.removeApprovalNode();
    this.lastQueuePreviewSig = "";
    this.lastAttachmentsSig = "";
    this.lastSuggestSig = "";
    this.lastFooterRightSig = "";
    this.lastFooterLeftSig = "";
    this.clearMessageNodes();
    this.herdrView.applyTheme(theme, this.syntaxStyle);
    this.mindDocView.applyTheme(theme, this.syntaxStyle);
    return theme;
  }

  private removeApprovalNode(): void {
    if (this.approvalNode) {
      this.scrollBox.remove(this.approvalNode);
      this.approvalNode.destroyRecursively();
      this.approvalNode = null;
      this.lastApprovalSignature = "";
    }
  }

  private releasePrependAnchor(): void {
    if (this.pendingPrependAnchorRelease) {
      const release = this.pendingPrependAnchorRelease;
      this.pendingPrependAnchorRelease = null;
      release();
    }
  }

  private removeLoadOlderNode(): void {
    if (this.loadOlderNode) {
      this.scrollBox.remove(this.loadOlderNode);
      this.loadOlderNode.destroyRecursively();
      this.loadOlderNode = null;
      this.loadOlderTextNode = null;
      this.lastLoadOlderText = "";
    }
  }

  private removeLiveThinkingDetailNode(): void {
    if (this.liveThinkingDetailNode) {
      this.scrollBox.remove(this.liveThinkingDetailNode);
      this.liveThinkingDetailNode.destroyRecursively();
      this.liveThinkingDetailNode = null;
      this.lastLiveThinkingDetailSig = "";
    }
  }

  private clearMessageNodes(): void {
    this.clearHoveredLink(false);
    this.releasePrependAnchor();
    this.removeLoadOlderNode();
    this.removeLiveThinkingDetailNode();
    if (this.thinkingNode) {
      this.scrollBox.remove(this.thinkingNode);
      this.thinkingNode.destroyRecursively();
      this.thinkingNode = null;
      this.lastThinkingSignature = "";
    }
    for (const entry of this.messageNodeMap.values()) {
      this.scrollBox.remove(entry.node);
      entry.node.destroyRecursively();
    }
    this.messageNodeMap.clear();
    this.renderedOrder = [];
    this.runningToolBlocks = [];
    this.runningMindSyncBlocks = [];
  }

  private createAssistantMarkdownNode(
    id: string,
    theme: TuiThemeTokens,
    content: string,
    streaming: boolean,
    maxWidth: number,
  ): MarkdownRenderable {
    return createStreamMarkdownNode({
      ctx: this.ctx,
      id,
      theme,
      syntaxStyle: this.syntaxStyle,
      content,
      streaming,
      maxWidth,
      onCtrlClickLink: (displayText, url) => this.handleChildCtrlClickLink(displayText, url),
      onHoverLinkChange: (link, ctrlActive) => this.handleChildHoverLinkChange(link, ctrlActive),
    });
  }

  private createExpandableBox(
    id: string,
    maxWidth: number,
    canExpand: boolean,
  ): BoxRenderable {
    let downPos: { readonly x: number; readonly y: number } | null = null;
    return new BoxRenderable(this.ctx, {
      id,
      maxWidth,
      flexDirection: "column",
      ...(canExpand
        ? {
            onMouseDown: (event: MouseEvent) => {
              if (this.autoscrollActive) {
                downPos = null;
                return;
              }
              if (event.button === 0 && !event.modifiers.ctrl) {
                downPos = { x: event.x, y: event.y };
              } else {
                downPos = null;
              }
            },
            onMouseUp: (event: MouseEvent) => {
              if (this.autoscrollActive) {
                downPos = null;
                return;
              }
              if (!downPos || event.button !== 0 || event.modifiers.ctrl) {
                downPos = null;
                return;
              }
              const moved =
                Math.abs(event.x - downPos.x) > 1 || Math.abs(event.y - downPos.y) > 1;
              downPos = null;
              if (moved) return;
              const selectedText = this.renderer.getSelection()?.getSelectedText() ?? "";
              if (selectedText.length > 0) return;
              this.callbacks.onToggleMessageExpand(id);
            },
          }
        : {}),
    });
  }

  private populateExpandableMessageBox(
    box: BoxRenderable,
    item: Extract<TuiMessageItem, { readonly kind: "trigger" | "notice" | "error" }>,
    theme: TuiThemeTokens,
  ): void {
    const children = [...box.getChildren()];
    for (const child of children) {
      box.remove(child);
      child.destroy();
    }

    if (item.kind === "trigger") {
      box.backgroundColor = theme.warningSoft;
      box.paddingLeft = 1;
      box.paddingRight = 1;
      const bar = fg(theme.warning)(TUI_GLYPHS.approvalBar);
      const hasDetail = Boolean(item.detail && item.detail.trim().length > 0);
      box.add(
        new TextRenderable(this.ctx, {
          id: `${item.id}-t`,
          content: styledLine([
            bar,
            plainChunk(" "),
            bold(fg(theme.warning)(`${TUI_GLYPHS.trigger} ${item.summary}`)),
            ...(hasDetail && !item.expanded ? [plainChunk(" "), fg(theme.inkMuted)("▸")] : []),
          ]),
          wrapMode: "word",
        }),
      );
      if (item.expanded && item.detail) {
        const detailLines = item.detail.split("\n");
        for (let li = 0; li < detailLines.length; li++) {
          const lineText = detailLines[li] ?? "";
          box.add(
            new TextRenderable(this.ctx, {
              id: `${item.id}-td-${li}`,
              content: styledLine([bar, plainChunk(" "), fg(theme.ink)(lineText)]),
              wrapMode: "word",
            }),
          );
        }
      }
      return;
    }

    if (item.kind === "notice") {
      const isScheduler = item.source.toLowerCase() === "scheduler";
      if (isScheduler) {
        box.backgroundColor = theme.warningSoft;
        box.paddingLeft = 1;
        box.paddingRight = 1;
        const bar = fg(theme.warning)(TUI_GLYPHS.approvalBar);
        const hasBody = Boolean(item.body && item.body.length > 0);
        const hasDetail = hasBody || Boolean(item.url);
        box.add(
          new TextRenderable(this.ctx, {
            id: `${item.id}-n`,
            content: styledLine([
              bar,
              plainChunk(" "),
              bold(fg(theme.warning)(`${TUI_GLYPHS.trigger} ${item.title}`)),
              ...(hasDetail && !item.expanded ? [plainChunk(" "), fg(theme.inkMuted)("▸")] : []),
            ]),
            wrapMode: "word",
          }),
        );
        if (item.expanded && item.body) {
          const bodyLines = item.body.split("\n");
          for (let li = 0; li < bodyLines.length; li++) {
            const lineText = bodyLines[li] ?? "";
            box.add(
              new TextRenderable(this.ctx, {
                id: `${item.id}-b-${li}`,
                content: styledLine([bar, plainChunk(" "), fg(theme.ink)(lineText)]),
                wrapMode: "word",
              }),
            );
          }
        }
        if (item.expanded && item.url) {
          box.add(
            createClickableLinkText({
              ctx: this.ctx,
              id: `${item.id}-url`,
              theme,
              label: item.url,
              url: item.url,
              onCtrlClick: (displayText, url) => this.handleChildCtrlClickLink(displayText, url),
              onHoverChange: (link, ctrlActive) => this.handleChildHoverLinkChange(link, ctrlActive),
            }),
          );
        }
        return;
      }

      const color =
        item.level === "action_required"
          ? theme.warning
          : item.level === "warning"
            ? theme.danger
            : theme.inkMuted;
      const hasBody = Boolean(item.body && item.body.length > 0);
      const hasDetail = hasBody || Boolean(item.url);
      const hasMultilineBody = Boolean(item.expanded && item.body && item.body.includes("\n"));
      box.add(
        new TextRenderable(this.ctx, {
          id: `${item.id}-n`,
          content: styledLine([
            fg(color)(`${TUI_GLYPHS.notice} ${item.source} · ${item.title}`),
            ...(hasDetail && !item.expanded ? [plainChunk(" "), fg(theme.inkMuted)("▸")] : []),
            ...(item.expanded && item.body && !hasMultilineBody
              ? [plainChunk("  "), fg(theme.inkSecondary)(item.body)]
              : []),
          ]),
          wrapMode: "word",
        }),
      );
      if (hasMultilineBody && item.body) {
        const bodyLines = item.body.split("\n");
        for (let li = 0; li < bodyLines.length; li++) {
          const lineText = bodyLines[li] ?? "";
          box.add(
            new TextRenderable(this.ctx, {
              id: `${item.id}-b-${li}`,
              content: styledLine([plainChunk("  "), fg(theme.inkSecondary)(lineText)]),
              wrapMode: "word",
            }),
          );
        }
      }
      if (item.expanded && item.url) {
        box.add(
          createClickableLinkText({
            ctx: this.ctx,
            id: `${item.id}-url`,
            theme,
            label: item.url,
            url: item.url,
            onCtrlClick: (displayText, url) => this.handleChildCtrlClickLink(displayText, url),
            onHoverChange: (link, ctrlActive) => this.handleChildHoverLinkChange(link, ctrlActive),
          }),
        );
      }
      return;
    }

    const hasDetail = Boolean(
      item.detail &&
        item.detail.trim().length > 0 &&
        (item.detail.trim() !== item.summary.trim() || item.detail.includes("\n")),
    );
    box.add(
      new TextRenderable(this.ctx, {
        id: `${item.id}-e`,
        content: styledLine([
          fg(theme.danger)(`${TUI_GLYPHS.failure} ${item.summary}`),
          ...(hasDetail && !item.expanded ? [plainChunk(" "), fg(theme.inkMuted)("▸")] : []),
        ]),
        wrapMode: "word",
      }),
    );
    if (item.expanded && hasDetail && item.detail) {
      const detailLines = item.detail.split("\n");
      for (let li = 0; li < detailLines.length; li++) {
        const lineText = detailLines[li] ?? "";
        box.add(
          new TextRenderable(this.ctx, {
            id: `${item.id}-ed-${li}`,
            content: styledLine([plainChunk("  "), fg(theme.inkSecondary)(lineText)]),
            wrapMode: "word",
          }),
        );
      }
    }
  }

  private createMessageNode(
    item: RenderableMessageBlock,
    theme: TuiThemeTokens,
    nowMs: number,
    elapsedMs: number,
    reducedMotion: boolean,
    toolDetailsExpanded: boolean,
    maxWidth: number,
  ): BoxRenderable | MarkdownRenderable {
    switch (item.kind) {
      case "human":
        return createHumanMessageBlock({
          ctx: this.ctx,
          id: item.id,
          theme,
          text: item.text,
          attachmentLabels: item.attachmentLabels,
          maxWidth,
        });

      case "trigger": {
        const box = this.createExpandableBox(
          item.id,
          maxWidth,
          Boolean(item.detail && item.detail.trim().length > 0),
        );
        this.populateExpandableMessageBox(box, item, theme);
        return box;
      }

      case "thinking":
        return createThinkingDetailBlock({
          ctx: this.ctx,
          id: item.id,
          theme,
          content: item.content,
          maxWidth,
        });

      case "assistant":
        return this.createAssistantMarkdownNode(
          item.id,
          theme,
          item.content,
          item.streaming,
          maxWidth,
        );

      case "tool_group":
        return createToolGroupBlock({
          ctx: this.ctx,
          id: item.id,
          theme,
          items: item.items,
          expanded: toolDetailsExpanded,
          spinnerGlyph: computeSpinnerGlyph(elapsedMs, reducedMotion),
          maxWidth,
          onCtrlClickLink: (displayText, url) => this.handleChildCtrlClickLink(displayText, url),
          onHoverLinkChange: (link, ctrlActive) => this.handleChildHoverLinkChange(link, ctrlActive),
        });

      case "notice": {
        const box = this.createExpandableBox(
          item.id,
          maxWidth,
          Boolean((item.body && item.body.length > 0) || item.url),
        );
        this.populateExpandableMessageBox(box, item, theme);
        return box;
      }

      case "compaction": {
        const box = new BoxRenderable(this.ctx, {
          id: item.id,
          maxWidth,
          flexDirection: "column",
        });
        box.add(
          new TextRenderable(this.ctx, {
            id: `${item.id}-c`,
            content: styledLine([
              fg(theme.inkMuted)(`· ${item.summary}`),
            ]),
          }),
        );
        return box;
      }

      case "mind_sync": {
        const box = new BoxRenderable(this.ctx, {
          id: item.id,
          maxWidth,
          flexDirection: "column",
        });
        box.add(
          new TextRenderable(this.ctx, {
            id: `${item.id}-ms`,
            content: this.buildMindSyncStyledLine(item, theme, nowMs, elapsedMs, reducedMotion),
            wrapMode: "word",
          }),
        );
        return box;
      }

      case "error": {
        const box = this.createExpandableBox(
          item.id,
          maxWidth,
          Boolean(item.detail && item.detail.trim().length > 0),
        );
        this.populateExpandableMessageBox(box, item, theme);
        return box;
      }
    }
  }

  renderState(state: TuiState, nowMs: number, elapsedMs: number): void {
    const theme = this.applyThemeIfNeeded(state.themeId);
    const maxWidth = this.getProseWidth();
    this.lastRenderedState = state;
    this.lastRenderedNowMs = nowMs;
    this.autoscrollActive = state.autoscroll !== null;
    if (this.autoscrollActive) {
      this.clearHoveredLink(false);
    }

    if (state.lifecycleStage === "booting" || state.lifecycleStage === "exiting") {
      this.clearHoveredLink(false);
      this.lastOverlayLayoutSig = "";
      const stageElapsedMs = Math.max(0, nowMs - state.stageStartedAtMs);
      this.splashContainer.visible = true;
      this.scrollBox.visible = false;
      this.herdrView.scrollBox.visible = false;
      this.mindDocView.container.visible = false;
      this.unreadHintText.visible = false;
      this.queuePreviewText.visible = false;
      this.attachmentsRow.visible = false;
      this.suggestBox.visible = false;
      this.composerRow.visible = false;
      this.footerRow.visible = false;
      this.splashBottomSpacer.visible = true;
      if (this.overlayNode) {
        this.renderer.root.remove(this.overlayNode);
        this.overlayNode.destroyRecursively();
        this.overlayNode = null;
      }
      this.splashLogoText.content =
        state.lifecycleStage === "booting"
          ? renderBootLogoStyledText(theme, stageElapsedMs, state.reducedMotion)
          : renderExitLogoStyledText(theme, stageElapsedMs, state.reducedMotion);
      this.splashWordmarkText.content = renderWordmarkStyledText(
        theme,
        state.lifecycleStage,
        stageElapsedMs,
        state.reducedMotion,
      );
      return;
    }

    this.splashBottomSpacer.visible = false;
    this.footerRow.visible = true;

    const inMindDoc = state.mindDoc !== null;
    const inHerdr = !inMindDoc && state.herdrSession !== null;
    if (maxWidth !== this.lastProseWidth) {
      this.lastProseWidth = maxWidth;
      for (const entry of this.messageNodeMap.values()) {
        entry.node.maxWidth = maxWidth;
      }
    }
    const showSplash =
      !inMindDoc &&
      !inHerdr &&
      !state.splashDismissed &&
      state.messages.length === 0 &&
      state.pendingApprovals.length === 0;

    const nextSurface: "splash" | "main" | "herdr" | "mind_doc" = inMindDoc
      ? "mind_doc"
      : inHerdr
        ? "herdr"
        : showSplash
          ? "splash"
          : "main";
    if (nextSurface !== this.lastViewSurface) {
      this.lastViewSurface = nextSurface;
      this.clearHoveredLink(false);
    }

    const wasMainHidden = !this.scrollBox.visible;
    this.splashContainer.visible = showSplash;
    this.scrollBox.visible = !inMindDoc && !inHerdr && !showSplash;
    this.herdrView.scrollBox.visible = inHerdr;
    this.mindDocView.container.visible = inMindDoc;

    if (inMindDoc && state.mindDoc) {
      this.mindDocView.renderDoc({
        doc: state.mindDoc,
        theme,
        maxWidth,
      });
      this.unreadHintText.visible = false;
      this.queuePreviewText.visible = false;
      this.attachmentsRow.visible = false;
      this.suggestBox.visible = false;
      this.composerRow.visible = false;
      this.syncFooter(state, theme, nowMs);
      this.syncOverlay(state, theme, nowMs);
      return;
    }

    this.composerRow.visible = true;

    if (inHerdr && state.herdrSession) {
      this.herdrView.renderSession({
        session: state.herdrSession,
        focusLayer: state.focusLayer,
        theme,
        elapsedMs,
        reducedMotion: state.reducedMotion,
        toolDetailsExpanded: state.toolDetailsExpanded,
        maxWidth,
        terminalWidth: this.renderer.width || this.renderer.terminalWidth,
        terminalHeight: this.renderer.height || this.renderer.terminalHeight,
      });
      const nextPlaceholder = state.herdrSession.exited
        ? "外部助手已退出，按 Esc 返回主会话…"
        : null;
      if (this.editor.placeholder !== nextPlaceholder) {
        this.editor.placeholder = nextPlaceholder;
      }
    } else {
      if (this.editor.placeholder !== null) {
        this.editor.placeholder = null;
      }
      if (showSplash) {
        this.splashLogoText.content = renderSteadyLogoCanvasStyledText(
          theme,
          elapsedMs,
          state.reducedMotion,
        );
        this.splashWordmarkText.content = renderWordmarkStyledText(
          theme,
          "ready",
          elapsedMs,
          state.reducedMotion,
        );
      } else {
        const prevCount = this.renderedOrder.length;
        const prevFirstId = this.renderedOrder[0];
        this.syncMessages(state, theme, nowMs, elapsedMs, maxWidth);
        const prependedOlder =
          prevFirstId !== undefined &&
          this.renderedOrder.length > prevCount &&
          this.renderedOrder[0] !== prevFirstId;
        if (
          !prependedOlder &&
          state.scrollPinnedBottom &&
          (wasMainHidden || this.renderedOrder.length !== prevCount)
        ) {
          this.scrollBox.scrollTo(Number.POSITIVE_INFINITY);
        }
      }
    }

    const nextEditorHeight = Math.max(1, Math.min(6, this.editor.lineCount));
    if (this.editor.height !== nextEditorHeight) {
      this.editor.height = nextEditorHeight;
    }

    this.unreadHintText.visible = inHerdr
      ? Boolean(state.herdrSession?.hasUnreadBelow)
      : !showSplash && state.hasUnreadBelow;

    const activeQueue = inHerdr && state.herdrSession
      ? (state.herdrQueues[state.herdrSession.queueKey] ?? [])
      : state.localQueue;
    if (activeQueue.length > 0) {
      const latest = activeQueue[activeQueue.length - 1];
      const countSuffix = activeQueue.length > 1 ? ` (+${activeQueue.length - 1})` : "";
      const latestText = latest ? latest.text.replace(/\s+/g, " ").trim().slice(0, 64) : "";
      const latestAttachments = latest?.attachments ?? [];
      const attachmentTag =
        latestAttachments.length === 0
          ? ""
          : latestAttachments.length === 1
            ? `[${latestAttachments[0]!.label}]`
            : `[${latestAttachments[0]!.label} +${latestAttachments.length - 1}]`;
      const preview =
        latestText.length > 0 && attachmentTag.length > 0
          ? `${latestText} ${attachmentTag}`
          : latestText.length > 0
            ? latestText
            : attachmentTag;
      const queueLabel = `${TUI_GLYPHS.queued} 排队 · ${preview}${countSuffix}`;
      const queueSig = `${theme.id}|${queueLabel}`;
      if (!this.queuePreviewText.visible) {
        this.queuePreviewText.visible = true;
      }
      if (this.lastQueuePreviewSig !== queueSig) {
        this.queuePreviewText.content = styledLine([fg(theme.inkMuted)(queueLabel)]);
        this.lastQueuePreviewSig = queueSig;
      }
    } else if (this.queuePreviewText.visible) {
      this.queuePreviewText.visible = false;
      this.lastQueuePreviewSig = "";
    }

    this.syncAttachments(state, theme);
    this.syncSuggest(state, theme);
    this.syncFooter(state, theme, nowMs);
    this.syncOverlay(state, theme, nowMs);
  }

  private buildMindSyncStyledLine(
    item: Extract<TuiMessageItem, { readonly kind: "mind_sync" }>,
    theme: TuiThemeTokens,
    nowMs: number,
    elapsedMs: number,
    reducedMotion: boolean,
  ): ReturnType<typeof styledLine> {
    const running = item.phase === "daydream" || item.phase === "external_sync";
    if (!running) {
      const glyph = item.phase === "completed" ? TUI_GLYPHS.success : TUI_GLYPHS.failure;
      const glyphColor = item.phase === "completed" ? theme.success : theme.danger;
      const textColor =
        item.phase === "failed"
          ? theme.danger
          : item.mode === "sealed_auto"
            ? theme.inkMuted
            : theme.inkSecondary;
      return styledLine([
        fg(glyphColor)(glyph),
        plainChunk(" "),
        fg(textColor)(formatMindSyncMessageText(item, nowMs)),
      ]);
    }

    const spinner = computeSpinnerGlyph(elapsedMs, reducedMotion);
    const label =
      item.phase === "external_sync"
        ? item.mode === "sealed_auto"
          ? "后台核对外部历史中"
          : "核对外部历史中"
        : item.mode === "sealed_auto"
          ? "后台记忆整理中"
          : "记忆整理中";
    const totalUnits = item.phase === "daydream" ? (item.totalBatches ?? 0) : 0;
    const completedUnits =
      item.phase === "daydream"
        ? Math.max(
            0,
            item.processedBatches,
            item.batchIndex !== undefined ? item.batchIndex - 1 : 0,
          )
        : 0;
    const trackChunks = renderFineProgressTrackChunks({
      theme,
      width: 16,
      completedUnits,
      totalUnits,
      elapsedMs,
      reducedMotion,
    });
    const elapsedSec = Math.max(0, Math.floor((nowMs - item.startedAtMs) / 1000));
    const countText =
      item.phase === "daydream" &&
      item.totalBatches !== undefined &&
      item.totalBatches > 0 &&
      item.batchIndex !== undefined &&
      item.batchIndex > 0
        ? `${item.batchIndex}/${item.totalBatches}`
        : "";
    const metaText = countText.length > 0 ? `${countText} · ${elapsedSec}s` : `${elapsedSec}s`;
    const labelColor = item.mode === "sealed_auto" ? theme.inkMuted : theme.inkSecondary;

    return styledLine([
      fg(theme.accent)(spinner),
      plainChunk(" "),
      fg(labelColor)(label),
      plainChunk("   "),
      ...trackChunks,
      plainChunk("   "),
      fg(theme.inkMuted)(metaText),
    ]);
  }

  private getMindSyncSignature(
    item: Extract<TuiMessageItem, { readonly kind: "mind_sync" }>,
    nowMs: number,
    elapsedMs: number,
    reducedMotion: boolean,
  ): string {
    const running = item.phase === "daydream" || item.phase === "external_sync";
    if (!running) {
      return `${item.mode}|${item.phase}|${formatMindSyncMessageText(item, nowMs)}`;
    }
    const spinner = computeSpinnerGlyph(elapsedMs, reducedMotion);
    const trackStep = reducedMotion ? 0 : Math.floor(Math.max(0, elapsedMs) / 80);
    const elapsedSec = Math.max(0, Math.floor((nowMs - item.startedAtMs) / 1000));
    return `${item.mode}|${item.phase}|${item.batchIndex ?? ""}|${item.totalBatches ?? ""}|${item.processedBatches}|${spinner}|${trackStep}|${elapsedSec}`;
  }

  private buildThinkingStyledText(
    state: TuiState,
    theme: TuiThemeTokens,
    nowMs: number,
    elapsedMs: number,
    maxWidth: number,
  ): ReturnType<typeof renderThinkingLineStyledText> {
    const durationSec =
      state.thinkingStartedAtMs !== null
        ? Math.max(0, Math.floor((nowMs - state.thinkingStartedAtMs) / 1000))
        : 0;
    return renderThinkingLineStyledText({
      theme,
      summary: state.thinkingSummary,
      elapsedMs,
      durationSec,
      reducedMotion: state.reducedMotion,
      maxWidth,
    });
  }

  private getThinkingSignature(
    state: TuiState,
    nowMs: number,
    elapsedMs: number,
    maxWidth: number,
  ): string {
    const durationSec =
      state.thinkingStartedAtMs !== null
        ? Math.max(0, Math.floor((nowMs - state.thinkingStartedAtMs) / 1000))
        : 0;
    const animStep = state.reducedMotion ? 0 : Math.floor(Math.max(0, elapsedMs) / 70);
    return `${state.themeId}|${state.thinkingSummary ?? ""}|${durationSec}|${animStep}|${maxWidth}`;
  }

  renderAnimationTick(state: TuiState, nowMs: number, elapsedMs: number): void {
    const theme = getTuiTheme(state.themeId);
    this.lastRenderedState = state;
    this.lastRenderedNowMs = nowMs;

    if (state.lifecycleStage === "booting" || state.lifecycleStage === "exiting") {
      const stageElapsedMs = Math.max(0, nowMs - state.stageStartedAtMs);
      this.splashLogoText.content =
        state.lifecycleStage === "booting"
          ? renderBootLogoStyledText(theme, stageElapsedMs, state.reducedMotion)
          : renderExitLogoStyledText(theme, stageElapsedMs, state.reducedMotion);
      this.splashWordmarkText.content = renderWordmarkStyledText(
        theme,
        state.lifecycleStage,
        stageElapsedMs,
        state.reducedMotion,
      );
      return;
    }

    if (state.autoscroll !== null) {
      this.stepAutoscroll(state.autoscroll);
    }

    const showSplash =
      state.mindDoc === null &&
      state.herdrSession === null &&
      !state.splashDismissed &&
      state.messages.length === 0 &&
      state.pendingApprovals.length === 0;
    if (showSplash) {
      this.splashLogoText.content = renderSteadyLogoCanvasStyledText(
        theme,
        elapsedMs,
        state.reducedMotion,
      );
    } else if (state.herdrSession === null) {
      const spinnerGlyph = computeSpinnerGlyph(elapsedMs, state.reducedMotion);
      const maxWidth = this.getProseWidth();
      if (this.runningToolBlocks.length > 0) {
        const liveRunningToolIds = new Set<string>();
        for (const msg of state.messages) {
          if (msg.kind === "tool" && msg.status === "running") {
            liveRunningToolIds.add(msg.id);
          }
        }
        for (const block of this.runningToolBlocks) {
          if (!block.items.some((item) => item.status === "running" && liveRunningToolIds.has(item.id))) {
            continue;
          }
          const existing = this.messageNodeMap.get(block.id);
          if (!existing || existing.kind !== "tool_group") continue;
          const structureSig = `${theme.id}|${buildToolGroupStructureSignature(
            block.items,
            state.toolDetailsExpanded,
            maxWidth,
          )}`;
          const signature = `${theme.id}|${buildToolGroupSignature(
            block.items,
            state.toolDetailsExpanded,
            spinnerGlyph,
            maxWidth,
          )}`;
          if (existing.toolSignature !== signature) {
            updateToolGroupBlock(existing.node as BoxRenderable, {
              ctx: this.ctx,
              id: block.id,
              theme,
              items: block.items,
              expanded: state.toolDetailsExpanded,
              spinnerGlyph,
              maxWidth,
              spinnerOnly: existing.toolStructureSignature === structureSig,
              onCtrlClickLink: (displayText, url) => this.handleChildCtrlClickLink(displayText, url),
              onHoverLinkChange: (link, ctrlActive) =>
                this.handleChildHoverLinkChange(link, ctrlActive),
            });
            existing.toolSignature = signature;
            existing.toolStructureSignature = structureSig;
          }
        }
      }
      if (state.thinkingLine !== null && this.thinkingNode) {
        const nextThinkingSig = this.getThinkingSignature(state, nowMs, elapsedMs, maxWidth);
        if (this.lastThinkingSignature !== nextThinkingSig) {
          this.thinkingNode.content = this.buildThinkingStyledText(
            state,
            theme,
            nowMs,
            elapsedMs,
            maxWidth,
          );
          this.lastThinkingSignature = nextThinkingSig;
        }
      }
      for (const item of this.runningMindSyncBlocks) {
        const existing = this.messageNodeMap.get(item.id);
        if (!existing || existing.kind !== "mind_sync") continue;
        const signature = this.getMindSyncSignature(item, nowMs, elapsedMs, state.reducedMotion);
        if (existing.mindSyncSignature !== signature) {
          const textNode = (existing.node as BoxRenderable)
            .getChildren()
            .find((child) => child.id === `${item.id}-ms`);
          if (textNode instanceof TextRenderable) {
            textNode.content = this.buildMindSyncStyledLine(
              item,
              theme,
              nowMs,
              elapsedMs,
              state.reducedMotion,
            );
          }
          existing.mindSyncSignature = signature;
        }
      }
    } else if (state.herdrSession !== null && state.mindDoc === null) {
      this.herdrView.renderAnimationTick({
        session: state.herdrSession,
        theme,
        elapsedMs,
        reducedMotion: state.reducedMotion,
        maxWidth: this.getProseWidth(),
      });
    }
    this.syncFooter(state, theme, nowMs);
    if (state.overlay && state.overlay.kind === "mcp" && state.overlay.mcpAuthPrompt) {
      this.syncOverlay(state, theme, nowMs);
    }
  }

  private syncLoadOlderNode(hiddenCount: number, theme: TuiThemeTokens, maxWidth: number): void {
    if (hiddenCount <= 0) {
      this.removeLoadOlderNode();
      return;
    }
    const label = `↑ 向上滚动或点击加载更早消息（还有 ${hiddenCount} 条）`;
    if (this.loadOlderNode && this.loadOlderTextNode) {
      this.loadOlderNode.maxWidth = maxWidth;
      if (this.lastLoadOlderText !== label) {
        this.loadOlderTextNode.content = styledLine([fg(theme.inkMuted)(label)]);
        this.lastLoadOlderText = label;
      }
      return;
    }
    const box = new BoxRenderable(this.ctx, {
      id: "tui-load-older-box",
      maxWidth,
      marginBottom: 1,
      flexDirection: "column",
      onMouseDown: (event: MouseEvent) => {
        if (this.autoscrollActive) return;
        if (event.button === 0) {
          event.preventDefault();
          event.stopPropagation();
          this.callbacks.onRequestLoadOlderMainHistory?.();
        }
      },
    });
    const text = new TextRenderable(this.ctx, {
      id: "tui-load-older-text",
      content: styledLine([fg(theme.inkMuted)(label)]),
      wrapMode: "none",
    });
    box.add(text);
    this.loadOlderNode = box;
    this.loadOlderTextNode = text;
    this.lastLoadOlderText = label;
    const firstChild = this.scrollBox.getChildren()[0];
    if (firstChild) {
      this.scrollBox.insertBefore(box, firstChild);
    } else {
      this.scrollBox.add(box);
    }
  }

  private syncMessages(
    state: TuiState,
    theme: TuiThemeTokens,
    nowMs: number,
    elapsedMs: number,
    maxWidth: number,
  ): void {
    const toggledToolDetails = this.lastToolDetailsExpanded !== state.toolDetailsExpanded;
    if (toggledToolDetails) {
      this.clearHoveredLink(false);
    }
    const allBlocks = buildRenderableMessageBlocks(state.messages, state.toolDetailsExpanded);
    if (
      state.hostReady &&
      this.windowStartIndex !== null &&
      this.windowStartIndex > 0 &&
      toggledToolDetails
    ) {
      const anchorId = this.renderedOrder.find((id) => allBlocks.some((b) => b.id === id));
      if (anchorId !== undefined) {
        const relocated = allBlocks.findIndex((b) => b.id === anchorId);
        if (relocated >= 0) {
          this.windowStartIndex = relocated;
        }
      }
    }
    this.lastToolDetailsExpanded = state.toolDetailsExpanded;
    const windowSlice = computeMessageWindowSlice(
      allBlocks.length,
      state.hostReady ? this.windowStartIndex : null,
    );
    if (state.hostReady) {
      this.windowStartIndex = allBlocks.length > 0 ? windowSlice.startIndex : null;
    }
    const blocks =
      windowSlice.startIndex > 0 ? allBlocks.slice(windowSlice.startIndex) : allBlocks;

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

    let orderAligned = true;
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

    let viewportAnchorNode: BoxRenderable | MarkdownRenderable | undefined;
    if (orderAligned && this.pendingPrependAnchorRelease === null) {
      if (prependOffset > 0 && prevFirstId !== undefined) {
        viewportAnchorNode = this.messageNodeMap.get(prevFirstId)?.node;
      } else if (toggledToolDetails && !state.scrollPinnedBottom && survivingRenderedOrder.length > 0) {
        const viewportTop = this.scrollBox.y;
        const visibleId =
          survivingRenderedOrder.find((id) => {
            const node = this.messageNodeMap.get(id)?.node;
            return node !== undefined && node.y + Math.max(1, node.height) > viewportTop;
          }) ?? survivingRenderedOrder[0];
        if (visibleId !== undefined) {
          viewportAnchorNode = this.messageNodeMap.get(visibleId)?.node;
        }
      }
    }
    if (viewportAnchorNode) {
      const release = this.scrollBox.anchor(viewportAnchorNode);
      this.pendingPrependAnchorRelease = release;
      this.scrollBox.afterLayout(() => {
        if (this.pendingPrependAnchorRelease === release) {
          this.pendingPrependAnchorRelease = null;
          release();
          this.syncPinnedState();
        }
      });
    }

    if (!orderAligned) {
      this.clearMessageNodes();
    } else {
      for (const id of this.renderedOrder) {
        if (!nextIds.has(id)) {
          const entry = this.messageNodeMap.get(id);
          if (entry) {
            this.scrollBox.remove(entry.node);
            entry.node.destroyRecursively();
            this.messageNodeMap.delete(id);
          }
        }
      }
    }

    const spinnerGlyph = computeSpinnerGlyph(elapsedMs, state.reducedMotion);
    this.syncLoadOlderNode(windowSlice.hiddenCount, theme, maxWidth);

    const registerBlockEntry = (
      block: RenderableMessageBlock,
      node: BoxRenderable | MarkdownRenderable,
    ): void => {
      const entry: {
        readonly kind: RenderableMessageBlock["kind"];
        readonly node: BoxRenderable | MarkdownRenderable;
        toolSignature?: string;
        toolStructureSignature?: string;
        mindSyncSignature?: string;
        expandSignature?: string;
      } = { kind: block.kind, node };
      if (block.kind === "tool_group") {
        entry.toolSignature = `${theme.id}|${buildToolGroupSignature(
          block.items,
          state.toolDetailsExpanded,
          spinnerGlyph,
          maxWidth,
        )}`;
        entry.toolStructureSignature = `${theme.id}|${buildToolGroupStructureSignature(
          block.items,
          state.toolDetailsExpanded,
          maxWidth,
        )}`;
      } else if (block.kind === "mind_sync") {
        entry.mindSyncSignature = this.getMindSyncSignature(
          block,
          nowMs,
          elapsedMs,
          state.reducedMotion,
        );
      } else if (block.kind === "trigger" || block.kind === "notice" || block.kind === "error") {
        entry.expandSignature = `${block.expanded}`;
      }
      this.messageNodeMap.set(block.id, entry);
    };

    const nextRunningTools: Extract<RenderableMessageBlock, { readonly kind: "tool_group" }>[] = [];
    const nextRunningMindSyncs: Extract<TuiMessageItem, { readonly kind: "mind_sync" }>[] = [];

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (!block) continue;
      if (block.kind === "tool_group" && block.items.some((item) => item.status === "running")) {
        nextRunningTools.push(block);
      } else if (
        block.kind === "mind_sync" &&
        (block.phase === "daydream" || block.phase === "external_sync")
      ) {
        nextRunningMindSyncs.push(block);
      }
      const topGap = i === 0 ? 0 : 1;
      const existing = this.messageNodeMap.get(block.id);
      if (existing && existing.kind === "assistant" && block.kind === "assistant") {
        const md = existing.node as MarkdownRenderable;
        if (md.marginTop !== topGap) {
          md.marginTop = topGap;
        }
        if (md.content !== block.content) {
          md.content = block.content;
        }
        if (md.streaming !== block.streaming) {
          md.streaming = block.streaming;
        }
        continue;
      }
      if (existing && existing.kind === "tool_group" && block.kind === "tool_group") {
        if (existing.node.marginTop !== topGap) {
          existing.node.marginTop = topGap;
        }
        const structureSig = `${theme.id}|${buildToolGroupStructureSignature(
          block.items,
          state.toolDetailsExpanded,
          maxWidth,
        )}`;
        const signature = `${theme.id}|${buildToolGroupSignature(
          block.items,
          state.toolDetailsExpanded,
          spinnerGlyph,
          maxWidth,
        )}`;
        if (existing.toolSignature !== signature) {
          updateToolGroupBlock(existing.node as BoxRenderable, {
            ctx: this.ctx,
            id: block.id,
            theme,
            items: block.items,
            expanded: state.toolDetailsExpanded,
            spinnerGlyph,
            maxWidth,
            spinnerOnly: existing.toolStructureSignature === structureSig,
            onCtrlClickLink: (displayText, url) => this.handleChildCtrlClickLink(displayText, url),
            onHoverLinkChange: (link, ctrlActive) =>
              this.handleChildHoverLinkChange(link, ctrlActive),
          });
          existing.toolSignature = signature;
          existing.toolStructureSignature = structureSig;
        }
        continue;
      }
      if (existing && existing.kind === "mind_sync" && block.kind === "mind_sync") {
        if (existing.node.marginTop !== topGap) {
          existing.node.marginTop = topGap;
        }
        const signature = this.getMindSyncSignature(block, nowMs, elapsedMs, state.reducedMotion);
        if (existing.mindSyncSignature !== signature) {
          const textNode = (existing.node as BoxRenderable)
            .getChildren()
            .find((child) => child.id === `${block.id}-ms`);
          if (textNode instanceof TextRenderable) {
            textNode.content = this.buildMindSyncStyledLine(
              block,
              theme,
              nowMs,
              elapsedMs,
              state.reducedMotion,
            );
          }
          existing.mindSyncSignature = signature;
        }
        continue;
      }
      if (existing) {
        if (existing.node.marginTop !== topGap) {
          existing.node.marginTop = topGap;
        }
        if (
          (block.kind === "trigger" || block.kind === "notice" || block.kind === "error") &&
          existing.kind === block.kind
        ) {
          const nextSig = `${block.expanded}`;
          if (existing.expandSignature !== nextSig) {
            this.populateExpandableMessageBox(existing.node as BoxRenderable, block, theme);
            existing.expandSignature = nextSig;
          }
        }
        continue;
      }
      const node = this.createMessageNode(
        block,
        theme,
        nowMs,
        elapsedMs,
        state.reducedMotion,
        state.toolDetailsExpanded,
        maxWidth,
      );
      node.marginTop = topGap;
      registerBlockEntry(block, node);

      let insertBeforeNode: BoxRenderable | MarkdownRenderable | TextRenderable | null = null;
      for (let j = i + 1; j < blocks.length; j++) {
        const nextBlock = blocks[j];
        if (!nextBlock) continue;
        const mounted = this.messageNodeMap.get(nextBlock.id);
        if (mounted) {
          insertBeforeNode = mounted.node;
          break;
        }
      }
      if (!insertBeforeNode) {
        insertBeforeNode = this.thinkingNode ?? this.liveThinkingDetailNode ?? this.approvalNode;
      }
      if (insertBeforeNode) {
        this.scrollBox.insertBefore(node, insertBeforeNode);
      } else {
        this.scrollBox.add(node);
      }
    }
    this.renderedOrder = blocks.map((b) => b.id);
    this.runningToolBlocks = nextRunningTools;
    this.runningMindSyncBlocks = nextRunningMindSyncs;

    if (state.thinkingLine !== null) {
      const thinkingSig = this.getThinkingSignature(state, nowMs, elapsedMs, maxWidth);
      const thinkingTopGap = blocks.length > 0 ? 1 : 0;
      if (this.thinkingNode) {
        if (this.thinkingNode.marginTop !== thinkingTopGap) {
          this.thinkingNode.marginTop = thinkingTopGap;
        }
        if (this.lastThinkingSignature !== thinkingSig) {
          this.thinkingNode.content = this.buildThinkingStyledText(
            state,
            theme,
            nowMs,
            elapsedMs,
            maxWidth,
          );
          this.lastThinkingSignature = thinkingSig;
        }
      } else {
        this.thinkingNode = createThinkingLineNode(
          this.ctx,
          "tui-thinking-live",
          theme,
          this.buildThinkingStyledText(state, theme, nowMs, elapsedMs, maxWidth),
          "none",
        );
        this.thinkingNode.marginTop = thinkingTopGap;
        const thinkingAnchor = this.liveThinkingDetailNode ?? this.approvalNode;
        if (thinkingAnchor) {
          this.scrollBox.insertBefore(this.thinkingNode, thinkingAnchor);
        } else {
          this.scrollBox.add(this.thinkingNode);
        }
        this.lastThinkingSignature = thinkingSig;
      }

      const liveThinkingText = state.toolDetailsExpanded ? state.thinkingBuffer.trim() : "";
      if (liveThinkingText.length > 0) {
        const detailSig = `${state.themeId}|${maxWidth}|${liveThinkingText}`;
        if (!this.liveThinkingDetailNode) {
          this.liveThinkingDetailNode = createThinkingDetailBlock({
            ctx: this.ctx,
            id: "tui-thinking-live-detail",
            theme,
            content: liveThinkingText,
            maxWidth,
          });
          this.liveThinkingDetailNode.marginTop = 1;
          if (this.approvalNode) {
            this.scrollBox.insertBefore(this.liveThinkingDetailNode, this.approvalNode);
          } else {
            this.scrollBox.add(this.liveThinkingDetailNode);
          }
          this.lastLiveThinkingDetailSig = detailSig;
        } else if (this.lastLiveThinkingDetailSig !== detailSig) {
          updateThinkingDetailBlock(this.liveThinkingDetailNode, {
            ctx: this.ctx,
            id: "tui-thinking-live-detail",
            theme,
            content: liveThinkingText,
            maxWidth,
          });
          this.lastLiveThinkingDetailSig = detailSig;
        }
      } else {
        this.removeLiveThinkingDetailNode();
      }
    } else {
      this.removeLiveThinkingDetailNode();
      if (this.thinkingNode) {
        this.scrollBox.remove(this.thinkingNode);
        this.thinkingNode.destroyRecursively();
        this.thinkingNode = null;
        this.lastThinkingSignature = "";
      }
    }

    const firstApproval = state.pendingApprovals[0];
    if (firstApproval) {
      const req = firstApproval.request;
      const toolLabel = req.targetToolName ?? req.toolName;
      const enteringReason = state.focusLayer === "approval_reason";
      const allowSessionMemory = req.sessionMemoryAllowed && !req.forced;
      const approvalSig = [
        theme.id,
        firstApproval.approvalId,
        toolLabel,
        req.riskLevel,
        state.pendingApprovals.length,
        req.reasons.join("\u001f"),
        req.argumentsJson,
        allowSessionMemory ? "1" : "0",
        state.approvalExpanded ? "1" : "0",
        enteringReason ? "1" : "0",
        enteringReason ? state.approvalReasonDraft : "",
        maxWidth,
      ].join("|");
      if (!this.approvalNode || this.lastApprovalSignature !== approvalSig) {
        this.removeApprovalNode();
        this.approvalNode = createApprovalCardBlock({
          ctx: this.ctx,
          id: "tui-approval-card",
          theme,
          toolLabel,
          riskLevel: req.riskLevel,
          queueIndex: 1,
          queueTotal: state.pendingApprovals.length,
          reasons: req.reasons,
          argumentsJson: req.argumentsJson,
          allowSessionMemory,
          expanded: state.approvalExpanded,
          enteringReason,
          reasonDraft: state.approvalReasonDraft,
          maxWidth,
        });
        this.scrollBox.add(this.approvalNode);
        this.lastApprovalSignature = approvalSig;
      }
    } else {
      this.removeApprovalNode();
    }
  }

  private syncAttachments(state: TuiState, theme: TuiThemeTokens): void {
    const nextSig =
      state.attachments.length === 0
        ? ""
        : `${theme.id}|${state.attachments.map((att) => `${att.id}:${att.label}`).join("\u001f")}`;
    if (this.lastAttachmentsSig === nextSig) {
      const shouldBeVisible = state.attachments.length > 0;
      if (this.attachmentsRow.visible !== shouldBeVisible) {
        this.attachmentsRow.visible = shouldBeVisible;
      }
      return;
    }
    this.lastAttachmentsSig = nextSig;
    const children = [...this.attachmentsRow.getChildren()];
    for (const child of children) {
      this.attachmentsRow.remove(child);
      child.destroy();
    }
    if (state.attachments.length === 0) {
      this.attachmentsRow.visible = false;
      return;
    }
    this.attachmentsRow.visible = true;
    for (const att of state.attachments) {
      this.attachmentsRow.add(
        new TextRenderable(this.ctx, {
          id: `att-chip-${att.id}`,
          content: styledLine([
            fg(theme.inkSecondary)(`[${att.label} `),
            fg(theme.inkMuted)("×"),
            fg(theme.inkSecondary)("]"),
          ]),
          onMouseDown: (event: MouseEvent) => {
            if (event.button === 0) {
              event.preventDefault();
              this.callbacks.onClickRemoveAttachment(att.id);
            }
          },
        }),
      );
    }
  }

  private syncSuggest(state: TuiState, theme: TuiThemeTokens): void {
    if (!state.suggestMode || state.suggestItems.length === 0) {
      if (this.lastSuggestSig !== "" || this.suggestBox.visible) {
        const children = [...this.suggestBox.getChildren()];
        for (const child of children) {
          this.suggestBox.remove(child);
          child.destroyRecursively();
        }
        this.suggestBox.visible = false;
        this.suggestScrollOffset = 0;
        this.lastSuggestSig = "";
      }
      return;
    }
    const maxVisible = 8;
    const total = state.suggestItems.length;
    const clampedIdx = Math.max(0, Math.min(state.suggestSelectedIndex, total - 1));
    if (total <= maxVisible) {
      this.suggestScrollOffset = 0;
    } else {
      const maxOffset = total - maxVisible;
      if (clampedIdx < this.suggestScrollOffset) {
        this.suggestScrollOffset = clampedIdx;
      } else if (clampedIdx >= this.suggestScrollOffset + maxVisible) {
        this.suggestScrollOffset = clampedIdx - maxVisible + 1;
      }
      this.suggestScrollOffset = Math.max(0, Math.min(this.suggestScrollOffset, maxOffset));
    }
    const startIdx = this.suggestScrollOffset;
    const endIdx = Math.min(total, startIdx + maxVisible);
    const rowInnerWidth = Math.max(12, this.renderer.terminalWidth - TUI_LAYOUT.leftGutter * 2 - 6);
    const visibleSigParts: string[] = [];
    for (let i = startIdx; i < endIdx; i++) {
      const item = state.suggestItems[i];
      if (!item) continue;
      visibleSigParts.push(`${i === state.suggestSelectedIndex ? "1" : "0"}:${item.id}:${item.label}:${item.detail ?? ""}`);
    }
    const nextSuggestSig = `${theme.id}|${state.suggestMode}|${rowInnerWidth}|${startIdx}|${visibleSigParts.join("\u001f")}`;
    if (this.lastSuggestSig === nextSuggestSig && this.suggestBox.visible) {
      return;
    }
    this.lastSuggestSig = nextSuggestSig;
    const children = [...this.suggestBox.getChildren()];
    for (const child of children) {
      this.suggestBox.remove(child);
      child.destroyRecursively();
    }
    this.suggestBox.visible = true;

    for (let i = startIdx; i < endIdx; i++) {
      const item = state.suggestItems[i];
      if (!item) continue;
      const selected = i === state.suggestSelectedIndex;
      const row = new BoxRenderable(this.ctx, {
        id: `sug-${i}`,
        backgroundColor: selected ? theme.human : theme.surface,
        flexDirection: "row",
        justifyContent: "space-between",
        gap: 2,
        overflow: "hidden",
        paddingLeft: 1,
        paddingRight: 1,
      });
      const shownLabel =
        estimateDisplayWidth(item.label) > rowInnerWidth
          ? truncateToDisplayColumns(item.label, rowInnerWidth)
          : item.label;
      const shownLabelWidth = estimateDisplayWidth(shownLabel);
      row.add(
        new TextRenderable(this.ctx, {
          id: `sug-${i}-l`,
          flexShrink: 0,
          content: styledLine([
            selected ? bold(fg(theme.ink)(shownLabel)) : fg(theme.ink)(shownLabel),
          ]),
          wrapMode: "none",
        }),
      );
      if (item.detail) {
        const detailBudget = rowInnerWidth - shownLabelWidth - 2;
        if (detailBudget >= 4) {
          const clippedDetail = truncateToDisplayColumns(item.detail, detailBudget);
          row.add(
            new TextRenderable(this.ctx, {
              id: `sug-${i}-r`,
              flexShrink: 1,
              overflow: "hidden",
              content: styledLine([fg(theme.inkMuted)(clippedDetail)]),
              wrapMode: "none",
            }),
          );
        }
      }
      this.suggestBox.add(row);
    }
  }

  private syncFooter(
    state: TuiState,
    theme: TuiThemeTokens,
    nowMs: number,
  ): void {
    const vm = selectFooterViewModel(state, nowMs);

    const footerInnerWidth = Math.max(20, this.renderer.terminalWidth - TUI_LAYOUT.leftGutter * 2);
    const permissionWidth = estimateDisplayWidth(vm.permissionLabel);
    const minLeftReserve = 12;
    const alertBudget = Math.max(0, footerInnerWidth - minLeftReserve - permissionWidth - 5);

    const rightChunks: TextChunk[] = [];
    let rightPlainText = "";
    let usedAlertWidth = 0;
    let shownAlerts = 0;
    for (let i = 0; i < vm.alertItems.length; i++) {
      const alert = vm.alertItems[i];
      if (!alert) continue;
      const sep = shownAlerts > 0 ? " · " : "";
      const label = `${TUI_GLYPHS.notice} ${alert.text}`;
      const needed = estimateDisplayWidth(`${sep}${label}`);
      if (usedAlertWidth + needed > alertBudget) {
        const remainingCount = vm.alertItems.length - i;
        const summaryLabel = `${TUI_GLYPHS.notice} ${remainingCount} 提醒`;
        const summaryNeeded = estimateDisplayWidth(`${sep}${summaryLabel}`);
        if (usedAlertWidth + summaryNeeded <= alertBudget) {
          if (shownAlerts > 0) {
            rightChunks.push(fg(theme.inkMuted)(" · "));
            rightPlainText += " · ";
          }
          rightChunks.push(fg(theme.warning)(summaryLabel));
          rightPlainText += summaryLabel;
          usedAlertWidth += summaryNeeded;
        }
        break;
      }
      if (shownAlerts > 0) {
        rightChunks.push(fg(theme.inkMuted)(" · "));
        rightPlainText += " · ";
      }
      const col = alert.tone === "danger" ? theme.danger : theme.warning;
      rightChunks.push(fg(col)(label));
      rightPlainText += label;
      usedAlertWidth += needed;
      shownAlerts += 1;
    }
    if (rightChunks.length > 0) {
      rightChunks.push(fg(theme.inkMuted)(" · "));
      rightPlainText += " · ";
    }
    rightChunks.push(
      fg(vm.permissionTone === "warning" ? theme.warning : theme.inkMuted)(vm.permissionLabel),
    );
    rightPlainText += vm.permissionLabel;
    const nextFooterRightSig = `${theme.id}|${rightPlainText}|${vm.permissionTone}|${vm.alertItems.map((a) => `${a.tone}:${a.text}`).join(",")}`;
    if (this.lastFooterRightSig !== nextFooterRightSig) {
      updateTextNodeChunksIfChanged(this.footerRightText, rightChunks);
      this.lastFooterRightSig = nextFooterRightSig;
    }

    const rightWidth = estimateDisplayWidth(rightPlainText);
    const leftBudget = Math.max(8, footerInnerWidth - rightWidth - 2);
    if (
      (!vm.transientText || vm.transientText === "已复制") &&
      this.hoveredLink !== null &&
      leftBudget > 0
    ) {
      const preview = formatHoveredLinkFooterPreview(this.hoveredLink);
      const clippedPreview = truncateToDisplayColumns(preview.text, leftBudget);
      const previewSig = `${theme.id}|hover|${preview.tone}|${clippedPreview}`;
      if (this.lastFooterLeftSig !== previewSig) {
        updateTextNodeChunksIfChanged(this.footerLeftText, [
          bold(fg(preview.tone === "warning" ? theme.warning : theme.accent)(clippedPreview)),
        ]);
        this.lastFooterLeftSig = previewSig;
      }
      return;
    }

    const modeBannerLabel = vm.mindDocLabel ?? vm.herdrSessionLabel;
    const effortSuffix = vm.effortLabel ? ` · ${vm.effortLabel}` : "";
    const baseLeftLabel = modeBannerLabel ?? `amadeus · ${vm.modelLabel}${effortSuffix}`;
    const baseLeftColor = modeBannerLabel ? theme.accent : theme.inkMuted;
    const statusSuffix = modeBannerLabel ? null : vm.statusSuffix;
    const suffixText = statusSuffix ? ` · ${statusSuffix}` : "";

    const leftChunks: TextChunk[] = [];
    let remaining = leftBudget;

    if (vm.transientText && remaining > 0) {
      const baseWithSuffixWidth = estimateDisplayWidth(`${baseLeftLabel}${suffixText}`);
      const transientMax =
        remaining > baseWithSuffixWidth + 6
          ? remaining - baseWithSuffixWidth - 3
          : remaining;
      const clippedTransient = truncateToDisplayColumns(vm.transientText, transientMax);
      if (clippedTransient.length > 0) {
        leftChunks.push(fg(theme.warning)(clippedTransient));
        remaining -= estimateDisplayWidth(clippedTransient);
        if (remaining >= 6) {
          leftChunks.push(fg(theme.inkMuted)(" · "));
          remaining -= 3;
        } else {
          remaining = 0;
        }
      }
    }

    if (remaining > 0) {
      const clippedBase = truncateToDisplayColumns(baseLeftLabel, remaining);
      if (clippedBase.length > 0) {
        leftChunks.push(fg(baseLeftColor)(clippedBase));
        remaining -= estimateDisplayWidth(clippedBase);
      }
    }

    if (statusSuffix && remaining >= 4) {
      const clippedSuffix = truncateToDisplayColumns(statusSuffix, remaining - 3);
      if (clippedSuffix.length > 0) {
        leftChunks.push(
          fg(theme.inkMuted)(" · "),
          fg(vm.brandTone === "error" ? theme.danger : theme.inkMuted)(clippedSuffix),
        );
      }
    }

    const nextFooterLeftSig = `${theme.id}|${leftBudget}|${vm.brandTone}|${vm.transientText ?? ""}|${baseLeftLabel}|${statusSuffix ?? ""}`;
    if (this.lastFooterLeftSig !== nextFooterLeftSig) {
      updateTextNodeChunksIfChanged(this.footerLeftText, leftChunks);
      this.lastFooterLeftSig = nextFooterLeftSig;
    }
  }

  private syncOverlay(state: TuiState, theme: TuiThemeTokens, nowMs: number): void {
    const ov = state.overlay;
    const selectedMcpServer =
      ov && ov.kind === "mcp"
        ? ov.mcpServers[Math.max(0, Math.min(ov.selectedIndex, Math.max(0, ov.mcpServers.length - 1)))]
        : undefined;
    const nextOverlayLayoutSig = ov
      ? `${ov.kind}|${this.renderer.terminalWidth}x${this.renderer.terminalHeight}|${ov.statusLine ?? ""}|${ov.kind === "mcp" ? `${ov.mcpServers.length}:${ov.selectedIndex}:${selectedMcpServer?.lastError ?? ""}:${ov.mcpAuthPrompt?.verificationUrl ?? ""}` : ""}`
      : "";
    if (nextOverlayLayoutSig !== this.lastOverlayLayoutSig) {
      this.lastOverlayLayoutSig = nextOverlayLayoutSig;
      this.clearHoveredLink(true);
    }
    if (this.overlayNode) {
      this.clearHoveredLink(true);
      this.renderer.root.remove(this.overlayNode);
      this.overlayNode.destroyRecursively();
      this.overlayNode = null;
    }
    if (!state.overlay) return;
    this.overlayNode = buildOverlayRenderable({
      ctx: this.ctx,
      state,
      theme,
      nowMs,
      terminalWidth: this.renderer.terminalWidth,
      terminalHeight: this.renderer.terminalHeight,
      callbacks: {
        onCtrlClickLink: (displayText, url) => this.handleChildCtrlClickLink(displayText, url),
        onHoverLinkChange: (link, ctrlActive) => this.handleChildHoverLinkChange(link, ctrlActive),
        onBackdropMouseMove: (ctrlActive) => this.handleOverlayBackdropMouseMove(ctrlActive),
        onBackdropMouseDown: (ctrlActive) => this.handleOverlayBackdropMouseDown(ctrlActive),
        onBackdropMouseScroll: (ctrlActive) => this.handleOverlayBackdropMouseScroll(ctrlActive),
      },
    });
    if (this.overlayNode) {
      this.renderer.root.add(this.overlayNode);
    }
  }

  isHerdrBlockedCardVisible(expected?: {
    readonly address: string;
    readonly terminalInstanceId: string;
    readonly turn: number;
    readonly screenFingerprint: string;
  }): boolean {
    return this.herdrView.isBlockedCardFullyVisible(expected);
  }

  focusEditor(focused: boolean): void {
    if (focused) {
      this.editor.focus();
    } else {
      this.editor.blur();
    }
  }

  forwardKeyToEditor(key: KeyEvent): void {
    this.editor.handleKeyPress(key);
  }

  destroy(): void {
    this.pointerLink = null;
    this.pointerLinkTouchedThisMove = false;
    this.ctrlPressed = false;
    this.hoveredLink = null;
    this.setMousePointerIfNeeded("default");
    this.destroyed = true;
    this.renderer.removePostProcessFn(this.editorImePostProcess);
    this.callbacks.onResetTerminalThemeColors?.();
    if (this.overlayNode) {
      this.renderer.root.remove(this.overlayNode);
      this.overlayNode.destroyRecursively();
      this.overlayNode = null;
    }
    this.removeApprovalNode();
    this.clearMessageNodes();
    this.herdrView.destroy();
    this.mindDocView.destroy();
    this.syntaxStyle.destroy();
  }
}
