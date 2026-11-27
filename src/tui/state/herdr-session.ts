import type { BrandRunTone } from "../brand/logo.ts";
import { TUI_LAYOUT } from "../design/tokens.ts";
import type {
  HerdrBlockedPromptSnapshot,
  HerdrChatEntry,
  HerdrChatPage,
  HerdrOverviewSnapshot,
  HerdrTerminalItem,
} from "../ports/types.ts";
import { sanitizeSingleLine, sanitizeUntrustedText } from "./sanitize.ts";
import type { TuiFoldedPaste, TuiMessageItem, TuiPendingAttachment } from "./types.ts";

export const HERDR_CHAT_PAGE_SIZE = 40;
export const HERDR_CHAT_MAX_LIMIT = 200;

export interface HerdrQueuedMessage {
  readonly id: string;
  readonly text: string;
  readonly attachments?: readonly TuiPendingAttachment[];
  readonly foldedPastes: readonly TuiFoldedPaste[];
}

export interface HerdrSavedMainComposer {
  readonly text: string;
  readonly attachments?: readonly TuiPendingAttachment[];
  readonly foldedPastes: readonly TuiFoldedPaste[];
  readonly inputHistoryCursor: number;
  readonly inputHistoryStash: string;
  readonly inputHistoryEntry?: string;
}

export function buildHerdrClipboardFilename(mimeType: string, index: number): string {
  const lower = mimeType.trim().toLowerCase();
  const ext =
    lower === "image/jpeg" || lower === "image/jpg"
      ? ".jpg"
      : lower === "image/webp"
        ? ".webp"
        : lower === "image/gif"
          ? ".gif"
          : ".png";
  return `clipboard-${Math.max(1, index)}${ext}`;
}

export function formatHerdrMessageWithUploadedPaths(
  text: string,
  uploadedPaths: readonly string[],
): string {
  const cleanedPaths = uploadedPaths.map((p) => p.trim()).filter((p) => p.length > 0);
  const trimmedText = text.trim();
  if (cleanedPaths.length === 0) {
    return trimmedText;
  }
  if (trimmedText.length === 0) {
    return cleanedPaths.join("\n");
  }
  return `${trimmedText}\n\n${cleanedPaths.join("\n")}`;
}

export interface HerdrBlockedReplyTarget {
  readonly address: string;
  readonly terminalInstanceId: string;
  readonly turn: number;
  readonly foregroundPid?: number;
  readonly foregroundProgram?: string;
  readonly screenFingerprint: string;
  readonly text: string;
}

export interface HerdrOptimisticMessage {
  readonly id: string;
  readonly text: string;
  readonly sentText?: string;
  readonly attachmentLabels?: readonly string[];
}

export interface HerdrSessionState {
  readonly address: string;
  readonly terminalInstanceId?: string;
  readonly queueKey: string;
  readonly machine: string;
  readonly name: string;
  readonly agent?: string;
  readonly status: string;
  readonly turn: number;
  readonly managedByCurrentSession: boolean;
  readonly chatTranscriptSupported: boolean;
  readonly exited: boolean;
  readonly loading: boolean;
  readonly loadingOlder: boolean;
  readonly chatAvailable: boolean;
  readonly unavailableReason?: string;
  readonly transcriptSessionId?: string;
  readonly transcriptFileGeneration?: string;
  readonly messages: readonly HerdrChatEntry[];
  readonly optimisticMessages: readonly HerdrOptimisticMessage[];
  readonly hasMore: boolean;
  readonly oldestIndex: number | null;
  readonly loadedLimit: number;
  readonly blockedPrompt: HerdrBlockedPromptSnapshot | null;
  readonly blockedReplyTarget: HerdrBlockedReplyTarget | null;
  readonly blockedReplyDraft: string;
  readonly manuallyBlurredBlockedFingerprint: string | null;
  readonly scrollPinnedBottom: boolean;
  readonly hasUnreadBelow: boolean;
  readonly errorLine: string | null;
}

