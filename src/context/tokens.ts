import type { LlmMessage } from "../core/types.ts";
import type { SessionEvent } from "../session/types.ts";

const IMAGE_ESTIMATED_TOKENS = 1_000;
const MESSAGE_ROLE_OVERHEAD = 4;

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i);
    if (code === undefined) break;
    if (code > 0xffff) i++;
    if (code <= 0x7f) {
      units += 0.25;
    } else if (isCjkCodePoint(code)) {
      units += 1.2;
    } else {
      units += 1.0;
    }
  }
  return Math.ceil(units);
}

export function estimateMessageTokens(message: LlmMessage): number {
  let tokens = MESSAGE_ROLE_OVERHEAD;
  switch (message.role) {
    case "user":
      tokens += estimateTokens(message.content);
      if (message.images) tokens += message.images.length * IMAGE_ESTIMATED_TOKENS;
      return tokens;
    case "assistant":
      tokens += estimateTokens(message.content);
      if (message.reasoning) tokens += estimateTokens(message.reasoning);
      if (message.toolCalls) {
        for (const call of message.toolCalls) {
          tokens += estimateTokens(call.name) + estimateTokens(call.argumentsJson) + 4;
        }
      }
      return tokens;
    case "tool":
      tokens += estimateTokens(message.toolName) + estimateTokens(message.content);
      if (message.images) tokens += message.images.length * IMAGE_ESTIMATED_TOKENS;
      return tokens;
  }
}

export function estimateEventTokens(event: SessionEvent): number {
  switch (event.type) {
    case "user_message": {
      let tokens = MESSAGE_ROLE_OVERHEAD + estimateTokens(event.content);
      if (event.attachedTriggers && event.attachedTriggers.length > 0) {
        tokens += 32;
        for (const sig of event.attachedTriggers) {
          tokens += 24 + estimateTokens(sig.ruleName) + estimateTokens(sig.prompt);
          if (sig.eventContext) {
            tokens += estimateTokens(sig.eventContext) + 12;
          }
        }
      }
      if (event.turnMetaLines && event.turnMetaLines.length > 0) {
        tokens += estimateTokens(event.turnMetaLines.join("\n")) + 6;
      }
      if (event.images) {
        tokens += event.images.length * IMAGE_ESTIMATED_TOKENS;
      }
      return tokens;
    }
    case "assistant_message": {
      let tokens = MESSAGE_ROLE_OVERHEAD + estimateTokens(event.content);
      if (event.reasoning) tokens += estimateTokens(event.reasoning);
      if (event.toolCalls) {
        for (const call of event.toolCalls) {
          tokens += estimateTokens(call.name) + estimateTokens(call.argumentsJson) + 4;
        }
      }
      return tokens;
    }
    case "tool_result":
      return (
        MESSAGE_ROLE_OVERHEAD +
        estimateTokens(event.toolName) +
        estimateTokens(event.content) +
        (event.images ? event.images.length * IMAGE_ESTIMATED_TOKENS : 0)
      );
    case "segment_started":
      return MESSAGE_ROLE_OVERHEAD + estimateTokens(event.handoffSummary);
    case "session_created":
    case "segment_sealed":
    case "request_header":
    case "hook_blocked":
    case "tool_cleared_checkpoint":
    case "usage_recorded":
      return 0;
  }
}

function adjustSurrogateBoundary(text: string, cut: number, isTail: boolean): number {
  if (cut <= 0 || cut >= text.length) return cut;
  const prev = text.charCodeAt(cut - 1);
  const curr = text.charCodeAt(cut);
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
    return isTail ? cut + 1 : cut - 1;
  }
  return cut;
}

export function sliceHeadByTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) return "";
  if (estimateTokens(text) <= maxTokens) return text;

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const cut = adjustSurrogateBoundary(text, mid, false);
    if (estimateTokens(text.slice(0, cut)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  let cut = adjustSurrogateBoundary(text, low, false);
  const lastNewline = text.lastIndexOf("\n", cut);
  if (lastNewline > 0 && lastNewline >= Math.floor(cut * 0.75)) {
    cut = lastNewline;
  }
  return text.slice(0, cut);
}

export function sliceTailByTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) return "";
  if (estimateTokens(text) <= maxTokens) return text;

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const cut = adjustSurrogateBoundary(text, text.length - mid, true);
    if (estimateTokens(text.slice(cut)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  let cut = adjustSurrogateBoundary(text, text.length - low, true);
  const nextNewline = text.indexOf("\n", cut);
  const retainedLen = text.length - cut;
  if (nextNewline !== -1 && nextNewline - cut <= Math.floor(retainedLen * 0.25)) {
    cut = nextNewline + 1;
  }
  return text.slice(cut);
}
