import { formatIsoDate } from "../../context/prefix.ts";
import type { SessionEvent, SessionSegmentEvents } from "../../session/types.ts";
import { unicodeLength } from "./storage.ts";
import { DEFAULT_MAX_BATCH_CHARS, DEFAULT_MAX_SINGLE_MESSAGE_CHARS } from "./types.ts";
import type { CleanedBatch, CleanedMessage, CleanedTurn, MindCursor } from "./types.ts";

interface LogicalEventRecord {
  readonly origSegment: number;
  readonly origSeq: number;
  readonly event: SessionEvent;
}

export interface CleanSegmentsOptions {
  readonly trustedChannels: ReadonlySet<string>;
  readonly cursor: MindCursor | null;
  readonly maxTurnStartSegment?: number;
  readonly maxBatchChars?: number;
  readonly maxSingleMessageChars?: number;
}

export interface FormattedHistorySegment {
  readonly segment: number;
  readonly title: string;
  readonly body: string;
  readonly validFromMs: number;
  readonly sourceRef: string;
}

function formatLocalTimestamp(iso: string): { readonly date: string; readonly display: string } {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    const fallback = iso.slice(0, 10) || "1970-01-01";
    return { date: fallback, display: fallback };
  }
  const date = formatIsoDate(parsed);
  const hh = String(parsed.getHours()).padStart(2, "0");
  const mm = String(parsed.getMinutes()).padStart(2, "0");
  return { date, display: `${date} ${hh}:${mm}` };
}

function truncateHeadTail(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return text;
  }
  const marker = "\n... [已截断超长文本] ...\n";
  const markerLen = unicodeLength(marker);
  if (maxChars <= markerLen + 20) {
    return chars.slice(0, Math.max(1, maxChars)).join("");
  }
  const budget = maxChars - markerLen;
  const headLen = Math.ceil(budget * 0.65);
  const tailLen = budget - headLen;
  return `${chars.slice(0, headLen).join("")}${marker}${chars.slice(chars.length - tailLen).join("")}`;
}

function comparePos(aSeg: number, aSeq: number, bSeg: number, bSeq: number): number {
  if (aSeg !== bSeg) return aSeg - bSeg;
  return aSeq - bSeq;
}

function isAfterCursor(segment: number, seq: number, cursor: MindCursor | null): boolean {
  if (!cursor) return true;
  return comparePos(segment, seq, cursor.segment, cursor.lastSeq) > 0;
}

export function formatAnchor(segment: number, seq: number): string {
  return `amadeus:seg${segment}#${seq}`;
}

export function parseAnchor(anchor: string): { readonly segment: number; readonly seq: number } | null {
  const match = /^(?:amadeus:)?seg(\d+)#(\d+)$/.exec(anchor.trim());
  if (!match) return null;
  const segment = Number(match[1]);
  const seq = Number(match[2]);
  if (!Number.isInteger(segment) || segment < 1 || !Number.isInteger(seq) || seq < 1) {
    return null;
  }
  return { segment, seq };
}

function formatMessageLine(msg: CleanedMessage): string {
  const roleLabel = msg.role === "user" ? "User" : "Assistant";
  const { display } = formatLocalTimestamp(msg.ts);
  return `[${display} | seg${msg.segment}#${msg.seq}] ${roleLabel}: ${msg.text}`;
}

function deduplicateLogicalEvents(
  segments: readonly SessionSegmentEvents[],
): LogicalEventRecord[] {
  const byKey = new Map<string, LogicalEventRecord>();
  for (const seg of segments) {
    for (const ev of seg.events) {
      const origSegment = ev.carriedFrom?.segment ?? seg.segment;
      const origSeq = ev.carriedFrom?.seq ?? ev.seq;
      const key = `${origSegment}:${origSeq}`;
      const existing = byKey.get(key);
      if (!existing || (!ev.carriedFrom && existing.event.carriedFrom)) {
        byKey.set(key, { origSegment, origSeq, event: ev });
      }
    }
  }

  return [...byKey.values()].sort((a, b) =>
    comparePos(a.origSegment, a.origSeq, b.origSegment, b.origSeq),
  );
}

interface BuiltLogicalTurns {
  readonly closedTurns: readonly CleanedTurn[];
  readonly lastSafeAdvancePos: { readonly segment: number; readonly seq: number } | null;
}

