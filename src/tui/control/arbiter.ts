import { TUI_LAYOUT } from "../design/tokens.ts";
import { isHerdrSessionWorking } from "../state/herdr-session.ts";
import { isHostBusy } from "../state/reducer.ts";
import type { TuiOverlayKind, TuiState } from "../state/types.ts";
import { arbitrateHerdrSessionKeyPress } from "./herdr-arbiter.ts";
import { arbitrateMindDocKeyPress } from "./mind-doc.ts";
import type { MindDocKeyIntent } from "./mind-doc.ts";

export interface ArbiterKeyInput {
  readonly name: string;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly shift: boolean;
  readonly sequence?: string;
}

export interface ArbiterContext {
  readonly state: TuiState;
  readonly composerText: string;
  readonly cursorAtStart: boolean;
  readonly cursorAtFirstLine: boolean;
  readonly cursorAtLastLine: boolean;
  readonly nowMs: number;
  readonly hasSelection?: boolean;
  readonly hasFoldedPasteBeforeCursor?: boolean;
  readonly herdrUploadingHead?: boolean;
}

export type TuiKeyIntent =
  | { readonly kind: "pass_to_editor" }
  | { readonly kind: "noop" }
  | { readonly kind: "copy_selection" }
  | { readonly kind: "clear_selection" }
  | { readonly kind: "clear_composer" }
  | { readonly kind: "abort_turn" }
  | { readonly kind: "arm_exit"; readonly untilMs: number }
  | { readonly kind: "exit" }
  | { readonly kind: "skip_boot_intro" }
  | { readonly kind: "skip_exit_animation" }
  | { readonly kind: "cancel_autoscroll" }
  | { readonly kind: "toggle_tool_details" }
  | { readonly kind: "submit_or_queue" }
  | { readonly kind: "submit_interrupt" }
  | { readonly kind: "insert_newline" }
  | { readonly kind: "pop_queued_to_composer" }
  | { readonly kind: "history_prev" }
  | { readonly kind: "history_next" }
  | { readonly kind: "remove_last_attachment" }
  | { readonly kind: "remove_folded_paste" }
  | { readonly kind: "read_clipboard_image" }
  | { readonly kind: "scroll_page"; readonly direction: "up" | "down" }
  | { readonly kind: "scroll_edge"; readonly edge: "top" | "bottom" }
  | { readonly kind: "suggest_move"; readonly delta: number }
  | { readonly kind: "suggest_accept" }
  | { readonly kind: "suggest_close" }
  | { readonly kind: "focus_toggle_approval" }
  | { readonly kind: "approval_allow_once" }
  | { readonly kind: "approval_allow_session" }
  | { readonly kind: "approval_deny" }
  | { readonly kind: "approval_enter_reason" }
  | { readonly kind: "approval_toggle_expand" }
  | { readonly kind: "approval_reason_char"; readonly char: string }
  | { readonly kind: "approval_reason_backspace" }
  | { readonly kind: "approval_reason_cancel" }
  | { readonly kind: "approval_reason_submit" }
  | { readonly kind: "overlay_open"; readonly overlayKind: TuiOverlayKind }
  | { readonly kind: "overlay_close" }
  | { readonly kind: "overlay_move"; readonly delta: number }
  | { readonly kind: "overlay_action"; readonly action: string }
  | { readonly kind: "overlay_input_char"; readonly char: string }
  | { readonly kind: "overlay_input_backspace" }
  | { readonly kind: "overlay_input_cancel" }
  | { readonly kind: "overlay_input_submit" }
  | { readonly kind: "herdr_exit_session" }
  | { readonly kind: "herdr_focus_window" }
  | { readonly kind: "herdr_refresh" }
  | { readonly kind: "herdr_load_older" }
  | { readonly kind: "herdr_focus_toggle_blocked" }
  | { readonly kind: "herdr_blocked_quick_key"; readonly key: string }
  | { readonly kind: "herdr_blocked_enter_reply" }
  | { readonly kind: "herdr_blocked_reply_char"; readonly char: string }
  | { readonly kind: "herdr_blocked_reply_backspace" }
  | { readonly kind: "herdr_blocked_reply_clear" }
  | { readonly kind: "herdr_blocked_reply_cancel" }
  | { readonly kind: "herdr_blocked_reply_submit" }
  | MindDocKeyIntent;

function isPrintableSequence(key: ArbiterKeyInput): boolean {
  if (key.ctrl || key.meta) return false;
  const seq = key.sequence ?? "";
  return seq.length > 0 && seq.charCodeAt(0) >= 32;
}

