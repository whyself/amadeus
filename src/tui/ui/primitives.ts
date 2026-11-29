import {
  bold,
  BoxRenderable,
  fg,
  link,
  MarkdownRenderable,
  RGBA,
  StyledText,
  TextAttributes,
  TextRenderable,
  underline,
} from "@opentui/core";
import type {
  MarkdownInlineSpan,
  MouseEvent,
  OptimizedBuffer,
  RenderContext,
  SyntaxStyle,
  TextChunk,
} from "@opentui/core";
import type { ServerToolSourceRef } from "../../core/types.ts";
import { TUI_GLYPHS, TUI_LAYOUT } from "../design/tokens.ts";
import type { TuiThemeTokens } from "../design/tokens.ts";
import {
  estimateDisplayWidth,
  hasLinkHostMismatch,
  sanitizeSingleLine,
  truncateToDisplayColumns,
  validateOpenableUrl,
} from "../state/sanitize.ts";
import type { TuiMessageItem } from "../state/types.ts";

export function plainChunk(text: string): TextChunk {
  return { __isChunk: true, text };
}

export function styledLine(chunks: readonly TextChunk[]): StyledText {
  return new StyledText([...chunks]);
}

function sameRgba(a: RGBA | undefined, b: RGBA | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
}

export function isSameStyledChunks(
  current: StyledText,
  nextChunks: readonly TextChunk[],
): boolean {
  const prevChunks = current.chunks;
  if (prevChunks.length !== nextChunks.length) return false;
  for (let i = 0; i < prevChunks.length; i++) {
    const a = prevChunks[i];
    const b = nextChunks[i];
    if (!a || !b) return false;
    if (
      a.text !== b.text ||
      (a.attributes ?? 0) !== (b.attributes ?? 0) ||
      (a.link?.url ?? "") !== (b.link?.url ?? "") ||
      !sameRgba(a.fg, b.fg) ||
      !sameRgba(a.bg, b.bg)
    ) {
      return false;
    }
  }
  return true;
}

export function updateTextNodeChunksIfChanged(
  node: TextRenderable,
  chunks: readonly TextChunk[],
): boolean {
  if (isSameStyledChunks(node.content, chunks)) {
    return false;
  }
  node.content = styledLine(chunks);
  return true;
}

export function createLinkChunk(theme: TuiThemeTokens, label: string, url: string): TextChunk {
  return link(url)(underline(fg(theme.accent)(label)));
}

export interface BareUrlMatch {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly url: string;
}

const COMMON_BARE_URL_TLDS = new Set<string>([
  "com",
  "org",
  "net",
  "io",
  "dev",
  "ai",
  "cn",
  "tw",
  "hk",
  "jp",
  "uk",
  "gov",
  "edu",
  "co",
  "me",
  "app",
  "xyz",
  "gg",
  "tv",
  "news",
  "site",
  "tech",
  "info",
  "wiki",
  "cloud",
  "blog",
  "page",
  "eu",
  "de",
  "fr",
  "kr",
  "au",
  "ca",
]);

const BARE_URL_PATTERN =
  /(https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef“”‘’]+)|((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,12}(?::\d{1,5})?(?:[/?#][^\s<>"'`\u3000-\u303f\uff00-\uffef“”‘’]*)?)/gi;

const HTML_BR_REPLACE_PATTERN = /[ \t]*<br\s*\/?>[ \t]*\n?/gi;
const HTML_BR_TAG_PATTERN = /<br\s*\/?>/gi;
const STANDALONE_HTML_BR_PATTERN = /^(?:<br\s*\/?>\s*)+$/i;
const AMBIGUOUS_ORDINAL_PATTERN =
  /[\u2460-\u249b\u24ea-\u24f4\u24ff\u2776-\u2793\u3251-\u325f\u32b1-\u32bf]/g;

function replaceAmbiguousOrdinal(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code === 0x24ea || code === 0x24ff) return "(0)";
  if (code >= 0x2460 && code <= 0x2473) return `(${code - 0x2460 + 1})`;
  if (code >= 0x2474 && code <= 0x2487) return `(${code - 0x2474 + 1})`;
  if (code >= 0x2488 && code <= 0x249b) return `${code - 0x2488 + 1}.`;
  if (code >= 0x24eb && code <= 0x24f4) return `(${code - 0x24eb + 11})`;
  if (code >= 0x2776 && code <= 0x277f) return `(${code - 0x2776 + 1})`;
  if (code >= 0x2780 && code <= 0x2789) return `(${code - 0x2780 + 1})`;
  if (code >= 0x278a && code <= 0x2793) return `(${code - 0x278a + 1})`;
  if (code >= 0x3251 && code <= 0x325f) return `(${code - 0x3251 + 21})`;
  if (code >= 0x32b1 && code <= 0x32bf) return `(${code - 0x32b1 + 36})`;
  return ch;
}

export function normalizeMarkdownDisplayText(text: string): string {
  if (text.length === 0) return text;
  const withBreaks = text.includes("<") ? text.replace(HTML_BR_REPLACE_PATTERN, "\n") : text;
  return withBreaks.replace(AMBIGUOUS_ORDINAL_PATTERN, replaceAmbiguousOrdinal);
}

function isMailtoUrl(rawUrl: string): boolean {
  return /^mailto:/i.test(rawUrl.trim());
}

function countChar(text: string, target: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === target) count += 1;
  }
  return count;
}