function buildClosedTurns(
  logicalEvents: readonly LogicalEventRecord[],
  trustedChannels: ReadonlySet<string>,
  maxSingleMessageChars: number,
  maxTurnStartSegment?: number,
): BuiltLogicalTurns {
  const turns: CleanedTurn[] = [];
  let lastSafeAdvancePos: { segment: number; seq: number } | null = null;
  let activeTurn: {
    trusted: boolean;
    messages: CleanedMessage[];
    startSegment: number;
    startSeq: number;
    endSegment: number;
    endSeq: number;
    hasFinalAssistantReply: boolean;
  } | null = null;

  const finalizeTurn = (forceClosed: boolean): boolean => {
    if (!activeTurn) return false;
    if (!forceClosed && !activeTurn.hasFinalAssistantReply) {
      return false;
    }
    if (maxTurnStartSegment === undefined || activeTurn.startSegment <= maxTurnStartSegment) {
      turns.push({
        trusted: activeTurn.trusted,
        messages: activeTurn.messages,
        startSegment: activeTurn.startSegment,
        startSeq: activeTurn.startSeq,
        endSegment: activeTurn.endSegment,
        endSeq: activeTurn.endSeq,
      });
      lastSafeAdvancePos = { segment: activeTurn.endSegment, seq: activeTurn.endSeq };
    }
    activeTurn = null;
    return true;
  };

  for (const rec of logicalEvents) {
    const ev = rec.event;
    if (ev.type === "user_message") {
      finalizeTurn(true);
      if (maxTurnStartSegment !== undefined && rec.origSegment > maxTurnStartSegment) {
        break;
      }
      const trusted = ev.origin !== "system_trigger" && trustedChannels.has(ev.channel);
      const { date } = formatLocalTimestamp(ev.ts);
      const cleanText = truncateHeadTail(ev.content.trim(), maxSingleMessageChars);
      activeTurn = {
        trusted,
        messages:
          trusted && cleanText.length > 0
            ? [
                {
                  role: "user",
                  text: cleanText,
                  ts: ev.ts,
                  segment: rec.origSegment,
                  seq: rec.origSeq,
                  anchor: formatAnchor(rec.origSegment, rec.origSeq),
                  date,
                },
              ]
            : [],
        startSegment: rec.origSegment,
        startSeq: rec.origSeq,
        endSegment: rec.origSegment,
        endSeq: rec.origSeq,
        hasFinalAssistantReply: false,
      };
      continue;
    }

    if (!activeTurn) {
      if (maxTurnStartSegment === undefined || rec.origSegment <= maxTurnStartSegment) {
        lastSafeAdvancePos = { segment: rec.origSegment, seq: rec.origSeq };
      }
      continue;
    }

    if (ev.type === "assistant_message") {
      activeTurn.endSegment = rec.origSegment;
      activeTurn.endSeq = rec.origSeq;
      const hasTools = Boolean(ev.toolCalls && ev.toolCalls.length > 0);
      const trimmed = ev.content.trim();
      if (activeTurn.trusted && trimmed.length > 0) {
        const { date } = formatLocalTimestamp(ev.ts);
        activeTurn.messages.push({
          role: "assistant",
          text: truncateHeadTail(trimmed, maxSingleMessageChars),
          ts: ev.ts,
          segment: rec.origSegment,
          seq: rec.origSeq,
          anchor: formatAnchor(rec.origSegment, rec.origSeq),
          date,
        });
      }
      if (!hasTools) {
        activeTurn.hasFinalAssistantReply = true;
      }
      continue;
    }

    if (ev.type === "tool_result") {
      activeTurn.endSegment = rec.origSegment;
      activeTurn.endSeq = rec.origSeq;
      continue;
    }

    if (
      activeTurn.hasFinalAssistantReply &&
      (maxTurnStartSegment === undefined || rec.origSegment <= maxTurnStartSegment)
    ) {
      finalizeTurn(false);
      lastSafeAdvancePos = { segment: rec.origSegment, seq: rec.origSeq };
    }
  }

  finalizeTurn(false);
  return { closedTurns: turns, lastSafeAdvancePos };
}