export function arbitrateKeyPress(key: ArbiterKeyInput, ctx: ArbiterContext): TuiKeyIntent {
  const { state } = ctx;
  const name = key.name.toLowerCase();
  const busy =
    state.herdrSession !== null
      ? isHerdrSessionWorking(state.herdrSession)
      : isHostBusy(state);
  const composerEmpty = ctx.composerText.length === 0;
  const hasSelection = ctx.hasSelection === true;

  if (state.lifecycleStage === "exiting") {
    if (key.ctrl && name === "c") {
      return { kind: "skip_exit_animation" };
    }
    return { kind: "noop" };
  }

  if (state.lifecycleStage === "booting" || !state.hostReady) {
    if (key.ctrl && name === "c") {
      return { kind: "exit" };
    }
    if (state.lifecycleStage === "booting" && state.hostReady) {
      return { kind: "skip_boot_intro" };
    }
    return { kind: "noop" };
  }

  if (state.autoscroll !== null && name === "escape") {
    return { kind: "cancel_autoscroll" };
  }

  if (state.overlay === null && state.mindDoc !== null) {
    return arbitrateMindDocKeyPress(key, {
      doc: state.mindDoc,
      exitArmedUntilMs: state.exitArmedUntilMs,
      nowMs: ctx.nowMs,
      hasSelection,
      hostBusy: isHostBusy(state),
    });
  }

  if (key.ctrl && name === "c") {
    if (hasSelection) {
      return { kind: "copy_selection" };
    }
    if (
      state.focusLayer === "herdr_blocked_reply" &&
      (state.herdrSession?.blockedReplyDraft.length ?? 0) > 0
    ) {
      return { kind: "herdr_blocked_reply_clear" };
    }
    if (!composerEmpty) {
      return { kind: "clear_composer" };
    }
    if (busy) {
      return { kind: "abort_turn" };
    }
    if (state.exitArmedUntilMs !== null && ctx.nowMs < state.exitArmedUntilMs) {
      return { kind: "exit" };
    }
    return { kind: "arm_exit", untilMs: ctx.nowMs + TUI_LAYOUT.exitConfirmWindowMs };
  }

  if (hasSelection && name === "escape") {
    return { kind: "clear_selection" };
  }

  if (key.ctrl && name === "d" && !busy && composerEmpty && state.overlay === null) {
    return { kind: "exit" };
  }

  if (state.overlay !== null) {
    const ov = state.overlay;
    if (ov.inputMode !== null) {
      if (name === "escape") return { kind: "overlay_input_cancel" };
      if (name === "return" || name === "enter") return { kind: "overlay_input_submit" };
      if (name === "backspace") return { kind: "overlay_input_backspace" };
      if (isPrintableSequence(key)) {
        return { kind: "overlay_input_char", char: key.sequence ?? "" };
      }
      return { kind: "noop" };
    }

    if (name === "escape") return { kind: "overlay_close" };
    if (name === "up" || name === "k") return { kind: "overlay_move", delta: -1 };
    if (name === "down" || name === "j") return { kind: "overlay_move", delta: 1 };
    if (name === "left" || name === "h") return { kind: "overlay_action", action: "left" };
    if (name === "right" || name === "l") {
      if (ov.kind === "models") return { kind: "overlay_action", action: "right" };
      if (name === "right") return { kind: "overlay_action", action: "right" };
    }
    if (name === "tab") return { kind: "overlay_action", action: "tab" };
    if (name === "return" || name === "enter") return { kind: "overlay_action", action: "enter" };
    if (name === "space") return { kind: "overlay_action", action: "space" };
    if (name === "pageup") return { kind: "overlay_action", action: "pageup" };
    if (name === "pagedown") return { kind: "overlay_action", action: "pagedown" };
    if (!key.ctrl && !key.meta && name.length === 1) {
      return { kind: "overlay_action", action: name };
    }
    return { kind: "noop" };
  }

  if (
    key.ctrl &&
    name === "o" &&
    state.focusLayer !== "approval_reason" &&
    state.focusLayer !== "herdr_blocked_reply"
  ) {
    return { kind: "toggle_tool_details" };
  }

  if (state.herdrSession !== null) {
    return arbitrateHerdrSessionKeyPress(key, ctx);
  }

  if (state.focusLayer === "approval_reason" && state.pendingApprovals.length > 0) {
    if (name === "escape") return { kind: "approval_reason_cancel" };
    if (name === "return" || name === "enter") return { kind: "approval_reason_submit" };
    if (name === "backspace") return { kind: "approval_reason_backspace" };
    if (isPrintableSequence(key)) {
      return { kind: "approval_reason_char", char: key.sequence ?? "" };
    }
    return { kind: "noop" };
  }

  if (state.focusLayer === "approval" && state.pendingApprovals.length > 0) {
    if (name === "tab") return { kind: "focus_toggle_approval" };
    if (name === "return" || name === "enter" || name === "y") {
      return { kind: "approval_allow_once" };
    }
    if (name === "s") return { kind: "approval_allow_session" };
    if (name === "n") return { kind: "approval_deny" };
    if (name === "d") return { kind: "approval_enter_reason" };
    if (name === "e") return { kind: "approval_toggle_expand" };
    if (name === "escape") return busy ? { kind: "abort_turn" } : { kind: "noop" };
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
    if (busy) return { kind: "abort_turn" };
    return { kind: "noop" };
  }

  if (name === "tab" && state.pendingApprovals.length > 0 && state.suggestMode === null) {
    return { kind: "focus_toggle_approval" };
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

  if (name === "backspace" && !key.ctrl && !key.meta && !key.shift && ctx.hasFoldedPasteBeforeCursor) {
    return { kind: "remove_folded_paste" };
  }

  if (name === "backspace" && ctx.cursorAtStart && state.attachments.length > 0) {
    return { kind: "remove_last_attachment" };
  }

  if (name === "up" && !key.ctrl && !key.meta) {
    if (composerEmpty && state.localQueue.length > 0) {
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