function trimUrlTrailingPunctuation(raw: string): string {
  let value = raw;
  while (value.length > 0) {
    const last = value[value.length - 1] ?? "";
    if (".,;:!?'\"`".includes(last)) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === ")" && countChar(value, ")") > countChar(value, "(")) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(value, "]") > countChar(value, "[")) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === "}" && countChar(value, "}") > countChar(value, "{")) {
      value = value.slice(0, -1);
      continue;
    }
    break;
  }
  return value;
}

export function extractBareUrlMatches(text: string): readonly BareUrlMatch[] {
  if (text.length === 0) return [];
  const matches: BareUrlMatch[] = [];
  BARE_URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_URL_PATTERN.exec(text)) !== null) {
    const start = match.index;
    const prevChar = start > 0 ? (text[start - 1] ?? "") : "";
    const withProtocol = match[1];
    const withoutProtocol = match[2];

    if (withoutProtocol !== undefined) {
      if (prevChar.length > 0 && /[a-z0-9_.\-/@:\\]/i.test(prevChar)) {
        continue;
      }
      const trimmed = trimUrlTrailingPunctuation(withoutProtocol);
      if (trimmed.length === 0) continue;
      const end = start + trimmed.length;
      const nextChar = end < text.length ? (text[end] ?? "") : "";
      if (nextChar.length > 0 && /[a-z0-9_\-@]/i.test(nextChar)) {
        continue;
      }
      const hostPart = trimmed.split(/[/?#:]/, 1)[0] ?? "";
      const labels = hostPart.toLowerCase().split(".");
      const tld = labels[labels.length - 1] ?? "";
      if (labels.length < 2 || !COMMON_BARE_URL_TLDS.has(tld)) {
        continue;
      }
      const candidateUrl = `https://${trimmed}`;
      const validated = validateOpenableUrl(candidateUrl);
      if (!validated.ok || !validated.normalizedUrl) {
        continue;
      }
      matches.push({ start, end, text: trimmed, url: candidateUrl });
      continue;
    }

    if (withProtocol !== undefined) {
      if (prevChar.length > 0 && /[a-z0-9_\\]/i.test(prevChar)) {
        continue;
      }
      const trimmed = trimUrlTrailingPunctuation(withProtocol);
      if (trimmed.length === 0) continue;
      const validated = validateOpenableUrl(trimmed);
      if (!validated.ok || !validated.normalizedUrl) {
        continue;
      }
      matches.push({ start, end: start + trimmed.length, text: trimmed, url: trimmed });
    }
  }
  return matches;
}

export function linkifyMarkdownInlineSpans(
  spans: readonly MarkdownInlineSpan[],
  theme: TuiThemeTokens,
): MarkdownInlineSpan[] {
  const accentRgba = RGBA.fromHex(theme.accent);
  const out: MarkdownInlineSpan[] = [];

  for (const span of spans) {
    if (span.code || span.math !== undefined) {
      out.push(span);
      continue;
    }
    const displayText = normalizeMarkdownDisplayText(span.text);
    if (span.link?.url) {
      const rawUrl = span.link.url;
      if (isMailtoUrl(rawUrl)) {
        const { link: _removedLink, fg: _removedFg, target: _removedTarget, ...rest } = span;
        out.push({
          ...rest,
          text: displayText,
          ...(span.attributes !== undefined
            ? { attributes: span.attributes & ~TextAttributes.UNDERLINE }
            : {}),
        });
        continue;
      }
      const validated = validateOpenableUrl(rawUrl);
      const mismatch = hasLinkHostMismatch(displayText, rawUrl);
      const allowNativeOscLink =
        validated.ok &&
        validated.kind === "web" &&
        !mismatch.mismatch &&
        Boolean(validated.normalizedUrl);
      const { link: _removedLink, fg: _removedFg, ...rest } = span;
      out.push({
        ...rest,
        text: displayText,
        ...(validated.ok
          ? {
              fg: accentRgba,
              attributes: (span.attributes ?? 0) | TextAttributes.UNDERLINE,
            }
          : span.attributes !== undefined
            ? { attributes: span.attributes & ~TextAttributes.UNDERLINE }
            : {}),
        ...(allowNativeOscLink && validated.normalizedUrl
          ? { link: { url: validated.normalizedUrl } }
          : {}),
        target: JSON.stringify({ text: displayText, url: rawUrl }),
      });
      continue;
    }
    const found = extractBareUrlMatches(displayText);
    if (found.length === 0) {
      out.push(displayText === span.text ? span : { ...span, text: displayText });
      continue;
    }
    let cursor = 0;
    for (const hit of found) {
      if (hit.start > cursor) {
        out.push({
          ...span,
          text: displayText.slice(cursor, hit.start),
        });
      }
      out.push({
        ...span,
        text: hit.text,
        fg: accentRgba,
        attributes: (span.attributes ?? 0) | TextAttributes.UNDERLINE,
        link: { url: hit.url },
        target: JSON.stringify({ text: hit.text, url: hit.url }),
      });
      cursor = hit.end;
    }
    if (cursor < displayText.length) {
      out.push({
        ...span,
        text: displayText.slice(cursor),
      });
    }
  }

  return out;
}

export interface TuiHoveredLink {
  readonly displayText: string;
  readonly url: string;
}

export function parseMarkdownLinkTarget(rawTarget: string): TuiHoveredLink | null {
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
      const displayText = typeof rec["text"] === "string" ? rec["text"] : url;
      return { displayText, url };
    }
  } catch {
    if (rawTarget.trim().length > 0) {
      return { displayText: rawTarget, url: rawTarget };
    }
  }
  return null;
}