function renderTurnWithVisibleSources(
  turn: CleanedTurn,
  budgetChars: number,
): { readonly text: string; readonly sources: ReadonlyMap<string, string> } {
  const sources = new Map<string, string>();
  if (!turn.trusted || turn.messages.length === 0) {
    return { text: "", sources };
  }
  const fullLines = turn.messages.map((m) => formatMessageLine(m));
  const full = fullLines.join("\n");
  if (unicodeLength(full) <= budgetChars) {
    for (const m of turn.messages) {
      sources.set(m.anchor, m.date);
    }
    return { text: full, sources };
  }

  const perMsgBudget = Math.max(
    160,
    Math.floor((budgetChars - turn.messages.length * 48) / turn.messages.length),
  );
  const keptLines: string[] = [];
  let usedChars = 0;
  for (const m of turn.messages) {
    const clippedMsg: CleanedMessage = {
      ...m,
      text: truncateHeadTail(m.text, perMsgBudget),
    };
    const line = formatMessageLine(clippedMsg);
    const lineLen = unicodeLength(line);
    if (keptLines.length > 0 && usedChars + 1 + lineLen > budgetChars) {
      break;
    }
    const finalLine = lineLen > budgetChars ? truncateHeadTail(line, budgetChars) : line;
    keptLines.push(finalLine);
    usedChars += (keptLines.length > 1 ? 1 : 0) + unicodeLength(finalLine);
    sources.set(m.anchor, m.date);
  }
  return { text: keptLines.join("\n"), sources };
}

export function buildDaydreamBatches(
  segments: readonly SessionSegmentEvents[],
  options: CleanSegmentsOptions,
): CleanedBatch[] {
  const maxBatchChars = options.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS;
  const maxSingleMessageChars = options.maxSingleMessageChars ?? DEFAULT_MAX_SINGLE_MESSAGE_CHARS;

  const logical = deduplicateLogicalEvents(segments);
  const { closedTurns, lastSafeAdvancePos } = buildClosedTurns(
    logical,
    options.trustedChannels,
    maxSingleMessageChars,
    options.maxTurnStartSegment,
  );

  const pendingTurns = closedTurns.filter((turn) =>
    isAfterCursor(turn.endSegment, turn.endSeq, options.cursor),
  );

  if (pendingTurns.length === 0) {
    if (
      lastSafeAdvancePos &&
      isAfterCursor(lastSafeAdvancePos.segment, lastSafeAdvancePos.seq, options.cursor)
    ) {
      return [
        {
          formattedTranscript: "",
          hasTrustedUserMessage: false,
          validSources: new Map(),
          endCursor: {
            version: 1,
            segment: lastSafeAdvancePos.segment,
            lastSeq: lastSafeAdvancePos.seq,
          },
          turnCount: 0,
        },
      ];
    }
    return [];
  }

  const batches: CleanedBatch[] = [];
  let currentBlocks: string[] = [];
  let currentChars = 0;
  let currentSources = new Map<string, string>();
  let currentHasTrustedUser = false;
  let currentTurnCount = 0;
  let lastEndCursor: MindCursor | null = null;

  const flush = (): void => {
    if (!lastEndCursor) return;
    const formattedTranscript = currentBlocks.join("\n\n");
    batches.push({
      formattedTranscript,
      hasTrustedUserMessage: currentHasTrustedUser && currentSources.size > 0,
      validSources: currentSources,
      endCursor: lastEndCursor,
      turnCount: currentTurnCount,
    });
    currentBlocks = [];
    currentChars = 0;
    currentSources = new Map<string, string>();
    currentHasTrustedUser = false;
    currentTurnCount = 0;
    lastEndCursor = null;
  };

  for (const turn of pendingTurns) {
    const rendered = renderTurnWithVisibleSources(turn, maxBatchChars);
    const blockChars = unicodeLength(rendered.text);

    if (
      lastEndCursor !== null &&
      rendered.text.length > 0 &&
      currentChars + blockChars + 2 > maxBatchChars
    ) {
      flush();
    }

    if (rendered.text.length > 0) {
      currentBlocks.push(rendered.text);
      currentChars += blockChars + (currentBlocks.length > 1 ? 2 : 0);
      for (const [anchor, date] of rendered.sources) {
        currentSources.set(anchor, date);
      }
      if (turn.messages.some((m) => m.role === "user" && rendered.sources.has(m.anchor))) {
        currentHasTrustedUser = true;
      }
    }
    currentTurnCount++;
    lastEndCursor = {
      version: 1,
      segment: turn.endSegment,
      lastSeq: turn.endSeq,
    };
  }

  if (
    lastSafeAdvancePos &&
    lastEndCursor &&
    comparePos(
      lastSafeAdvancePos.segment,
      lastSafeAdvancePos.seq,
      lastEndCursor.segment,
      lastEndCursor.lastSeq,
    ) > 0
  ) {
    lastEndCursor = {
      version: 1,
      segment: lastSafeAdvancePos.segment,
      lastSeq: lastSafeAdvancePos.seq,
    };
  }

  flush();
  return batches;
}

