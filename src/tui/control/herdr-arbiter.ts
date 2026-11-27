import type { ArbiterContext, ArbiterKeyInput, TuiKeyIntent } from "./arbiter.ts";
import { isHerdrSessionWorking } from "../state/herdr-session.ts";

function isPrintableSequence(key: ArbiterKeyInput): boolean {
  if (key.ctrl || key.meta) return false;
  const seq = key.sequence ?? "";
  return seq.length > 0 && seq.charCodeAt(0) >= 32;
}

export function arbitrateHerdrSessionKeyPress(
  key: ArbiterKeyInput,
  ctx: ArbiterContext,
): TuiKeyIntent {
  const { state } = ctx;
  const session = state.herdrSession;
  if (!session) {
    return { kind: "pass_to_editor" };
  }

  const name = key.name.toLowerCase();
  const composerEmpty = ctx.composerText.length === 0;
  const working = isHerdrSessionWorking(session);
  const hasBlocked = session.blockedPrompt !== null && session.blockedPrompt.blocked;
  const currentQueue = state.herdrQueues[session.queueKey] ?? [];

  if (state.focusLayer === "herdr_blocked_reply" && hasBlocked) {
    if (name === "escape") return { kind: "herdr_blocked_reply_cancel" };
    if (name === "return" || name === "enter") return { kind: "herdr_blocked_reply_submit" };
    if (name === "backspace") return { kind: "herdr_blocked_reply_backspace" };
    if (isPrintableSequence(key)) {
      return { kind: "herdr_blocked_reply_char", char: key.sequence ?? "" };
    }
    return { kind: "noop" };
  }

  if (state.focusLayer === "herdr_blocked" && hasBlocked) {
    if (name === "tab") return { kind: "herdr_focus_toggle_blocked" };
    if (name === "escape" || (key.meta && name === "b")) return { kind: "herdr_exit_session" };
    if (name === "pageup") return { kind: "scroll_page", direction: "up" };
    if (name === "pagedown") return { kind: "scroll_page", direction: "down" };
    if (key.ctrl && name === "home") return { kind: "scroll_edge", edge: "top" };
    if (key.ctrl && name === "end") return { kind: "scroll_edge", edge: "bottom" };
    if (!key.ctrl && !key.meta) {
      if (name === "g") return { kind: "herdr_focus_window" };
      if (name === "r") return { kind: "herdr_refresh" };
      if (name === "b") return { kind: "herdr_blocked_enter_reply" };
      if (name === "y" || name === "n" || /^[1-9]$/.test(name)) {
        return { kind: "herdr_blocked_quick_key", key: name };
      }
    }
    return { kind: "noop" };
  }

  if (state.focusLayer === "suggest" && state.suggestItems.length > 0) {
    if (name === "up") return { kind: "suggest_move", delta: -1 };
    if (name === "down") return { kind: "suggest_move", delta: 1 };
    if (name === "tab" || name === "return" || name === "enter") {
      return { kind: "suggest_accept" };
    }
    if (name === "escape") return { kind: "suggest_close" };
  }

  if (name === "escape") {
    if (state.suggestMode !== null) return { kind: "suggest_close" };
    if (working || ctx.herdrUploadingHead === true) return { kind: "abort_turn" };
    return { kind: "herdr_exit_session" };
  }

  if (name === "tab" && hasBlocked && state.suggestMode === null) {
    return { kind: "herdr_focus_toggle_blocked" };
  }

  if (key.meta && name === "b") {
    return { kind: "herdr_exit_session" };
  }

  if (key.meta && name === "g") {
    return { kind: "herdr_focus_window" };
  }

  if (key.ctrl && name === "r") {
    return { kind: "herdr_refresh" };
  }

  if (key.ctrl && name === "p") {
    return { kind: "herdr_load_older" };
  }

  if (key.meta && name === "v") {
    return { kind: "read_clipboard_image" };
  }

  if ((key.ctrl && (name === "return" || name === "enter")) || (key.ctrl && name === "g")) {
    return { kind: "submit_interrupt" };
  }

  if (
    (key.shift && (name === "return" || name === "enter")) ||
    (key.meta && (name === "return" || name === "enter")) ||
    (key.ctrl && name === "j")
  ) {
    return { kind: "insert_newline" };
  }

  if ((name === "return" || name === "enter") && !key.shift && !key.ctrl && !key.meta) {
    return { kind: "submit_or_queue" };
  }

  if (name === "backspace" && ctx.cursorAtStart && state.attachments.length > 0) {
    return { kind: "remove_last_attachment" };
  }

  if (name === "up" && !key.ctrl && !key.meta) {
    if (composerEmpty && currentQueue.length > 0) {
      return { kind: "pop_queued_to_composer" };
    }
    if (ctx.cursorAtFirstLine && state.inputHistory.length > 0) {
      return { kind: "history_prev" };
    }
  }

  if (name === "down" && !key.ctrl && !key.meta) {
    if (ctx.cursorAtLastLine && state.inputHistoryCursor >= 0) {
      return { kind: "history_next" };
    }
  }

  if (name === "pageup") return { kind: "scroll_page", direction: "up" };
  if (name === "pagedown") return { kind: "scroll_page", direction: "down" };
  if (key.ctrl && name === "home") return { kind: "scroll_edge", edge: "top" };
  if (key.ctrl && name === "end") return { kind: "scroll_edge", edge: "bottom" };

  return { kind: "pass_to_editor" };
}