export function createClickableLinkText(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly label: string;
  readonly url: string;
  readonly onCtrlClick: (displayText: string, url: string) => void;
  readonly onHoverChange?: (link: TuiHoveredLink | null, ctrlActive?: boolean) => void;
}): TextRenderable {
  return new TextRenderable(params.ctx, {
    id: params.id,
    content: styledLine([createLinkChunk(params.theme, params.label, params.url)]),
    onMouseDown(event: MouseEvent) {
      if (event.button === 0 && event.modifiers.ctrl) {
        event.preventDefault();
        event.stopPropagation();
        params.onCtrlClick(params.label, params.url);
      }
    },
    onMouseOver() {
      params.onHoverChange?.({ displayText: params.label, url: params.url });
    },
    onMouseMove(event: MouseEvent) {
      params.onHoverChange?.({ displayText: params.label, url: params.url }, event.modifiers.ctrl);
    },
    onMouseOut() {
      params.onHoverChange?.(null);
    },
  });
}

export function createStreamMarkdownNode(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly syntaxStyle: SyntaxStyle;
  readonly content: string;
  readonly streaming: boolean;
  readonly maxWidth: number;
  readonly onCtrlClickLink: (displayText: string, url: string) => void;
  readonly onHoverLinkChange?: (link: TuiHoveredLink | null, ctrlActive?: boolean) => void;
}): MarkdownRenderable {
  const md = new MarkdownRenderable(params.ctx, {
    id: params.id,
    content: params.content,
    syntaxStyle: params.syntaxStyle,
    fg: params.theme.ink,
    conceal: true,
    streaming: params.streaming,
    maxWidth: params.maxWidth,
    tableOptions: {
      style: "columns",
      borderColor: params.theme.hairlineSoft,
    },
    renderBlock: (block) => {
      if (block.kind === "html" && STANDALONE_HTML_BR_PATTERN.test(block.raw.trim())) {
        const breakCount = (block.raw.match(HTML_BR_TAG_PATTERN) ?? []).length;
        return new TextRenderable(params.ctx, {
          content: breakCount > 1 ? "\n".repeat(breakCount - 1) : "",
        });
      }
      return undefined;
    },
    inlineHook: (spans: MarkdownInlineSpan[]) => linkifyMarkdownInlineSpans(spans, params.theme),
    onMouseDown: (event: MouseEvent) => {
      if (event.button === 0 && event.modifiers.ctrl) {
        const rawTarget = md.targetAt(event.x, event.y);
        const parsed = rawTarget ? parseMarkdownLinkTarget(rawTarget) : null;
        if (parsed) {
          event.preventDefault();
          event.stopPropagation();
          params.onCtrlClickLink(parsed.displayText, parsed.url);
        }
      }
    },
    onMouseOver: (event: MouseEvent) => {
      const rawTarget = md.targetAt(event.x, event.y);
      const parsed = rawTarget ? parseMarkdownLinkTarget(rawTarget) : null;
      params.onHoverLinkChange?.(parsed);
    },
    onMouseMove: (event: MouseEvent) => {
      const rawTarget = md.targetAt(event.x, event.y);
      const parsed = rawTarget ? parseMarkdownLinkTarget(rawTarget) : null;
      params.onHoverLinkChange?.(parsed, event.modifiers.ctrl);
    },
    onMouseOut: () => {
      params.onHoverLinkChange?.(null);
    },
  });
  return md;
}

export function createHumanMessageBlock(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly text: string;
  readonly attachmentLabels: readonly string[];
  readonly maxWidth: number;
}): BoxRenderable {
  const box = new BoxRenderable(params.ctx, {
    id: params.id,
    backgroundColor: params.theme.human,
    paddingLeft: 1,
    paddingRight: 1,
    maxWidth: params.maxWidth,
    flexDirection: "column",
  });
  const chunks: TextChunk[] = [];
  if (params.text.length > 0) {
    chunks.push(bold(fg(params.theme.ink)(params.text)));
  }
  if (params.attachmentLabels.length > 0) {
    if (chunks.length > 0) {
      chunks.push(plainChunk("\n"));
    }
    for (let i = 0; i < params.attachmentLabels.length; i++) {
      if (i > 0) chunks.push(plainChunk(" "));
      chunks.push(fg(params.theme.inkSecondary)(`[${params.attachmentLabels[i]}]`));
    }
  }
  if (chunks.length === 0) {
    chunks.push(bold(fg(params.theme.ink)("")));
  }
  box.add(
    new TextRenderable(params.ctx, {
      id: `${params.id}-text`,
      content: styledLine(chunks),
      wrapMode: "word",
    }),
  );
  return box;
}

export interface ToolGroupItemView {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "success" | "error" | "unknown" | "incomplete";
  readonly isServerTool?: boolean;
  readonly serverSources?: readonly ServerToolSourceRef[];
  readonly argsSummary?: string;
  readonly resultSummary?: string;
  readonly errorLine?: string;
}