export type HerdrSessionAction =
  | {
      readonly type: "enter_session";
      readonly terminal: HerdrTerminalItem;
      readonly savedMainComposer?: HerdrSavedMainComposer;
    }
  | { readonly type: "exit_session" }
  | { readonly type: "sync_terminal"; readonly terminal: HerdrTerminalItem | null }
  | { readonly type: "set_loading"; readonly loading: boolean; readonly loadingOlder?: boolean }
  | {
      readonly type: "apply_chat_refresh";
      readonly page: HerdrChatPage;
      readonly blockedPrompt: HerdrBlockedPromptSnapshot | null;
      readonly loadedLimit: number;
    }
  | {
      readonly type: "apply_older_page";
      readonly page: HerdrChatPage;
      readonly loadedLimit: number;
    }
  | { readonly type: "set_blocked_prompt"; readonly prompt: HerdrBlockedPromptSnapshot | null }
  | {
      readonly type: "clear_blocked_prompt_if_matches";
      readonly address: string;
      readonly terminalInstanceId: string;
      readonly turn: number;
      readonly foregroundPid?: number;
      readonly foregroundProgram?: string;
      readonly screenFingerprint: string;
    }
  | { readonly type: "set_manually_blurred_blocked"; readonly fingerprint: string | null }
  | { readonly type: "enter_blocked_reply"; readonly target: HerdrBlockedReplyTarget }
  | { readonly type: "set_blocked_reply_draft"; readonly text: string }
  | { readonly type: "cancel_blocked_reply" }
  | { readonly type: "append_optimistic_user"; readonly message: HerdrOptimisticMessage }
  | {
      readonly type: "update_optimistic_user";
      readonly id: string;
      readonly sentText?: string;
    }
  | { readonly type: "remove_optimistic_user"; readonly id: string }
  | {
      readonly type: "enqueue_message";
      readonly queueKey: string;
      readonly message: HerdrQueuedMessage;
      readonly prepend?: boolean;
    }
  | { readonly type: "pop_last_queued"; readonly queueKey: string }
  | { readonly type: "remove_queued_by_id"; readonly queueKey: string; readonly id: string }
  | { readonly type: "clear_queue"; readonly queueKey: string }
  | { readonly type: "set_scroll_pinned"; readonly pinned: boolean }
  | { readonly type: "set_error"; readonly errorLine: string | null };

export function getHerdrQueueKey(terminal: {
  readonly address: string;
  readonly machine: string;
  readonly terminalInstanceId?: string;
}): string {
  return terminal.terminalInstanceId ?? `${terminal.machine}:${terminal.address}`;
}

const STATUS_PRIORITY: Readonly<Record<string, number>> = {
  blocked: 0,
  working: 1,
  error: 2,
  done: 3,
  idle: 4,
};

export function getHerdrStatusPriority(status: string): number {
  return STATUS_PRIORITY[status.toLowerCase()] ?? 5;
}

interface HerdrSpaceTaggedTerminal {
  readonly spaceId?: string;
  readonly spaceName?: string;
  readonly inActiveSpace?: boolean;
}

export function isHerdrTerminalInActiveSpace(
  terminal: HerdrTerminalItem,
  activeSpaceIds?: ReadonlySet<string>,
): boolean {
  const tagged = terminal as HerdrTerminalItem & HerdrSpaceTaggedTerminal;
  if (typeof tagged.inActiveSpace === "boolean") {
    return tagged.inActiveSpace;
  }
  const spaceName = typeof tagged.spaceName === "string" ? tagged.spaceName.trim() : "";
  if (spaceName.length > 0) {
    return true;
  }
  const spaceId = typeof tagged.spaceId === "string" ? tagged.spaceId.trim() : "";
  if (spaceId.length > 0 && activeSpaceIds) {
    return activeSpaceIds.has(spaceId);
  }
  return false;
}

