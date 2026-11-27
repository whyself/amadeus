import {
  bold,
  BoxRenderable,
  fg,
  MarkdownRenderable,
  ScrollBoxRenderable,
  TextareaRenderable,
  TextRenderable,
} from "@opentui/core";
import type {
  MarkdownInlineSpan,
  MouseEvent,
  RenderContext,
  SyntaxStyle,
  TextChunk,
} from "@opentui/core";
import type { TuiThemeTokens } from "../design/tokens.ts";
import type { MindDocViewState } from "../state/mind-doc.ts";
import { sanitizeUntrustedText } from "../state/sanitize.ts";
import { plainChunk, styledLine } from "../ui/primitives.ts";

export interface MindDocViewCallbacks {
  readonly onCtrlClickLink: (displayText: string, url: string) => void;
  readonly onEditorContentChange: () => void;
}

export class MindDocView {
  readonly container: BoxRenderable;
  readonly readScrollBox: ScrollBoxRenderable;
  readonly editEditor: TextareaRenderable;

  private readonly ctx: RenderContext;
  private readonly callbacks: MindDocViewCallbacks;
  private readonly bannerBox: BoxRenderable;
  private readonly bannerText: TextRenderable;
  private syntaxStyle: SyntaxStyle;
  private markdownNode: MarkdownRenderable | null = null;
  private emptyHintNode: TextRenderable | null = null;
  private renderedMarkdownSig: string | null = null;
  private activeDocId: string | null = null;
  private activeMode: "reading" | "editing" = "reading";
  private isSaving = false;