export type RenderableMessageBlock =
  | Exclude<TuiMessageItem, { readonly kind: "tool" }>
  | {
      readonly id: string;
      readonly kind: "tool_group";
      readonly items: readonly ToolGroupItemView[];
    };

export function buildRenderableMessageBlocks(
  messages: readonly TuiMessageItem[],
  includeThinking = false,
): readonly RenderableMessageBlock[] {
  const blocks: RenderableMessageBlock[] = [];
  let pendingTools: ToolGroupItemView[] = [];

  const flushTools = (): void => {
    if (pendingTools.length === 0) return;
    const first = pendingTools[0];
    if (first) {
      blocks.push({
        id: `tool-group-${first.id}`,
        kind: "tool_group",
        items: pendingTools,
      });
    }
    pendingTools = [];
  };

  for (const item of messages) {
    if (item.kind === "thinking" && !includeThinking) {
      continue;
    }
    if (item.kind === "tool") {
      pendingTools.push({
        id: item.id,
        name: item.name,
        status: item.status,
        ...(item.isServerTool ? { isServerTool: true } : {}),
        ...(item.serverSources && item.serverSources.length > 0
          ? { serverSources: item.serverSources }
          : {}),
        ...(item.argsSummary ? { argsSummary: item.argsSummary } : {}),
        ...(item.resultSummary ? { resultSummary: item.resultSummary } : {}),
        ...(item.errorLine ? { errorLine: item.errorLine } : {}),
      });
    } else {
      flushTools();
      blocks.push(item);
    }
  }
  flushTools();
  return blocks;
}

export function buildToolGroupStructureSignature(
  items: readonly ToolGroupItemView[],
  expanded: boolean,
  maxWidth: number,
): string {
  if (!expanded) {
    const summary = formatToolGroupCompactSummary(items);
    const hintFlag = maxWidth >= 56 ? "1" : "0";
    return `0|${maxWidth}|${hintFlag}|${summary.state}|${summary.headline}|${summary.errorCount}|${summary.incompleteCount}`;
  }
  const itemSig = items
    .map((item) => {
      const srcSig = item.serverSources
        ? item.serverSources.map((s) => `${s.title ?? ""}|${s.pageAge ?? ""}@${s.url}`).join(",")
        : "";
      return `${item.id}:${item.name}:${item.status}:${item.isServerTool ? "s" : "l"}:${item.argsSummary ?? ""}:${item.resultSummary ?? ""}:${item.errorLine ?? ""}:${srcSig}`;
    })
    .join("|");
  return `1|${maxWidth}|${itemSig}`;
}

export function buildToolGroupSignature(
  items: readonly ToolGroupItemView[],
  expanded: boolean,
  spinnerGlyph: string,
  maxWidth: number,
): string {
  const hasRunning = items.some((item) => item.status === "running");
  return `${buildToolGroupStructureSignature(items, expanded, maxWidth)}|${hasRunning ? spinnerGlyph : ""}`;
}

export function formatToolGroupCompactSummary(
  items: readonly ToolGroupItemView[],
): {
  readonly state: "running" | "success" | "error" | "incomplete";
  readonly headline: string;
  readonly errorCount: number;
  readonly incompleteCount: number;
} {
  const total = items.length;
  const runningItems = items.filter((item) => item.status === "running");
  const errorCount = items.filter((item) => item.status === "error").length;
  const incompleteCount = items.filter((item) => item.status === "incomplete").length;

  if (runningItems.length > 0) {
    const active = runningItems[runningItems.length - 1];
    const doneCount = total - runningItems.length;
    const currentIndex = Math.min(total, doneCount + 1);
    const activeName = active?.name ?? "tool";
    if (active?.isServerTool) {
      const argPart =
        active.argsSummary && active.argsSummary.length > 0 ? ` · ${active.argsSummary}` : "";
      const progressPart = total > 1 ? ` (${currentIndex}/${total})` : "";
      return {
        state: "running",
        headline: `${activeName}${argPart}${progressPart}`,
        errorCount,
        incompleteCount,
      };
    }
    return {
      state: "running",
      headline: `tool use · ${activeName} (${currentIndex}/${total})`,
      errorCount,
      incompleteCount,
    };
  }

  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  }
  const entries = [...counts.entries()];
  const shown = entries.slice(0, 3).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  const moreSuffix = entries.length > 3 ? " 等" : "";
  const unit = total === 1 ? "1 tool" : `${total} tools`;
  const state: "success" | "error" | "incomplete" =
    errorCount > 0 ? "error" : incompleteCount > 0 ? "incomplete" : "success";
  return {
    state,
    headline: `${unit} · ${shown.join(", ")}${moreSuffix}`,
    errorCount,
    incompleteCount,
  };
}

export function createToolGroupBlock(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly items: readonly ToolGroupItemView[];
  readonly expanded: boolean;
  readonly spinnerGlyph: string;
  readonly maxWidth: number;
  readonly onCtrlClickLink?: (displayText: string, url: string) => void;
  readonly onHoverLinkChange?: (link: TuiHoveredLink | null, ctrlActive?: boolean) => void;
}): BoxRenderable {
  const box = new BoxRenderable(params.ctx, {
    id: params.id,
    maxWidth: params.maxWidth,
    flexDirection: "column",
  });
  updateToolGroupBlock(box, params);
  return box;
}

