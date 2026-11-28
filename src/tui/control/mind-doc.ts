import { TUI_LAYOUT } from "../design/tokens.ts";
import type { TuiPortRegistry } from "../ports/types.ts";
import { inferMindDocKind, isMindDocDraftDirty } from "../state/mind-doc.ts";
import type { MindDocAction, MindDocViewState } from "../state/mind-doc.ts";
import type { TuiLocalAction, TuiState } from "../state/types.ts";

export interface MindDocKeyInput {
  readonly name: string;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly shift: boolean;
  readonly sequence?: string;
}

export type MindDocKeyIntent =
  | { readonly kind: "noop" }
  | { readonly kind: "pass_to_mind_editor" }
  | { readonly kind: "copy_selection" }
  | { readonly kind: "clear_selection" }
  | { readonly kind: "abort_turn" }
  | { readonly kind: "arm_exit"; readonly untilMs: number }
  | { readonly kind: "exit" }
  | { readonly kind: "mind_doc_close" }
  | { readonly kind: "mind_doc_enter_edit" }
  | { readonly kind: "mind_doc_cancel_edit" }
  | { readonly kind: "mind_doc_save" }
  | { readonly kind: "mind_doc_reload" }
  | { readonly kind: "mind_doc_scroll_line"; readonly delta: number }
  | { readonly kind: "mind_doc_scroll_page"; readonly direction: "up" | "down" }
  | { readonly kind: "mind_doc_scroll_edge"; readonly edge: "top" | "bottom" };

export function arbitrateMindDocKeyPress(
  key: MindDocKeyInput,
  ctx: {
    readonly doc: MindDocViewState;
    readonly exitArmedUntilMs: number | null;
    readonly nowMs: number;
    readonly hasSelection: boolean;
    readonly hostBusy?: boolean;
  },
): MindDocKeyIntent {
  const name = key.name.toLowerCase();

  if (key.ctrl && name === "c") {
    if (ctx.hasSelection) {
      return { kind: "copy_selection" };
    }
    if (ctx.doc.mode === "editing") {
      return { kind: "noop" };
    }
    if (ctx.hostBusy) {
      return { kind: "abort_turn" };
    }
    if (ctx.exitArmedUntilMs !== null && ctx.nowMs < ctx.exitArmedUntilMs) {
      return { kind: "exit" };
    }
    return { kind: "arm_exit", untilMs: ctx.nowMs + TUI_LAYOUT.exitConfirmWindowMs };
  }

  if (ctx.doc.saving) {
    return { kind: "noop" };
  }

  if (name === "escape") {
    if (ctx.hasSelection) {
      return { kind: "clear_selection" };
    }
    if (ctx.doc.mode === "editing") {
      return { kind: "mind_doc_cancel_edit" };
    }
    return { kind: "mind_doc_close" };
  }

  if (ctx.doc.mode === "editing") {
    if (key.ctrl && name === "s") {
      return { kind: "mind_doc_save" };
    }
    return { kind: "pass_to_mind_editor" };
  }

  if (name === "pageup") {
    return { kind: "mind_doc_scroll_page", direction: "up" };
  }
  if (name === "pagedown") {
    return { kind: "mind_doc_scroll_page", direction: "down" };
  }
  if (name === "home") {
    return { kind: "mind_doc_scroll_edge", edge: "top" };
  }
  if (name === "end") {
    return { kind: "mind_doc_scroll_edge", edge: "bottom" };
  }
  if (!key.ctrl && !key.meta && (name === "up" || name === "k")) {
    return { kind: "mind_doc_scroll_line", delta: -1 };
  }
  if (!key.ctrl && !key.meta && (name === "down" || name === "j")) {
    return { kind: "mind_doc_scroll_line", delta: 1 };
  }
  if (!key.ctrl && !key.meta && name === "e") {
    return { kind: "mind_doc_enter_edit" };
  }
  if (!key.ctrl && !key.meta && name === "r") {
    return { kind: "mind_doc_reload" };
  }
  return { kind: "noop" };
}

export interface MindDocControllerDeps {
  readonly ports: TuiPortRegistry;
  readonly getState: () => TuiState;
  readonly dispatchLocal: (action: TuiLocalAction) => void;
  readonly setTransientNote: (text: string, durationMs: number) => void;
  readonly enterEditBuffer: (content: string) => void;
  readonly getEditDraftText: () => string;
  readonly scrollByLines: (delta: number) => void;
  readonly scrollByPage: (direction: "up" | "down") => void;
  readonly scrollToEdge: (edge: "top" | "bottom") => void;
  readonly exitHerdrIfActive: () => void;
  readonly isDisposed: () => boolean;
}

export class MindDocController {
  private readonly deps: MindDocControllerDeps;
  private requestSeq = 0;

  constructor(deps: MindDocControllerDeps) {
    this.deps = deps;
  }

  private dispatchDoc(action: MindDocAction): void {
    this.deps.dispatchLocal({ type: "mind_doc", action });
  }