  constructor(
    ctx: RenderContext,
    theme: TuiThemeTokens,
    syntaxStyle: SyntaxStyle,
    callbacks: MindDocViewCallbacks,
  ) {
    this.ctx = ctx;
    this.syntaxStyle = syntaxStyle;
    this.callbacks = callbacks;

    this.container = new BoxRenderable(this.ctx, {
      id: "tui-mind-doc",
      visible: false,
      width: "100%",
      flexGrow: 1,
      flexShrink: 1,
      minHeight: 0,
      overflow: "hidden",
      flexDirection: "column",
      backgroundColor: theme.canvas,
    });

    this.bannerBox = new BoxRenderable(this.ctx, {
      id: "tui-mind-doc-banner",
      visible: false,
      width: "100%",
      flexShrink: 0,
      paddingLeft: 1,
      paddingRight: 1,
      marginBottom: 1,
      backgroundColor: theme.surface,
    });

    this.bannerText = new TextRenderable(this.ctx, {
      id: "tui-mind-doc-banner-text",
      content: "",
      wrapMode: "word",
    });
    this.bannerBox.add(this.bannerText);

    this.readScrollBox = new ScrollBoxRenderable(this.ctx, {
      id: "tui-mind-doc-read",
      visible: true,
      width: "100%",
      flexGrow: 1,
      flexShrink: 1,
      minHeight: 0,
      overflow: "hidden",
      flexDirection: "column",
      scrollY: true,
      scrollX: false,
      stickyScroll: false,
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
    });

    this.editEditor = new TextareaRenderable(this.ctx, {
      id: "tui-mind-doc-editor",
      visible: false,
      width: "100%",
      flexGrow: 1,
      flexShrink: 1,
      minHeight: 1,
      wrapMode: "word",
      backgroundColor: theme.canvas,
      focusedBackgroundColor: theme.canvas,
      textColor: theme.ink,
      focusedTextColor: theme.ink,
      selectionBg: theme.selectionBg,
      selectionFg: theme.selectionFg,
      placeholder: "开始编写 Markdown 文档…",
      placeholderColor: theme.inkMuted,
      cursorColor: theme.accent,
      onMouseDown: (event: MouseEvent) => {
        if (this.isSaving) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      onPaste: (event) => {
        if (this.isSaving) {
          event.preventDefault();
        }
      },
      onContentChange: () => {
        if (this.activeMode === "editing") {
          this.callbacks.onEditorContentChange();
        }
      },
    });

    this.container.add(this.bannerBox);
    this.container.add(this.readScrollBox);
    this.container.add(this.editEditor);
  }

  applyTheme(theme: TuiThemeTokens, syntaxStyle: SyntaxStyle): void {
    this.syntaxStyle = syntaxStyle;
    this.container.backgroundColor = theme.canvas;
    this.bannerBox.backgroundColor = theme.surface;
    this.readScrollBox.backgroundColor = theme.canvas;
    this.readScrollBox.verticalScrollbarOptions = {
      showArrows: false,
      trackOptions: {
        backgroundColor: theme.canvas,
        foregroundColor: theme.hairline,
      },
    };
    this.editEditor.backgroundColor = theme.canvas;
    this.editEditor.focusedBackgroundColor = theme.canvas;
    this.editEditor.textColor = theme.ink;
    this.editEditor.focusedTextColor = theme.ink;
    this.editEditor.selectionBg = theme.selectionBg;
    this.editEditor.selectionFg = theme.selectionFg;
    this.editEditor.placeholderColor = theme.inkMuted;
    this.editEditor.cursorColor = theme.accent;
    this.clearReadNodes();
  }

  private detachNode(node: MarkdownRenderable | TextRenderable): void {
    if (node.parent) {
      node.parent.remove(node);
    }
    node.destroy();
  }

  private clearReadNodes(): void {
    if (this.markdownNode) {
      this.detachNode(this.markdownNode);
      this.markdownNode = null;
    }
    if (this.emptyHintNode) {
      this.detachNode(this.emptyHintNode);
      this.emptyHintNode = null;
    }
    this.renderedMarkdownSig = null;
  }

  private createMarkdownNode(
    content: string,
    theme: TuiThemeTokens,
    maxWidth: number,
  ): MarkdownRenderable {
    const md = new MarkdownRenderable(this.ctx, {
      id: "tui-mind-doc-md",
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

  renderDoc(params: {
    readonly doc: MindDocViewState;
    readonly theme: TuiThemeTokens;
    readonly maxWidth: number;
  }): void {
    const { doc, theme, maxWidth } = params;
    const switchedDoc = this.activeDocId !== doc.docId;
    this.activeDocId = doc.docId;
    this.activeMode = doc.mode;
    this.isSaving = doc.saving;

    const bannerChunks: TextChunk[] = [];
    let bannerBg = theme.surface;
    if (doc.error) {
      bannerBg = theme.warningSoft;
      bannerChunks.push(bold(fg(theme.danger)(`✕ ${doc.error}`)));
    } else if (doc.mode === "editing" && doc.discardConfirmArmed) {
      bannerBg = theme.warningSoft;
      bannerChunks.push(
        bold(fg(theme.warning)("有未保存修改")),
        plainChunk(" · "),
        fg(theme.ink)("再按 Esc 放弃修改，或按 Ctrl+S 保存"),
      );
    } else if (doc.saving) {
      bannerChunks.push(fg(theme.accent)("◌ 正在保存并校验预算与索引…"));
    } else if (doc.loading) {
      bannerChunks.push(fg(theme.inkMuted)(`◌ 正在读取 ${doc.docId}…`));
    } else if (doc.statusMessage) {
      bannerChunks.push(fg(theme.success)(`✓ ${doc.statusMessage}`));
    }

    if (bannerChunks.length > 0) {
      this.bannerBox.visible = true;
      this.bannerBox.backgroundColor = bannerBg;
      this.bannerText.content = styledLine(bannerChunks);
    } else {
      this.bannerBox.visible = false;
    }

    if (doc.mode === "editing") {
      this.readScrollBox.visible = false;
      this.editEditor.visible = true;
      return;
    }

    this.editEditor.visible = false;
    this.readScrollBox.visible = true;

    if (doc.loading) {
      this.clearReadNodes();
      return;
    }

    const sanitized = sanitizeUntrustedText(doc.content);
    const hasContent = sanitized.trim().length > 0;
    const nextSig = `${doc.docId}|${maxWidth}|${hasContent ? "md" : "empty"}|${sanitized}`;

    if (this.renderedMarkdownSig !== nextSig) {
      this.clearReadNodes();
      if (hasContent) {
        this.markdownNode = this.createMarkdownNode(sanitized, theme, maxWidth);
        this.readScrollBox.add(this.markdownNode);
      } else {
        this.emptyHintNode = new TextRenderable(this.ctx, {
          id: "tui-mind-doc-empty",
          content: styledLine([
            fg(theme.inkMuted)(
              doc.exists
                ? `${doc.docId} 当前为空，按 E 开始编辑。`
                : `${doc.docId} 尚未创建，按 E 开始编写并按 Ctrl+S 保存。`,
            ),
          ]),
          wrapMode: "word",
        });
        this.readScrollBox.add(this.emptyHintNode);
      }
      this.renderedMarkdownSig = nextSig;
      if (switchedDoc) {
        this.readScrollBox.scrollTo(0);
      }
    }
  }

  enterEditBuffer(content: string): void {
    this.activeMode = "editing";
    this.editEditor.setText(content);
    this.editEditor.gotoBufferHome();
  }

  getDraftText(): string {
    return this.editEditor.plainText;
  }

  focusEditor(focused: boolean): void {
    if (focused) {
      this.editEditor.focus();
    } else {
      this.editEditor.blur();
    }
  }

  hasSelection(): boolean {
    return this.editEditor.hasSelection();
  }

  getSelectedText(): string {
    return this.editEditor.hasSelection() ? this.editEditor.getSelectedText() : "";
  }

  clearSelection(): void {
    if (this.editEditor.hasSelection()) {
      this.editEditor.clearSelection();
    }
  }

  scrollByLines(delta: number): void {
    if (!this.readScrollBox.visible) return;
    this.readScrollBox.scrollBy(delta);
  }

  scrollByPage(direction: "up" | "down"): void {
    if (!this.readScrollBox.visible) return;
    const step = Math.max(3, Math.floor(this.readScrollBox.height * 0.8));
    this.readScrollBox.scrollBy(direction === "up" ? -step : step);
  }

  scrollToEdge(edge: "top" | "bottom"): void {
    if (!this.readScrollBox.visible) return;
    if (edge === "top") {
      this.readScrollBox.scrollTo(0);
    } else {
      this.readScrollBox.scrollTo(Number.POSITIVE_INFINITY);
    }
  }

  destroy(): void {
    this.clearReadNodes();
  }
}