export function formatSegmentForHistoryIndex(
  seg: SessionSegmentEvents,
  trustedChannels?: ReadonlySet<string>,
): FormattedHistorySegment | null {
  const lines: string[] = [];
  let firstUserSnippet = "";
  let latestMs = 0;
  let currentTurnTrusted = true;

  for (const ev of seg.events) {
    if (ev.carriedFrom) {
      if (ev.type === "user_message") {
        currentTurnTrusted =
          ev.origin !== "system_trigger" && (!trustedChannels || trustedChannels.has(ev.channel));
      }
      continue;
    }
    const evMs = Date.parse(ev.ts);
    if (!Number.isNaN(evMs) && evMs > latestMs) {
      latestMs = evMs;
    }

    if (ev.type === "user_message") {
      currentTurnTrusted =
        ev.origin !== "system_trigger" && (!trustedChannels || trustedChannels.has(ev.channel));
      if (!currentTurnTrusted) continue;
      const trimmed = ev.content.trim();
      if (trimmed.length === 0) continue;
      if (!firstUserSnippet) {
        firstUserSnippet = trimmed.replace(/\s+/g, " ").slice(0, 100);
      }
      const { display } = formatLocalTimestamp(ev.ts);
      lines.push(`[${display} | seg${seg.segment}#${ev.seq}] User: ${trimmed}`);
      continue;
    }

    if (ev.type === "assistant_message") {
      if (!currentTurnTrusted) continue;
      const trimmed = ev.content.trim();
      if (trimmed.length === 0) continue;
      const { display } = formatLocalTimestamp(ev.ts);
      lines.push(`[${display} | seg${seg.segment}#${ev.seq}] Assistant: ${trimmed}`);
    }
  }

  if (lines.length === 0) {
    return null;
  }

  return {
    segment: seg.segment,
    title: firstUserSnippet || `主会话分段 ${seg.segment}`,
    body: lines.join("\n"),
    validFromMs: latestMs > 0 ? latestMs : Date.now(),
    sourceRef: `amadeus:seg${seg.segment}`,
  };
}

export function extractHistoryWindow(
  segments: readonly SessionSegmentEvents[],
  targetSegment: number,
  targetSeq: number,
  windowTurns = 4,
  trustedChannels?: ReadonlySet<string>,
): string | null {
  const seg = segments.find((s) => s.segment === targetSegment);
  if (!seg) return null;

  const cleanLines: { readonly seq: number; readonly line: string }[] = [];
  let currentTurnTrusted = true;
  for (const ev of seg.events) {
    if (ev.carriedFrom) {
      if (ev.type === "user_message") {
        currentTurnTrusted =
          ev.origin !== "system_trigger" && (!trustedChannels || trustedChannels.has(ev.channel));
      }
      continue;
    }
    if (ev.type === "user_message") {
      currentTurnTrusted =
        ev.origin !== "system_trigger" && (!trustedChannels || trustedChannels.has(ev.channel));
      if (!currentTurnTrusted) continue;
      const trimmed = ev.content.trim();
      if (trimmed.length === 0) continue;
      const { display } = formatLocalTimestamp(ev.ts);
      cleanLines.push({
        seq: ev.seq,
        line: `[${display} | seg${seg.segment}#${ev.seq}] User: ${trimmed}`,
      });
    } else if (ev.type === "assistant_message") {
      if (!currentTurnTrusted) continue;
      const trimmed = ev.content.trim();
      if (trimmed.length === 0) continue;
      const { display } = formatLocalTimestamp(ev.ts);
      cleanLines.push({
        seq: ev.seq,
        line: `[${display} | seg${seg.segment}#${ev.seq}] Assistant: ${trimmed}`,
      });
    }
  }

  if (cleanLines.length === 0) return null;

  const centerIdx = cleanLines.findIndex((item) => item.seq === targetSeq);
  if (centerIdx === -1) {
    return null;
  }
  const half = Math.max(1, Math.min(20, Math.floor(windowTurns)));
  const start = Math.max(0, centerIdx - half);
  const end = Math.min(cleanLines.length, centerIdx + half + 1);

  return cleanLines
    .slice(start, end)
    .map((item) => item.line)
    .join("\n");
}