  async openDocument(docId: string, title?: string): Promise<void> {
    const mind = this.deps.ports.getMind();
    if (!mind?.readDocument) {
      this.deps.setTransientNote("当前 Mind 插件未提供文档读写能力", 2500);
      return;
    }

    this.deps.exitHerdrIfActive();
    if (this.deps.getState().overlay !== null) {
      this.deps.dispatchLocal({ type: "close_overlay" });
    }

    const seq = ++this.requestSeq;
    const kind = inferMindDocKind(docId);
    this.dispatchDoc({
      type: "open_loading",
      docId,
      kind,
      title: title ?? docId,
    });

    try {
      const document = await mind.readDocument(docId);
      if (this.deps.isDisposed() || seq !== this.requestSeq) return;
      if (this.deps.getState().mindDoc === null) return;
      this.dispatchDoc({ type: "load_success", document });
      this.deps.scrollToEdge("top");
    } catch (error) {
      if (this.deps.isDisposed() || seq !== this.requestSeq) return;
      if (this.deps.getState().mindDoc === null) return;
      const msg = error instanceof Error ? error.message : String(error);
      this.dispatchDoc({ type: "load_error", error: msg });
    }
  }

  async reloadCurrentDocument(): Promise<void> {
    const doc = this.deps.getState().mindDoc;
    if (!doc || doc.mode !== "reading" || doc.loading || doc.saving) return;
    await this.openDocument(doc.docId, doc.title);
  }

  enterEditMode(): void {
    const doc = this.deps.getState().mindDoc;
    if (!doc || doc.loading || doc.saving || doc.mode === "editing") return;
    const mind = this.deps.ports.getMind();
    if (!mind?.saveDocument) {
      this.deps.setTransientNote("当前 Mind 插件未提供文档保存能力", 2500);
      return;
    }
    this.deps.enterEditBuffer(doc.content);
    this.dispatchDoc({ type: "enter_edit" });
  }

  handleEditorContentChange(): void {
    const doc = this.deps.getState().mindDoc;
    if (!doc || doc.mode !== "editing" || doc.saving) return;
    const draft = this.deps.getEditDraftText();
    const dirty = isMindDocDraftDirty(doc.content, draft);
    if (dirty !== doc.dirty || doc.discardConfirmArmed || doc.error !== null) {
      this.dispatchDoc({ type: "set_dirty", dirty });
    }
  }

  cancelEditMode(): void {
    const doc = this.deps.getState().mindDoc;
    if (!doc || doc.mode !== "editing" || doc.saving) return;
    const draft = this.deps.getEditDraftText();
    const dirty = isMindDocDraftDirty(doc.content, draft);
    if (dirty && !doc.discardConfirmArmed) {
      this.dispatchDoc({ type: "arm_discard_confirm", armed: true });
      return;
    }
    if (dirty) {
      const discardNote = "已放弃修改，回到阅读模式（再按 Esc 返回对话）";
      this.dispatchDoc({ type: "cancel_edit", statusMessage: discardNote });
      this.deps.setTransientNote(discardNote, 2600);
      return;
    }
    this.dispatchDoc({ type: "cancel_edit" });
  }

  async saveCurrentDocument(): Promise<void> {
    const doc = this.deps.getState().mindDoc;
    if (!doc || doc.mode !== "editing" || doc.saving) return;
    const mind = this.deps.ports.getMind();
    if (!mind?.saveDocument) {
      this.dispatchDoc({ type: "save_error", error: "当前 Mind 插件未提供文档保存能力" });
      return;
    }

    const draft = this.deps.getEditDraftText();
    const seq = ++this.requestSeq;
    this.dispatchDoc({ type: "save_start" });

    try {
      const result = await mind.saveDocument({
        docId: doc.docId,
        content: draft,
        expectedVersion: doc.version,
      });
      if (this.deps.isDisposed() || seq !== this.requestSeq) return;
      if (this.deps.getState().mindDoc === null) return;
      const latestDraft = this.deps.getEditDraftText();
      const editedDuringSave = isMindDocDraftDirty(draft, latestDraft);
      const statusMessage = !result.changed
        ? "内容无变化"
        : result.memoryIndexSynced
          ? `已保存 ${result.document.id}（已同步专题索引，下轮生效）`
          : `已保存 ${result.document.id}（下轮生效）`;
      this.dispatchDoc({
        type: "save_success",
        document: result.document,
        statusMessage,
        ...(editedDuringSave
          ? {
              keepEditing: true,
              stillDirty: isMindDocDraftDirty(result.document.content, latestDraft),
            }
          : {}),
      });
      this.deps.setTransientNote(statusMessage, 2600);
    } catch (error) {
      if (this.deps.isDisposed() || seq !== this.requestSeq) return;
      if (this.deps.getState().mindDoc === null) return;
      const msg = error instanceof Error ? error.message : String(error);
      this.dispatchDoc({ type: "save_error", error: msg });
    }
  }

  closeDocument(): void {
    if (this.deps.getState().mindDoc === null) return;
    this.requestSeq += 1;
    this.dispatchDoc({ type: "close" });
  }

  scrollByLines(delta: number): void {
    this.deps.scrollByLines(delta);
  }

  scrollByPage(direction: "up" | "down"): void {
    this.deps.scrollByPage(direction);
  }

  scrollToEdge(edge: "top" | "bottom"): void {
    this.deps.scrollToEdge(edge);
  }
}