export function updateToolGroupBlock(
  box: BoxRenderable,
  params: {
    readonly ctx: RenderContext;
    readonly id: string;
    readonly theme: TuiThemeTokens;
    readonly items: readonly ToolGroupItemView[];
    readonly expanded: boolean;
    readonly spinnerGlyph: string;
    readonly maxWidth: number;
    readonly spinnerOnly?: boolean;
    readonly onCtrlClickLink?: (displayText: string, url: string) => void;
    readonly onHoverLinkChange?: (link: TuiHoveredLink | null, ctrlActive?: boolean) => void;
  },
): void {
  if (box.maxWidth !== params.maxWidth) {
    box.maxWidth = params.maxWidth;
  }

  if (!params.expanded) {
    const summary = formatToolGroupCompactSummary(params.items);
    const glyph =
      summary.state === "running"
        ? params.spinnerGlyph
        : summary.state === "success"
          ? TUI_GLYPHS.success
          : summary.state === "incomplete"
            ? TUI_GLYPHS.incomplete
            : TUI_GLYPHS.failure;
    const glyphColor =
      summary.state === "running"
        ? params.theme.accent
        : summary.state === "success"
          ? params.theme.success
          : summary.state === "incomplete"
            ? params.theme.inkMuted
            : params.theme.danger;
    const errorSuffix = summary.errorCount > 0 ? ` · ${summary.errorCount} 失败` : "";
    const incompleteSuffix =
      summary.incompleteCount > 0 ? ` · ${summary.incompleteCount} 未完成` : "";
    const hintSuffix = params.maxWidth >= 56 ? "  Ctrl+O 展开" : "";
    const reservedCols =
      2 +
      estimateDisplayWidth(errorSuffix) +
      estimateDisplayWidth(incompleteSuffix) +
      estimateDisplayWidth(hintSuffix);
    const headlineBudget = Math.max(8, params.maxWidth - reservedCols);
    const clippedHeadline = truncateToDisplayColumns(summary.headline, headlineBudget);

    const chunks: TextChunk[] = [
      fg(glyphColor)(glyph),
      plainChunk(" "),
      fg(params.theme.inkSecondary)(clippedHeadline),
    ];
    if (summary.errorCount > 0) {
      chunks.push(
        plainChunk(" · "),
        fg(params.theme.danger)(`${summary.errorCount} 失败`),
      );
    }
    if (summary.incompleteCount > 0) {
      chunks.push(
        plainChunk(" · "),
        fg(params.theme.inkMuted)(`${summary.incompleteCount} 未完成`),
      );
    }
    if (hintSuffix.length > 0) {
      chunks.push(plainChunk("  "), fg(params.theme.inkMuted)("Ctrl+O 展开"));
    }

    const summaryId = `${params.id}-summary`;
    const children = [...box.getChildren()];
    if (children.length === 1 && children[0]?.id === summaryId && children[0] instanceof TextRenderable) {
      updateTextNodeChunksIfChanged(children[0], chunks);
      return;
    }
    for (const child of children) {
      box.remove(child);
      child.destroy();
    }
    box.add(
      new TextRenderable(params.ctx, {
        id: summaryId,
        content: styledLine(chunks),
        wrapMode: "none",
      }),
    );
    return;
  }

  const buildItemLineChunks = (item: ToolGroupItemView): readonly TextChunk[] => {
    const glyph =
      item.status === "running"
        ? params.spinnerGlyph
        : item.status === "success"
          ? TUI_GLYPHS.success
          : item.status === "incomplete"
            ? TUI_GLYPHS.incomplete
            : item.status === "unknown"
              ? "·"
              : TUI_GLYPHS.failure;
    const glyphColor =
      item.status === "running"
        ? params.theme.accent
        : item.status === "success"
          ? params.theme.success
          : item.status === "incomplete" || item.status === "unknown"
            ? params.theme.inkMuted
            : params.theme.danger;
    const lineChunks: TextChunk[] = [
      fg(glyphColor)(glyph),
      plainChunk(" "),
      fg(params.theme.inkSecondary)(item.name),
    ];
    if (item.argsSummary && item.argsSummary.length > 0) {
      lineChunks.push(plainChunk("  "), fg(params.theme.inkMuted)(item.argsSummary));
    }
    return lineChunks;
  };

  if (params.spinnerOnly) {
    const children = box.getChildren();
    const runningIndices: number[] = [];
    for (let i = 0; i < params.items.length; i++) {
      if (params.items[i]?.status === "running") {
        runningIndices.push(i);
      }
    }
    if (runningIndices.length === 0) return;
    let allMatched = true;
    for (const idx of runningIndices) {
      const item = params.items[idx];
      if (!item) continue;
      const target = children.find((child) => child.id === `${params.id}-item-${idx}`);
      if (target instanceof TextRenderable) {
        updateTextNodeChunksIfChanged(target, buildItemLineChunks(item));
      } else {
        allMatched = false;
      }
    }
    if (allMatched) return;
  }

  type ExpandedLineSpec =
    | {
        readonly kind: "plain";
        readonly id: string;
        readonly chunks: readonly TextChunk[];
      }
    | {
        readonly kind: "link";
        readonly id: string;
        readonly chunks: readonly TextChunk[];
        readonly cleanUrl: string;
        readonly clickUrl: string;
        readonly urlStartCol: number;
      };

  const specs: ExpandedLineSpec[] = [];
  for (let i = 0; i < params.items.length; i++) {
    const item = params.items[i];
    if (!item) continue;
    specs.push({
      kind: "plain",
      id: `${params.id}-item-${i}`,
      chunks: buildItemLineChunks(item),
    });
    if (item.status === "error" && item.errorLine) {
      specs.push({
        kind: "plain",
        id: `${params.id}-err-${i}`,
        chunks: [plainChunk("  "), fg(params.theme.danger)(item.errorLine)],
      });
    } else if (item.status === "incomplete") {
      specs.push({
        kind: "plain",
        id: `${params.id}-inc-${i}`,
        chunks: [plainChunk("  "), fg(params.theme.inkMuted)("未完成")],
      });
    } else if (item.status === "success" && item.resultSummary) {
      specs.push({
        kind: "plain",
        id: `${params.id}-res-${i}`,
        chunks: [plainChunk("  "), fg(params.theme.inkMuted)(item.resultSummary)],
      });
    }
    if (item.serverSources && item.serverSources.length > 0) {
      for (let s = 0; s < item.serverSources.length; s++) {
        const src = item.serverSources[s];
        if (!src) continue;
        const cleanTitle = src.title ? sanitizeSingleLine(src.title, 100) : "";
        const cleanAge = src.pageAge ? sanitizeSingleLine(src.pageAge, 32) : "";
        const cleanUrl = sanitizeSingleLine(src.url, 240);
        const validated = validateOpenableUrl(src.url);
        const sourceChunks: TextChunk[] = [plainChunk("  · ")];
        let prefixCols = estimateDisplayWidth("  · ");
        if (cleanTitle.length > 0) {
          sourceChunks.push(fg(params.theme.inkSecondary)(cleanTitle));
          prefixCols += estimateDisplayWidth(cleanTitle);
          if (cleanAge.length > 0) {
            const ageText = ` (${cleanAge})`;
            sourceChunks.push(fg(params.theme.inkMuted)(ageText));
            prefixCols += estimateDisplayWidth(ageText);
          }
          sourceChunks.push(plainChunk("  "));
          prefixCols += 2;
        }
        if (validated.ok && validated.kind === "web" && validated.normalizedUrl) {
          sourceChunks.push(createLinkChunk(params.theme, cleanUrl, validated.normalizedUrl));
          specs.push({
            kind: "link",
            id: `${params.id}-src-link-${i}-${s}`,
            chunks: sourceChunks,
            cleanUrl,
            clickUrl: validated.normalizedUrl,
            urlStartCol: prefixCols,
          });
        } else {
          sourceChunks.push(fg(params.theme.inkMuted)(cleanUrl));
          specs.push({
            kind: "plain",
            id: `${params.id}-src-plain-${i}-${s}`,
            chunks: sourceChunks,
          });
        }
      }
    }
  }

  const targetIds = new Set(specs.map((spec) => spec.id));
  for (const child of [...box.getChildren()]) {
    if (!targetIds.has(child.id)) {
      box.remove(child);
      child.destroy();
    }
  }

  const createSpecNode = (spec: ExpandedLineSpec): TextRenderable => {
    if (spec.kind === "plain") {
      return new TextRenderable(params.ctx, {
        id: spec.id,
        content: styledLine(spec.chunks),
        wrapMode: "word",
      });
    }
    const { cleanUrl, clickUrl, urlStartCol } = spec;
    const reportSourceHover = (event: MouseEvent, includeCtrlModifier: boolean): void => {
      if (!params.onHoverLinkChange) return;
      const relY = event.y - srcNode.y;
      const relX = event.x - srcNode.x;
      const hitLink =
        relY > 0 || relX >= urlStartCol ? { displayText: cleanUrl, url: clickUrl } : null;
      if (includeCtrlModifier) {
        params.onHoverLinkChange(hitLink, event.modifiers.ctrl);
      } else {
        params.onHoverLinkChange(hitLink);
      }
    };
    const srcNode = new TextRenderable(params.ctx, {
      id: spec.id,
      content: styledLine(spec.chunks),
      wrapMode: "word",
      onMouseDown(event: MouseEvent) {
        if (event.button === 0 && event.modifiers.ctrl && params.onCtrlClickLink) {
          const relY = event.y - srcNode.y;
          const relX = event.x - srcNode.x;
          if (relY === 0 && relX < urlStartCol) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          params.onCtrlClickLink(cleanUrl, clickUrl);
        }
      },
      onMouseOver(event: MouseEvent) {
        reportSourceHover(event, false);
      },
      onMouseMove(event: MouseEvent) {
        reportSourceHover(event, true);
      },
      onMouseOut() {
        params.onHoverLinkChange?.(null);
      },
    });
    return srcNode;
  };

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    if (!spec) continue;
    const currentChildren = box.getChildren();
    const existing = currentChildren.find((child) => child.id === spec.id);
    if (existing instanceof TextRenderable) {
      if (spec.kind === "plain") {
        updateTextNodeChunksIfChanged(existing, spec.chunks);
        const anchor = box.getChildren()[i];
        if (anchor && anchor !== existing) {
          box.insertBefore(existing, anchor);
        }
        continue;
      }
      if (isSameStyledChunks(existing.content, spec.chunks)) {
        const anchor = box.getChildren()[i];
        if (anchor && anchor !== existing) {
          box.insertBefore(existing, anchor);
        }
        continue;
      }
      box.remove(existing);
      existing.destroy();
    } else if (existing) {
      box.remove(existing);
      existing.destroy();
    }

    const nextNode = createSpecNode(spec);
    const anchor = box.getChildren()[i];
    if (anchor) {
      box.insertBefore(nextNode, anchor);
    } else {
      box.add(nextNode);
    }
  }
}