export function sortHerdrTerminals(
  terminals: readonly HerdrTerminalItem[],
  activeSpaceIds?: ReadonlySet<string>,
): readonly HerdrTerminalItem[] {
  return terminals
    .map((item, idx) => ({
      item,
      idx,
      inSpace: isHerdrTerminalInActiveSpace(item, activeSpaceIds),
    }))
    .sort((a, b) => {
      if (a.inSpace !== b.inSpace) return a.inSpace ? -1 : 1;
      const pa = getHerdrStatusPriority(a.item.status);
      const pb = getHerdrStatusPriority(b.item.status);
      if (pa !== pb) return pa - pb;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

export function selectVisibleHerdrOverlayTerminals(
  overview: Pick<HerdrOverviewSnapshot, "spaces" | "terminals">,
): readonly HerdrTerminalItem[] {
  const hasSpaceTopology =
    overview.spaces !== undefined ||
    overview.terminals.some((t) => typeof t.inActiveSpace === "boolean");
  const activeSpaceIds = overview.spaces
    ? new Set(overview.spaces.map((s) => s.id))
    : undefined;
  const filtered = hasSpaceTopology
    ? overview.terminals.filter((t) => isHerdrTerminalInActiveSpace(t, activeSpaceIds))
    : overview.terminals;
  return sortHerdrTerminals(filtered, activeSpaceIds);
}

export function formatHerdrCompactName(rawName: string): string {
  const trimmed = sanitizeSingleLine(rawName, 80);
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

export function getHerdrStatusMeta(
  status: string,
  exited = false,
): { readonly label: string; readonly brandTone: BrandRunTone } {
  if (exited) {
    return { label: "已退出", brandTone: "error" };
  }
  switch (status.toLowerCase()) {
    case "blocked":
      return { label: "等待确认", brandTone: "approval" };
    case "working":
      return { label: "运行中", brandTone: "running" };
    case "error":
      return { label: "出错", brandTone: "error" };
    case "done":
      return { label: "已完成", brandTone: "idle" };
    case "idle":
      return { label: "空闲", brandTone: "idle" };
    default:
      return { label: sanitizeSingleLine(status, 24) || "未知", brandTone: "idle" };
  }
}

export function isHerdrSessionWorking(session: HerdrSessionState | null): boolean {
  return session !== null && !session.exited && session.status === "working";
}

export function createHerdrSessionState(terminal: HerdrTerminalItem): HerdrSessionState {
  const safeName = formatHerdrCompactName(terminal.name) || sanitizeSingleLine(terminal.address, 48);
  return {
    address: terminal.address,
    ...(terminal.terminalInstanceId ? { terminalInstanceId: terminal.terminalInstanceId } : {}),
    queueKey: getHerdrQueueKey(terminal),
    machine: terminal.machine,
    name: safeName,
    ...(terminal.agent ? { agent: sanitizeSingleLine(terminal.agent, 32) } : {}),
    status: terminal.status,
    turn: terminal.turn,
    managedByCurrentSession: terminal.managedByCurrentSession,
    chatTranscriptSupported: terminal.chatTranscriptSupported,
    exited: false,
    loading: true,
    loadingOlder: false,
    chatAvailable: terminal.chatTranscriptSupported,
    messages: [],
    optimisticMessages: [],
    hasMore: false,
    oldestIndex: null,
    loadedLimit: HERDR_CHAT_PAGE_SIZE,
    blockedPrompt: null,
    blockedReplyTarget: null,
    blockedReplyDraft: "",
    manuallyBlurredBlockedFingerprint: null,
    scrollPinnedBottom: true,
    hasUnreadBelow: false,
    errorLine: null,
  };
}

export function isBlockedReplyTargetInvalidated(
  target: HerdrBlockedReplyTarget | null,
  nextPrompt: HerdrBlockedPromptSnapshot | null,
): boolean {
  if (!target) return false;
  if (!nextPrompt || !nextPrompt.blocked) return true;
  return (
    nextPrompt.address !== target.address ||
    nextPrompt.terminalInstanceId !== target.terminalInstanceId ||
    nextPrompt.turn !== target.turn ||
    nextPrompt.foregroundPid !== target.foregroundPid ||
    nextPrompt.foregroundProgram !== target.foregroundProgram ||
    nextPrompt.screenFingerprint !== target.screenFingerprint
  );
}

function normalizeMessageForCompare(raw: string): string {
  return sanitizeUntrustedText(raw).replace(/\s+/g, " ").trim();
}

export function reconcileOptimisticMessages(
  optimistic: readonly HerdrOptimisticMessage[],
  transcriptMessages: readonly HerdrChatEntry[],
): readonly HerdrOptimisticMessage[] {
  if (optimistic.length === 0) return optimistic;
  const recentUsers: string[] = [];
  for (let i = Math.max(0, transcriptMessages.length - 12); i < transcriptMessages.length; i++) {
    const m = transcriptMessages[i];
    if (m && m.role === "user") {
      recentUsers.push(normalizeMessageForCompare(m.text));
    }
  }
  const recentSet = new Set(recentUsers);
  const remaining = optimistic.filter((item) => {
    if (item.sentText) {
      const normSent = normalizeMessageForCompare(item.sentText);
      if (normSent.length > 0 && recentSet.has(normSent)) {
        return false;
      }
      return true;
    }
    const normDisplay = normalizeMessageForCompare(item.text);
    if (normDisplay.length > 0 && recentSet.has(normDisplay)) {
      return false;
    }
    return true;
  });
  return remaining.length === optimistic.length ? optimistic : remaining;
}

export function mergeOlderHerdrMessages(
  older: readonly HerdrChatEntry[],
  current: readonly HerdrChatEntry[],
): readonly HerdrChatEntry[] {
  if (older.length === 0) return current;
  if (current.length === 0) return older;
  const existingIds = new Set(current.map((m) => m.id));
  const prefix = older.filter((m) => !existingIds.has(m.id));
  return prefix.length === 0 ? current : [...prefix, ...current];
}

export function mergeRefreshedHerdrTail(
  current: readonly HerdrChatEntry[],
  latestTail: readonly HerdrChatEntry[],
  hasOlderLoaded: boolean,
): { readonly messages: readonly HerdrChatEntry[]; readonly preservedPrefix: boolean } {
  if (!hasOlderLoaded || current.length === 0) {
    return { messages: latestTail, preservedPrefix: false };
  }
  if (latestTail.length === 0) {
    return { messages: current, preservedPrefix: true };
  }
  const tailIds = new Set(latestTail.map((m) => m.id));
  const firstOverlapIdx = current.findIndex((m) => tailIds.has(m.id));
  if (firstOverlapIdx <= 0) {
    return { messages: latestTail, preservedPrefix: false };
  }
  const preservedPrefix = current.slice(0, firstOverlapIdx);
  return { messages: [...preservedPrefix, ...latestTail], preservedPrefix: true };
}

function estimateDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0xff ? 2 : 1;
  }
  return width;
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

export function wrapHerdrBlockedPromptLines(text: string, maxCols: number): readonly string[] {
  const clean = sanitizeUntrustedText(text);
  const cols = Math.max(1, maxCols);
  const out: string[] = [];
  for (const rawLine of clean.split("\n")) {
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

export function computeHerdrBlockedViewport(
  terminalWidth: number,
  terminalHeight: number,
): { readonly textCols: number; readonly maxLines: number } {
  const proseWidth = Math.max(
    20,
    Math.min(TUI_LAYOUT.maxProseColumns, terminalWidth - TUI_LAYOUT.leftGutter * 2),
  );
  const textCols = proseWidth - 4;
  const maxLines = terminalHeight - 11;
  return { textCols, maxLines };
}

export function canRenderFullHerdrBlockedPrompt(
  text: string,
  terminalWidth: number,
  terminalHeight: number,
): boolean {
  const clean = sanitizeUntrustedText(text);
  if (clean.trim().length === 0) return false;
  const { textCols, maxLines } = computeHerdrBlockedViewport(terminalWidth, terminalHeight);
  if (textCols < 12 || maxLines < 2) return false;
  const wrapped = wrapHerdrBlockedPromptLines(clean, textCols);
  return wrapped.length <= maxLines;
}

export function describeHerdrUnavailableReason(reason: string | undefined): string {
  switch (reason ?? "") {
    case "remote_terminal":
      return "该远端机器暂不支持受控只读对话记录同步（缺少已适配运行时或未连通），请切回原窗口查看。";
    case "unsupported_agent":
      return "该外部助手类型暂未适配结构化对话记录视图。";
    case "ambiguous":
      return "检测到多个候选对话记录，为避免错配已暂停展示。";
    case "read_error":
      return "读取对话记录失败，可能正在写入、远端离线或超出大小限制。";
    case "not_found":
    default:
      return "暂未匹配到该外部助手的对话记录（可能尚未开始首轮对话）。";
  }
}

export function projectHerdrMessagesToTuiItems(
  messages: readonly HerdrChatEntry[],
  optimisticMessages: readonly HerdrOptimisticMessage[],
): readonly TuiMessageItem[] {
  const items: TuiMessageItem[] = [];

  for (const entry of messages) {
    const cleanText = sanitizeUntrustedText(entry.text);
    const baseId = `herdr-msg-${entry.id}`;

    if (entry.role === "user") {
      const attachmentLabels = (entry.attachmentLabels ?? [])
        .map((label) => sanitizeSingleLine(label, 80))
        .filter((label) => label.length > 0);
      if (cleanText.trim().length === 0 && attachmentLabels.length === 0) {
        continue;
      }
      items.push({
        id: baseId,
        kind: "human",
        text: cleanText,
        attachmentLabels,
      });
      continue;
    }

    if (entry.role === "system") {
      const summary = sanitizeSingleLine(cleanText, 160);
      if (summary.length > 0) {
        items.push({
          id: `${baseId}-sys`,
          kind: "compaction",
          summary,
        });
      }
      continue;
    }

    if (entry.thinking && entry.thinking.trim().length > 0) {
      const cleanThinking = sanitizeUntrustedText(entry.thinking).trim();
      if (cleanThinking.length > 0) {
        items.push({
          id: `${baseId}-thinking`,
          kind: "thinking",
          content: cleanThinking,
        });
      }
    }

    for (let i = 0; i < entry.toolCalls.length; i++) {
      const tc = entry.toolCalls[i];
      if (!tc) continue;
      const name = sanitizeSingleLine(tc.name, 48) || "tool";
      const argsSummary = tc.summary ? sanitizeSingleLine(tc.summary, 96) : "";
      const resultSummary = tc.resultSummary ? sanitizeSingleLine(tc.resultSummary, 110) : "";
      const status: "success" | "error" | "unknown" =
        tc.isError === true ? "error" : tc.isError === false ? "success" : "unknown";
      items.push({
        id: `${baseId}-tool-${i}`,
        kind: "tool",
        callId: `${baseId}-tool-${i}`,
        name,
        status,
        ...(argsSummary.length > 0 ? { argsSummary } : {}),
        ...(status === "error"
          ? resultSummary.length > 0
            ? { errorLine: resultSummary }
            : {}
          : resultSummary.length > 0
            ? { resultSummary }
            : {}),
      });
    }

    if (cleanText.trim().length > 0) {
      items.push({
        id: `${baseId}-md`,
        kind: "assistant",
        content: cleanText,
        streaming: false,
      });
    }
  }

  for (const opt of optimisticMessages) {
    const cleanText = sanitizeUntrustedText(opt.text);
    const attachmentLabels = (opt.attachmentLabels ?? [])
      .map((label) => sanitizeSingleLine(label, 80))
      .filter((label) => label.length > 0);
    if (cleanText.trim().length === 0 && attachmentLabels.length === 0) {
      continue;
    }
    items.push({
      id: `herdr-opt-${opt.id}`,
      kind: "human",
      text: cleanText,
      attachmentLabels,
    });
  }

  return items;
}

export function formatHerdrToolSummary(tool: HerdrChatEntry["toolCalls"][number]): {
  readonly name: string;
  readonly detail?: string;
  readonly errorLine?: string;
} {
  const name = sanitizeSingleLine(tool.name, 48);
  const summary = tool.summary ? sanitizeSingleLine(tool.summary, 96) : "";
  const resultSummary = tool.resultSummary ? sanitizeSingleLine(tool.resultSummary, 110) : "";
  if (tool.isError) {
    return {
      name,
      ...(summary.length > 0 ? { detail: summary } : {}),
      ...(resultSummary.length > 0 ? { errorLine: resultSummary } : {}),
    };
  }
  const detail = summary.length > 0 ? summary : resultSummary;
  return {
    name,
    ...(detail.length > 0 ? { detail } : {}),
  };
}

export function reduceHerdrSessionSlice(
  params: {
    readonly herdrSession: HerdrSessionState | null;
    readonly herdrQueues: Readonly<Record<string, readonly HerdrQueuedMessage[]>>;
    readonly savedMainComposer: HerdrSavedMainComposer | null;
  },
  action: HerdrSessionAction,
): {
  readonly herdrSession: HerdrSessionState | null;
  readonly herdrQueues: Readonly<Record<string, readonly HerdrQueuedMessage[]>>;
  readonly savedMainComposer: HerdrSavedMainComposer | null;
  readonly blockedReplyInvalidated?: boolean;
} {
  switch (action.type) {
    case "enter_session":
      return {
        herdrSession: createHerdrSessionState(action.terminal),
        herdrQueues: params.herdrQueues,
        savedMainComposer:
          params.herdrSession === null && action.savedMainComposer
            ? action.savedMainComposer
            : params.savedMainComposer,
      };

    case "exit_session":
      return {
        herdrSession: null,
        herdrQueues: params.herdrQueues,
        savedMainComposer: null,
      };

    case "sync_terminal": {
      if (!params.herdrSession) return params;
      const cur = params.herdrSession;
      const instanceChanged =
        action.terminal !== null &&
        cur.terminalInstanceId !== undefined &&
        action.terminal.terminalInstanceId !== undefined &&
        action.terminal.terminalInstanceId !== cur.terminalInstanceId;
      if (!action.terminal || instanceChanged) {
        const invalidated = cur.blockedReplyTarget !== null;
        return {
          ...params,
          herdrSession: {
            ...cur,
            exited: true,
            blockedPrompt: null,
            blockedReplyTarget: null,
            blockedReplyDraft: "",
            manuallyBlurredBlockedFingerprint: null,
          },
          ...(invalidated ? { blockedReplyInvalidated: true } : {}),
        };
      }
      const nextBlockedPrompt =
        action.terminal.status === "blocked" ? cur.blockedPrompt : null;
      const invalidated = isBlockedReplyTargetInvalidated(
        cur.blockedReplyTarget,
        nextBlockedPrompt,
      );
      return {
        ...params,
        herdrSession: {
          ...cur,
          machine: action.terminal.machine,
          name:
            formatHerdrCompactName(action.terminal.name) ||
            sanitizeSingleLine(action.terminal.address, 48),
          ...(action.terminal.agent
            ? { agent: sanitizeSingleLine(action.terminal.agent, 32) }
            : {}),
          status: action.terminal.status,
          turn: action.terminal.turn,
          managedByCurrentSession: action.terminal.managedByCurrentSession,
          chatTranscriptSupported: action.terminal.chatTranscriptSupported,
          exited: false,
          blockedPrompt: nextBlockedPrompt,
          ...(nextBlockedPrompt === null ? { manuallyBlurredBlockedFingerprint: null } : {}),
          ...(invalidated ? { blockedReplyTarget: null, blockedReplyDraft: "" } : {}),
        },
        ...(invalidated ? { blockedReplyInvalidated: true } : {}),
      };
    }

    case "set_loading":
      if (!params.herdrSession) return params;
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          loading: action.loading,
          ...(action.loadingOlder !== undefined ? { loadingOlder: action.loadingOlder } : {}),
        },
      };

    case "apply_chat_refresh": {
      const cur = params.herdrSession;
      if (!cur || cur.address !== action.page.address || cur.exited) return params;
      if (
        cur.terminalInstanceId !== undefined &&
        action.page.terminalInstanceId !== undefined &&
        action.page.terminalInstanceId !== cur.terminalInstanceId
      ) {
        const invalidated = cur.blockedReplyTarget !== null;
        return {
          ...params,
          herdrSession: {
            ...cur,
            exited: true,
            loading: false,
            loadingOlder: false,
            blockedPrompt: null,
            blockedReplyTarget: null,
            blockedReplyDraft: "",
            manuallyBlurredBlockedFingerprint: null,
          },
          ...(invalidated ? { blockedReplyInvalidated: true } : {}),
        };
      }
      const instanceMatches =
        !action.blockedPrompt ||
        !cur.terminalInstanceId ||
        action.blockedPrompt.terminalInstanceId === cur.terminalInstanceId;
      const nextPrompt =
        cur.status === "blocked" &&
        action.blockedPrompt &&
        action.blockedPrompt.blocked &&
        instanceMatches
          ? action.blockedPrompt
          : null;
      const invalidated = isBlockedReplyTargetInvalidated(cur.blockedReplyTarget, nextPrompt);
      const sessionChanged =
        cur.transcriptSessionId !== undefined &&
        action.page.sessionId !== undefined &&
        action.page.sessionId !== cur.transcriptSessionId;
      const generationChanged =
        action.page.generationChanged === true ||
        (cur.transcriptFileGeneration !== undefined &&
          action.page.fileGeneration !== undefined &&
          action.page.fileGeneration !== cur.transcriptFileGeneration);
      const baselineReset = sessionChanged || generationChanged;
      const hasOlderLoaded =
        !baselineReset &&
        cur.oldestIndex !== null &&
        cur.messages.length > action.page.messages.length;
      const tailMerge = action.page.available
        ? mergeRefreshedHerdrTail(cur.messages, action.page.messages, hasOlderLoaded)
        : { messages: [] as readonly HerdrChatEntry[], preservedPrefix: false };
      const mergedMessages = tailMerge.messages;
      const nextOldestIndex = action.page.available
        ? tailMerge.preservedPrefix
          ? cur.oldestIndex
          : (action.page.startIndex ?? null)
        : null;
      const nextHasMore = action.page.available
        ? tailMerge.preservedPrefix
          ? cur.hasMore
          : action.page.hasMore
        : false;
      const prevLast = cur.messages[cur.messages.length - 1];
      const nextLast = mergedMessages[mergedMessages.length - 1];
      const hasNewTail =
        baselineReset ||
        mergedMessages.length > cur.messages.length ||
        (nextLast !== undefined &&
          (nextLast.id !== prevLast?.id ||
            nextLast.text !== prevLast?.text ||
            nextLast.toolCalls.length !== prevLast?.toolCalls.length));
      const nextOptimistic = action.page.available
        ? reconcileOptimisticMessages(cur.optimisticMessages, mergedMessages)
        : cur.optimisticMessages;

      const {
        unavailableReason: _prevUnavailableReason,
        transcriptSessionId: _prevTranscriptSessionId,
        transcriptFileGeneration: _prevFileGeneration,
        ...restCur
      } = cur;
      const nextTranscriptSessionId = action.page.available
        ? (action.page.sessionId ?? (baselineReset ? undefined : cur.transcriptSessionId))
        : cur.transcriptSessionId;
      const nextFileGeneration = action.page.available
        ? (action.page.fileGeneration ?? (baselineReset ? undefined : cur.transcriptFileGeneration))
        : undefined;
      const nextBlurred =
        nextPrompt && cur.manuallyBlurredBlockedFingerprint === nextPrompt.screenFingerprint
          ? cur.manuallyBlurredBlockedFingerprint
          : null;
      return {
        ...params,
        herdrSession: {
          ...restCur,
          loading: false,
          chatAvailable: action.page.available,
          ...(action.page.reason ? { unavailableReason: action.page.reason } : {}),
          ...(nextTranscriptSessionId !== undefined
            ? { transcriptSessionId: nextTranscriptSessionId }
            : {}),
          ...(nextFileGeneration !== undefined
            ? { transcriptFileGeneration: nextFileGeneration }
            : {}),
          messages: mergedMessages,
          optimisticMessages: nextOptimistic,
          hasMore: nextHasMore,
          oldestIndex: nextOldestIndex,
          loadedLimit: baselineReset
            ? action.loadedLimit
            : Math.max(cur.loadedLimit, action.loadedLimit),
          blockedPrompt: nextPrompt,
          manuallyBlurredBlockedFingerprint: nextBlurred,
          ...(invalidated ? { blockedReplyTarget: null, blockedReplyDraft: "" } : {}),
          hasUnreadBelow: cur.scrollPinnedBottom ? false : hasNewTail || cur.hasUnreadBelow,
          errorLine: null,
        },
        ...(invalidated ? { blockedReplyInvalidated: true } : {}),
      };
    }

    case "apply_older_page": {
      const cur = params.herdrSession;
      if (!cur || cur.address !== action.page.address || cur.exited) return params;
      if (
        cur.terminalInstanceId !== undefined &&
        action.page.terminalInstanceId !== undefined &&
        action.page.terminalInstanceId !== cur.terminalInstanceId
      ) {
        return {
          ...params,
          herdrSession: {
            ...cur,
            exited: true,
            loading: false,
            loadingOlder: false,
            blockedPrompt: null,
            blockedReplyTarget: null,
            blockedReplyDraft: "",
          },
        };
      }
      if (action.page.generationChanged) {
        const nextFileGeneration = action.page.fileGeneration;
        const {
          transcriptFileGeneration: _prevGen,
          transcriptSessionId: _prevSession,
          ...restCur
        } = cur;
        return {
          ...params,
          herdrSession: {
            ...restCur,
            loading: false,
            loadingOlder: false,
            chatAvailable: action.page.available,
            ...(action.page.sessionId !== undefined
              ? { transcriptSessionId: action.page.sessionId }
              : {}),
            ...(nextFileGeneration !== undefined
              ? { transcriptFileGeneration: nextFileGeneration }
              : {}),
            messages: action.page.available ? action.page.messages : [],
            hasMore: action.page.available ? action.page.hasMore : false,
            oldestIndex: action.page.available ? (action.page.startIndex ?? null) : null,
            loadedLimit: action.loadedLimit,
          },
        };
      }
      if (
        cur.transcriptSessionId !== undefined &&
        action.page.sessionId !== undefined &&
        action.page.sessionId !== cur.transcriptSessionId
      ) {
        return {
          ...params,
          herdrSession: {
            ...cur,
            loading: false,
            loadingOlder: false,
          },
        };
      }
      if (
        cur.transcriptFileGeneration !== undefined &&
        action.page.fileGeneration !== undefined &&
        action.page.fileGeneration !== cur.transcriptFileGeneration
      ) {
        return {
          ...params,
          herdrSession: {
            ...cur,
            loading: false,
            loadingOlder: false,
          },
        };
      }
      const merged =
        action.page.startIndex !== undefined
          ? mergeOlderHerdrMessages(action.page.messages, cur.messages)
          : action.page.messages;
      return {
        ...params,
        herdrSession: {
          ...cur,
          loading: false,
          loadingOlder: false,
          chatAvailable: action.page.available,
          ...(action.page.fileGeneration !== undefined
            ? { transcriptFileGeneration: action.page.fileGeneration }
            : {}),
          messages: merged,
          hasMore: action.page.hasMore,
          oldestIndex:
            action.page.startIndex !== undefined
              ? cur.oldestIndex === null
                ? action.page.startIndex
                : Math.min(cur.oldestIndex, action.page.startIndex)
              : cur.oldestIndex,
          loadedLimit: Math.max(cur.loadedLimit, action.loadedLimit),
          scrollPinnedBottom: false,
        },
      };
    }

    case "set_blocked_prompt": {
      const cur = params.herdrSession;
      if (!cur) return params;
      const nextPrompt = action.prompt && action.prompt.blocked ? action.prompt : null;
      const invalidated = isBlockedReplyTargetInvalidated(cur.blockedReplyTarget, nextPrompt);
      return {
        ...params,
        herdrSession: {
          ...cur,
          blockedPrompt: nextPrompt,
          manuallyBlurredBlockedFingerprint:
            nextPrompt && cur.manuallyBlurredBlockedFingerprint === nextPrompt.screenFingerprint
              ? cur.manuallyBlurredBlockedFingerprint
              : null,
          ...(invalidated ? { blockedReplyTarget: null, blockedReplyDraft: "" } : {}),
        },
        ...(invalidated ? { blockedReplyInvalidated: true } : {}),
      };
    }

    case "clear_blocked_prompt_if_matches": {
      const cur = params.herdrSession;
      if (
        !cur ||
        !cur.blockedPrompt ||
        cur.address !== action.address ||
        cur.blockedPrompt.terminalInstanceId !== action.terminalInstanceId ||
        cur.blockedPrompt.turn !== action.turn ||
        cur.blockedPrompt.foregroundPid !== action.foregroundPid ||
        cur.blockedPrompt.foregroundProgram !== action.foregroundProgram ||
        cur.blockedPrompt.screenFingerprint !== action.screenFingerprint
      ) {
        return params;
      }
      return {
        ...params,
        herdrSession: {
          ...cur,
          blockedPrompt: null,
          blockedReplyTarget: null,
          blockedReplyDraft: "",
          manuallyBlurredBlockedFingerprint: null,
        },
      };
    }

    case "set_manually_blurred_blocked":
      if (!params.herdrSession) return params;
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          manuallyBlurredBlockedFingerprint: action.fingerprint,
        },
      };

    case "enter_blocked_reply":
      if (!params.herdrSession) return params;
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          blockedReplyTarget: action.target,
          blockedReplyDraft: "",
        },
      };

    case "set_blocked_reply_draft":
      if (!params.herdrSession) return params;
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          blockedReplyDraft: action.text,
        },
      };

    case "cancel_blocked_reply":
      if (!params.herdrSession) return params;
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          blockedReplyTarget: null,
          blockedReplyDraft: "",
        },
      };

    case "append_optimistic_user":
      if (!params.herdrSession) return params;
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          optimisticMessages: [...params.herdrSession.optimisticMessages, action.message],
          scrollPinnedBottom: true,
          hasUnreadBelow: false,
        },
      };

    case "update_optimistic_user":
      if (!params.herdrSession) return params;
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          optimisticMessages: params.herdrSession.optimisticMessages.map((item) =>
            item.id === action.id
              ? {
                  ...item,
                  ...(action.sentText !== undefined ? { sentText: action.sentText } : {}),
                }
              : item,
          ),
        },
      };

    case "remove_optimistic_user": {
      if (!params.herdrSession) return params;
      const filtered = params.herdrSession.optimisticMessages.filter((item) => item.id !== action.id);
      if (filtered.length === params.herdrSession.optimisticMessages.length) {
        return params;
      }
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          optimisticMessages: filtered,
        },
      };
    }

    case "enqueue_message": {
      const existing = params.herdrQueues[action.queueKey] ?? [];
      return {
        ...params,
        herdrQueues: {
          ...params.herdrQueues,
          [action.queueKey]: action.prepend
            ? [action.message, ...existing]
            : [...existing, action.message],
        },
      };
    }

    case "pop_last_queued": {
      const existing = params.herdrQueues[action.queueKey] ?? [];
      if (existing.length === 0) return params;
      const nextList = existing.slice(0, -1);
      const nextQueues = { ...params.herdrQueues };
      if (nextList.length === 0) {
        delete nextQueues[action.queueKey];
      } else {
        nextQueues[action.queueKey] = nextList;
      }
      return { ...params, herdrQueues: nextQueues };
    }

    case "remove_queued_by_id": {
      const existing = params.herdrQueues[action.queueKey] ?? [];
      if (existing.length === 0) return params;
      const nextList = existing.filter((item) => item.id !== action.id);
      if (nextList.length === existing.length) return params;
      const nextQueues = { ...params.herdrQueues };
      if (nextList.length === 0) {
        delete nextQueues[action.queueKey];
      } else {
        nextQueues[action.queueKey] = nextList;
      }
      return { ...params, herdrQueues: nextQueues };
    }

    case "clear_queue": {
      if (!(action.queueKey in params.herdrQueues)) return params;
      const nextQueues = { ...params.herdrQueues };
      delete nextQueues[action.queueKey];
      return { ...params, herdrQueues: nextQueues };
    }

    case "set_scroll_pinned":
      if (!params.herdrSession) return params;
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          scrollPinnedBottom: action.pinned,
          hasUnreadBelow: action.pinned ? false : params.herdrSession.hasUnreadBelow,
        },
      };

    case "set_error":
      if (!params.herdrSession) return params;
      return {
        ...params,
        herdrSession: {
          ...params.herdrSession,
          loading: false,
          loadingOlder: false,
          errorLine: action.errorLine,
        },
      };
  }
}
