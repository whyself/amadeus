import type {
  MindDocumentContentSnapshot,
  MindDocumentKindSnapshot,
} from "../ports/types.ts";
import { sanitizeSingleLine } from "./sanitize.ts";

export type MindDocMode = "reading" | "editing";

export interface MindDocViewState {
  readonly docId: string;
  readonly kind: MindDocumentKindSnapshot;
  readonly title: string;
  readonly exists: boolean;
  readonly content: string;
  readonly version: string;
  readonly bytes: number;
  readonly lines: number;
  readonly chars: number;
  readonly maxChars: number;
  readonly maxLines?: number;
  readonly mode: MindDocMode;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly dirty: boolean;
  readonly discardConfirmArmed: boolean;
  readonly error: string | null;
  readonly statusMessage: string | null;
}

export type MindDocAction =
  | {
      readonly type: "open_loading";
      readonly docId: string;
      readonly kind: MindDocumentKindSnapshot;
      readonly title: string;
    }
  | {
      readonly type: "load_success";
      readonly document: MindDocumentContentSnapshot;
    }
  | {
      readonly type: "load_error";
      readonly error: string;
    }
  | { readonly type: "enter_edit" }
  | { readonly type: "set_dirty"; readonly dirty: boolean }
  | { readonly type: "arm_discard_confirm"; readonly armed: boolean }
  | { readonly type: "cancel_edit"; readonly statusMessage?: string }
  | { readonly type: "save_start" }
  | {
      readonly type: "save_success";
      readonly document: MindDocumentContentSnapshot;
      readonly statusMessage: string;
      readonly keepEditing?: boolean;
      readonly stillDirty?: boolean;
    }
  | { readonly type: "save_error"; readonly error: string }
  | { readonly type: "close" };

export function normalizeMindDocText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

export function isMindDocDraftDirty(savedContent: string, draftText: string): boolean {
  return normalizeMindDocText(savedContent) !== normalizeMindDocText(draftText);
}

export function inferMindDocKind(docId: string): MindDocumentKindSnapshot {
  if (docId === "SOUL.md") return "soul";
  if (docId === "MEMORY.md") return "memory";
  return "topic";
}

export function reduceMindDocState(
  current: MindDocViewState | null,
  action: MindDocAction,
): MindDocViewState | null {
  switch (action.type) {
    case "open_loading":
      return {
        docId: sanitizeSingleLine(action.docId, 96),
        kind: action.kind,
        title: sanitizeSingleLine(action.title, 72),
        exists: false,
        content: "",
        version: "",
        bytes: 0,
        lines: 0,
        chars: 0,
        maxChars: 0,
        mode: "reading",
        loading: true,
        saving: false,
        dirty: false,
        discardConfirmArmed: false,
        error: null,
        statusMessage: null,
      };

    case "load_success": {
      const doc = action.document;
      return {
        docId: sanitizeSingleLine(doc.id, 96),
        kind: doc.kind,
        title: sanitizeSingleLine(doc.title, 72),
        exists: doc.exists,
        content: normalizeMindDocText(doc.content),
        version: doc.version,
        bytes: doc.bytes,
        lines: doc.lines,
        chars: doc.chars,
        maxChars: doc.maxChars,
        ...(doc.maxLines !== undefined ? { maxLines: doc.maxLines } : {}),
        mode: "reading",
        loading: false,
        saving: false,
        dirty: false,
        discardConfirmArmed: false,
        error: null,
        statusMessage: null,
      };
    }

    case "load_error":
      if (!current) return null;
      return {
        ...current,
        loading: false,
        saving: false,
        error: sanitizeSingleLine(action.error, 160),
      };

    case "enter_edit":
      if (!current || current.loading || current.saving) return current;
      return {
        ...current,
        mode: "editing",
        dirty: false,
        discardConfirmArmed: false,
        error: null,
        statusMessage: null,
      };

    case "set_dirty":
      if (!current || current.mode !== "editing") return current;
      return {
        ...current,
        dirty: action.dirty,
        discardConfirmArmed: false,
        error: null,
      };

    case "arm_discard_confirm":
      if (!current || current.mode !== "editing") return current;
      return {
        ...current,
        discardConfirmArmed: action.armed,
      };

    case "cancel_edit":
      if (!current) return null;
      return {
        ...current,
        mode: "reading",
        dirty: false,
        discardConfirmArmed: false,
        error: null,
        statusMessage: action.statusMessage ? sanitizeSingleLine(action.statusMessage, 120) : null,
      };

    case "save_start":
      if (!current || current.mode !== "editing") return current;
      return {
        ...current,
        saving: true,
        discardConfirmArmed: false,
        error: null,
        statusMessage: null,
      };

    case "save_success": {
      const doc = action.document;
      return {
        docId: sanitizeSingleLine(doc.id, 96),
        kind: doc.kind,
        title: sanitizeSingleLine(doc.title, 72),
        exists: doc.exists,
        content: normalizeMindDocText(doc.content),
        version: doc.version,
        bytes: doc.bytes,
        lines: doc.lines,
        chars: doc.chars,
        maxChars: doc.maxChars,
        ...(doc.maxLines !== undefined ? { maxLines: doc.maxLines } : {}),
        mode: action.keepEditing ? "editing" : "reading",
        loading: false,
        saving: false,
        dirty: action.keepEditing ? action.stillDirty === true : false,
        discardConfirmArmed: false,
        error: null,
        statusMessage: sanitizeSingleLine(action.statusMessage, 120),
      };
    }

    case "save_error":
      if (!current) return null;
      return {
        ...current,
        saving: false,
        discardConfirmArmed: false,
        error: sanitizeSingleLine(action.error, 180),
      };

    case "close":
      return null;
  }
}

export function selectMindDocFooterLabel(doc: MindDocViewState): string {
  const dirtyMark = doc.mode === "editing" && doc.dirty ? "*" : "";
  if (doc.loading) {
    return `mind · ${doc.docId} · 加载中… · Esc 返回对话`;
  }
  if (doc.saving) {
    return `mind · ${doc.docId} · 保存中…`;
  }
  if (doc.mode === "editing") {
    if (doc.discardConfirmArmed) {
      return `mind · ${doc.docId}${dirtyMark} · 再按 Esc 放弃修改并返回阅读 · Ctrl+S 保存`;
    }
    return `mind · ${doc.docId}${dirtyMark} · 编辑中 · Ctrl+S 保存 · Esc 返回阅读`;
  }
  return `mind · ${doc.docId} · E 编辑 · Esc 返回对话`;
}