export function createThinkingLineNode(
  ctx: RenderContext,
  id: string,
  theme: TuiThemeTokens,
  content: string | StyledText,
  wrapMode: "none" | "word" = "word",
): TextRenderable {
  return new TextRenderable(ctx, {
    id,
    content: typeof content === "string" ? styledLine([fg(theme.inkMuted)(content)]) : content,
    wrapMode,
  });
}

export function updateThinkingDetailBlock(
  box: BoxRenderable,
  params: {
    readonly ctx: RenderContext;
    readonly id: string;
    readonly theme: TuiThemeTokens;
    readonly content: string;
    readonly maxWidth: number;
  },
): void {
  if (box.maxWidth !== params.maxWidth) {
    box.maxWidth = params.maxWidth;
  }
  const bar = fg(params.theme.hairline)("│");
  const lines = params.content.split("\n");
  const specs: Array<{
    readonly id: string;
    readonly chunks: readonly TextChunk[];
    readonly wrapMode: "none" | "word";
  }> = [
    {
      id: `${params.id}-head`,
      chunks: [bar, plainChunk(" "), fg(params.theme.inkMuted)("思考过程")],
      wrapMode: "none",
    },
  ];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    specs.push({
      id: `${params.id}-line-${i}`,
      chunks: [bar, plainChunk(" "), fg(params.theme.inkSecondary)(line)],
      wrapMode: "word",
    });
  }
  const targetIds = new Set(specs.map((s) => s.id));
  for (const child of [...box.getChildren()]) {
    if (!targetIds.has(child.id)) {
      box.remove(child);
      child.destroy();
    }
  }
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    if (!spec) continue;
    const existing = box.getChildren().find((child) => child.id === spec.id);
    if (existing instanceof TextRenderable) {
      updateTextNodeChunksIfChanged(existing, spec.chunks);
      const anchor = box.getChildren()[i];
      if (anchor && anchor !== existing) {
        box.insertBefore(existing, anchor);
      }
      continue;
    }
    if (existing) {
      box.remove(existing);
      existing.destroy();
    }
    const nextNode = new TextRenderable(params.ctx, {
      id: spec.id,
      content: styledLine(spec.chunks),
      wrapMode: spec.wrapMode,
    });
    const anchor = box.getChildren()[i];
    if (anchor) {
      box.insertBefore(nextNode, anchor);
    } else {
      box.add(nextNode);
    }
  }
}

export function createThinkingDetailBlock(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly content: string;
  readonly maxWidth: number;
}): BoxRenderable {
  const box = new BoxRenderable(params.ctx, {
    id: params.id,
    maxWidth: params.maxWidth,
    flexDirection: "column",
  });
  updateThinkingDetailBlock(box, params);
  return box;
}

export function paintEditorImeForeground(
  editor: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  buffer: OptimizedBuffer,
  fgColor: RGBA,
  bgColor: RGBA,
): void {
  const width = Math.floor(editor.width);
  const height = Math.floor(editor.height);
  if (width <= 0 || height <= 0) return;
  const startX = Math.trunc(editor.x);
  const startY = Math.trunc(editor.y);
  const charBuf = buffer.buffers.char;
  const bgBuf = buffer.buffers.bg;
  const stride = buffer.width;
  const maxY = buffer.height;
  const bgIsByteScale = !(bgBuf instanceof Float32Array || bgBuf instanceof Float64Array);
  const targetR = bgIsByteScale ? Math.round(bgColor.r * 255) : bgColor.r;
  const targetG = bgIsByteScale ? Math.round(bgColor.g * 255) : bgColor.g;
  const targetB = bgIsByteScale ? Math.round(bgColor.b * 255) : bgColor.b;
  const tolerance = bgIsByteScale ? 2 : 0.02;
  for (let row = 0; row < height; row++) {
    const cy = startY + row;
    if (cy < 0 || cy >= maxY) continue;
    for (let col = 0; col < width; col++) {
      const cx = startX + col;
      if (cx < 0 || cx >= stride) continue;
      const idx = cy * stride + cx;
      const code = charBuf[idx];
      if (code !== 32 && code !== 0) continue;
      const bgOff = idx * 4;
      const br = bgBuf[bgOff] ?? 0;
      const bg = bgBuf[bgOff + 1] ?? 0;
      const bb = bgBuf[bgOff + 2] ?? 0;
      if (
        Math.abs(br - targetR) <= tolerance &&
        Math.abs(bg - targetG) <= tolerance &&
        Math.abs(bb - targetB) <= tolerance
      ) {
        buffer.setCell(cx, cy, " ", fgColor, bgColor);
      }
    }
  }
}

export function formatRiskLabel(riskLevel: string): string {
  switch (riskLevel) {
    case "read_only":
      return "只读";
    case "local_write":
      return "中风险";
    case "external_effect":
      return "高风险";
    default:
      return riskLevel;
  }
}

export function createApprovalCardBlock(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly toolLabel: string;
  readonly riskLevel: string;
  readonly queueIndex: number;
  readonly queueTotal: number;
  readonly reasons: readonly string[];
  readonly argumentsJson: string;
  readonly allowSessionMemory: boolean;
  readonly expanded: boolean;
  readonly enteringReason: boolean;
  readonly reasonDraft: string;
  readonly maxWidth: number;
}): BoxRenderable {
  const card = new BoxRenderable(params.ctx, {
    id: params.id,
    backgroundColor: params.theme.warningSoft,
    paddingLeft: 1,
    paddingRight: 1,
    maxWidth: params.maxWidth,
    flexDirection: "column",
  });

  const bar = fg(params.theme.warning)(TUI_GLYPHS.approvalBar);
  const headerChunks: TextChunk[] = [
    bar,
    plainChunk(" "),
    bold(
      fg(params.theme.warning)(
        `需要确认 · ${params.toolLabel} · ${formatRiskLabel(params.riskLevel)}  ${params.queueIndex}/${params.queueTotal}`,
      ),
    ),
  ];
  card.add(
    new TextRenderable(params.ctx, {
      id: `${params.id}-head`,
      content: styledLine(headerChunks),
    }),
  );

  for (let i = 0; i < Math.min(params.reasons.length, 2); i++) {
    const reason = params.reasons[i];
    if (!reason) continue;
    card.add(
      new TextRenderable(params.ctx, {
        id: `${params.id}-reason-${i}`,
        content: styledLine([bar, plainChunk(" "), fg(params.theme.inkSecondary)(reason)]),
        wrapMode: "word",
      }),
    );
  }

  let prettyArgs = params.argumentsJson;
  try {
    prettyArgs = JSON.stringify(JSON.parse(params.argumentsJson), null, params.expanded ? 2 : 0);
  } catch {
    void 0;
  }
  const argLines = prettyArgs.split("\n");
  const visibleArgLines = params.expanded
    ? argLines.slice(0, 24)
    : argLines.slice(0, TUI_LAYOUT.approvalPreviewLines);
  for (let i = 0; i < visibleArgLines.length; i++) {
    const rawLine = visibleArgLines[i] ?? "";
    const line = !params.expanded && rawLine.length > 88 ? `${rawLine.slice(0, 87)}…` : rawLine;
    card.add(
      new TextRenderable(params.ctx, {
        id: `${params.id}-arg-${i}`,
        content: styledLine([bar, plainChunk(" "), fg(params.theme.inkMuted)(line)]),
        wrapMode: "word",
      }),
    );
  }

  if (params.enteringReason) {
    card.add(
      new TextRenderable(params.ctx, {
        id: `${params.id}-reason-input`,
        content: styledLine([
          bar,
          plainChunk(" "),
          fg(params.theme.warning)("拒绝原因: "),
          fg(params.theme.ink)(`${params.reasonDraft}█`),
          plainChunk("  "),
          fg(params.theme.inkMuted)("Enter 提交  Esc 返回"),
        ]),
        wrapMode: "word",
      }),
    );
  } else {
    const hintParts = ["Enter 允许本次"];
    if (params.allowSessionMemory) hintParts.push("S 本会话放行");
    hintParts.push("N 拒绝", "D 拒绝并说明", params.expanded ? "E 收起" : "E 展开");
    card.add(
      new TextRenderable(params.ctx, {
        id: `${params.id}-hints`,
        content: styledLine([bar, plainChunk(" "), fg(params.theme.inkSecondary)(hintParts.join("  "))]),
        wrapMode: "word",
      }),
    );
  }

  return card;
}

export function createCenteredOverlayShell(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly title: string;
  readonly terminalWidth: number;
  readonly terminalHeight: number;
  readonly hintLine: string;
}): {
  readonly backdrop: BoxRenderable;
  readonly modal: BoxRenderable;
  readonly body: BoxRenderable;
} {
  const width = Math.min(
    Math.max(TUI_LAYOUT.minOverlayColumns, Math.floor((params.terminalWidth * TUI_LAYOUT.overlayWidthPercent) / 100)),
    Math.max(20, params.terminalWidth - 4),
  );
  const maxHeight = Math.max(10, Math.floor((params.terminalHeight * TUI_LAYOUT.overlayMaxHeightPercent) / 100));

  const backdrop = new BoxRenderable(params.ctx, {
    id: `${params.id}-backdrop`,
    position: "absolute",
    top: 0,
    left: 0,
    width: "100%",
    height: "100%",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 50,
  });

  const modal = new BoxRenderable(params.ctx, {
    id: params.id,
    width,
    maxHeight,
    backgroundColor: params.theme.surface,
    border: true,
    borderStyle: "single",
    borderColor: params.theme.hairline,
    paddingLeft: 1,
    paddingRight: 1,
    flexDirection: "column",
    gap: 1,
  });

  modal.add(
    new TextRenderable(params.ctx, {
      id: `${params.id}-title`,
      content: styledLine([bold(fg(params.theme.ink)(params.title))]),
    }),
  );

  const body = new BoxRenderable(params.ctx, {
    id: `${params.id}-body`,
    flexDirection: "column",
    flexGrow: 1,
    gap: 0,
  });
  modal.add(body);

  modal.add(
    new TextRenderable(params.ctx, {
      id: `${params.id}-hints`,
      content: styledLine([fg(params.theme.inkMuted)(params.hintLine)]),
      wrapMode: "word",
    }),
  );

  backdrop.add(modal);
  return { backdrop, modal, body };
}
