import type { Disposer } from "../runtime/types.ts";
import type {
  CommandMeta,
  ExpandCommandContext,
  SlashCommandDefinition,
  UserAttachment,
} from "./types.ts";

const COMMAND_NAME_RE = /^[a-z][a-z0-9_:-]{0,63}$/;
const LEADING_COMMAND_RE = /^\/([a-z][a-z0-9_:-]{0,63})(?:\s+([\s\S]*))?$/;
const COMMAND_CHAR_RE = /[a-z0-9_:-]/;
const INLINE_BOUNDARY_AFTER_RE = /^$|[\s,.;:!?)}\]>，。；：！？）】》]/;

interface RegisteredCommand {
  readonly definition: SlashCommandDefinition;
  readonly source: string;
}

export class CommandRegistry {
  private readonly commands = new Map<string, RegisteredCommand>();

  register(definition: SlashCommandDefinition, source: string): Disposer {
    if (!COMMAND_NAME_RE.test(definition.name)) {
      throw new Error(`Invalid slash command name "${definition.name}".`);
    }
    if (this.commands.has(definition.name)) {
      throw new Error(`Slash command "/${definition.name}" is already registered.`);
    }
    this.commands.set(definition.name, { definition, source });
    return () => {
      const current = this.commands.get(definition.name);
      if (current && current.definition === definition) {
        this.commands.delete(definition.name);
      }
    };
  }

  get(name: string): SlashCommandDefinition | undefined {
    return this.commands.get(name)?.definition;
  }

  has(name: string): boolean {
    return this.commands.has(name);
  }

  list(): readonly CommandMeta[] {
    return [...this.commands.values()]
      .sort((a, b) =>
        a.definition.name < b.definition.name ? -1 : a.definition.name > b.definition.name ? 1 : 0,
      )
      .map(({ definition, source }) => ({
        name: definition.name,
        description: definition.description,
        ...(definition.usage !== undefined ? { usage: definition.usage } : {}),
        mode: definition.mode,
        source,
        ...(definition.requiresTrustedChannel ? { requiresTrustedChannel: true } : {}),
      }));
  }
}

export interface ParsedLeadingCommand {
  readonly name: string;
  readonly args: string;
}

export function parseLeadingCommand(rawText: string): ParsedLeadingCommand | null {
  const trimmed = rawText.trim();
  const match = LEADING_COMMAND_RE.exec(trimmed);
  if (!match) return null;
  const name = match[1];
  if (!name) return null;
  return {
    name,
    args: (match[2] ?? "").trim(),
  };
}

export interface InlineExpansionResult {
  readonly text: string;
  readonly attachments: readonly UserAttachment[];
}

function isLineStartOrWhitespace(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1] ?? "";
  return /\s/.test(prev);
}

function readCommandToken(text: string, slashIndex: number): { readonly name: string; readonly end: number } | null {
  let cursor = slashIndex + 1;
  const first = text[cursor] ?? "";
  if (!/^[a-z]$/.test(first)) return null;
  cursor++;
  while (cursor < text.length && COMMAND_CHAR_RE.test(text[cursor] ?? "")) {
    cursor++;
  }
  const name = text.slice(slashIndex + 1, cursor);
  if (!COMMAND_NAME_RE.test(name)) return null;
  const nextChar = text[cursor] ?? "";
  if (!INLINE_BOUNDARY_AFTER_RE.test(nextChar)) return null;
  return { name, end: cursor };
}

function countFenceRun(line: string, ch: "`" | "~"): number {
  let count = 0;
  while (count < line.length && line[count] === ch) {
    count++;
  }
  return count;
}

function splitMarkdownCodeSegments(text: string): ReadonlyArray<{ readonly code: boolean; readonly text: string }> {
  const segments: Array<{ readonly code: boolean; readonly text: string }> = [];
  const lines = text.split(/(\r?\n)/);
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let plainBuf = "";
  let codeBuf = "";

  const flushPlain = (): void => {
    if (plainBuf.length === 0) return;
    let i = 0;
    let normalStart = 0;
    while (i < plainBuf.length) {
      if (plainBuf[i] === "`") {
        let ticks = 1;
        while (i + ticks < plainBuf.length && plainBuf[i + ticks] === "`") ticks++;
        const closer = plainBuf.indexOf("`".repeat(ticks), i + ticks);
        if (closer !== -1) {
          if (i > normalStart) {
            segments.push({ code: false, text: plainBuf.slice(normalStart, i) });
          }
          const end = closer + ticks;
          segments.push({ code: true, text: plainBuf.slice(i, end) });
          i = end;
          normalStart = end;
          continue;
        }
        i += ticks;
        continue;
      }
      i++;
    }
    if (normalStart < plainBuf.length) {
      segments.push({ code: false, text: plainBuf.slice(normalStart) });
    }
    plainBuf = "";
  };

  const flushCode = (): void => {
    if (codeBuf.length === 0) return;
    segments.push({ code: true, text: codeBuf });
    codeBuf = "";
  };

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? "";
    const newline = lines[i + 1] ?? "";
    const trimmed = line.trimStart();

    if (fenceChar === null) {
      const backticks = countFenceRun(trimmed, "`");
      const tildes = countFenceRun(trimmed, "~");
      if (backticks >= 3 || tildes >= 3) {
        flushPlain();
        fenceChar = backticks >= 3 ? "`" : "~";
        fenceLen = backticks >= 3 ? backticks : tildes;
        codeBuf += line + newline;
      } else {
        plainBuf += line + newline;
      }
    } else {
      codeBuf += line + newline;
      const run = countFenceRun(trimmed, fenceChar);
      if (run >= fenceLen && trimmed.slice(run).trim().length === 0) {
        flushCode();
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  flushPlain();
  flushCode();
  return segments;
}

export async function expandInlineCommands(
  text: string,
  registry: CommandRegistry,
  ctx: ExpandCommandContext,
): Promise<InlineExpansionResult> {
  const segments = splitMarkdownCodeSegments(text);
  const outParts: string[] = [];
  const attachments: UserAttachment[] = [];

  for (const segment of segments) {
    if (segment.code) {
      outParts.push(segment.text);
      continue;
    }

    const src = segment.text;
    let cursor = 0;
    let lastEmit = 0;

    while (cursor < src.length) {
      if (ctx.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      if (src[cursor] === "\\" && src[cursor + 1] === "/" && isLineStartOrWhitespace(src, cursor)) {
        const escaped = readCommandToken(src, cursor + 1);
        if (escaped) {
          outParts.push(src.slice(lastEmit, cursor));
          outParts.push(`/${escaped.name}`);
          cursor = escaped.end;
          lastEmit = cursor;
          continue;
        }
      }

      if (src[cursor] === "/" && isLineStartOrWhitespace(src, cursor)) {
        const token = readCommandToken(src, cursor);
        if (token) {
          const def = registry.get(token.name);
          if (def && def.mode === "inline_expand") {
            if (def.requiresTrustedChannel && !ctx.trustedChannel) {
              throw new Error(`Slash command "/${def.name}" requires a trusted channel.`);
            }
            const outcome = await def.execute("", ctx);
            outParts.push(src.slice(lastEmit, cursor));
            outParts.push(outcome.expandedText);
            if (outcome.attachments) {
              attachments.push(...outcome.attachments);
            }
            cursor = token.end;
            lastEmit = cursor;
            continue;
          }
        }
      }

      cursor++;
    }

    if (lastEmit < src.length) {
      outParts.push(src.slice(lastEmit));
    }
  }

  return {
    text: outParts.join(""),
    attachments,
  };
}

export function createBuiltinHostCommands(): readonly SlashCommandDefinition[] {
  return [
    {
      name: "help",
      description: "List available slash commands.",
      mode: "control",
      execute: (_args, ctx) => {
        const lines = ctx.listCommands().map((cmd) => {
          const usage = cmd.usage ? ` ${cmd.usage}` : "";
          return `/${cmd.name}${usage} - ${cmd.description}`;
        });
        return {
          kind: "reply",
          ok: true,
          output: lines.length > 0 ? lines.join("\n") : "No commands registered.",
        };
      },
    },
    {
      name: "stats",
      description: "Show session metrics, cache hit ratio, and host status.",
      mode: "control",
      execute: async (_args, ctx) => {
        const state = ctx.getState();
        const metrics = await ctx.getMetrics();
        const hitPct = (metrics.cacheHitRatio * 100).toFixed(1);
        return {
          kind: "reply",
          ok: true,
          output: [
            `session=${state.sessionId} segment=#${state.activeSegment} (${state.activeSegmentFile}) status=${state.status} mode=${state.permissionMode}`,
            `prefixHash=${state.prefixHash ?? "none"} queued=${state.queuedTurns} tools=${state.tools.length}`,
            `turns=${metrics.turnCount} toolCalls=${metrics.toolCallCount} toolErrors=${metrics.toolErrorCount} blocked=${metrics.hookBlockedCount}`,
            `usage: in=${metrics.totalUsage.uncachedInputTokens} cacheRead=${metrics.totalUsage.cacheReadTokens} cacheWrite=${metrics.totalUsage.cacheWriteTokens} out=${metrics.totalUsage.outputTokens} (cache=${hitPct}%)`,
          ].join("\n"),
        };
      },
    },
    {
      name: "mode",
      description: "Switch permission mode (default | full_access).",
      usage: "[default|full_access]",
      mode: "control",
      requiresTrustedChannel: true,
      execute: (args, ctx) => {
        const trimmed = args.trim();
        const current = ctx.getState().permissionMode;
        const next =
          trimmed.length === 0
            ? current === "default"
              ? "full_access"
              : "default"
            : trimmed === "default" || trimmed === "full_access"
              ? trimmed
              : null;
        if (!next) {
          return {
            kind: "reply",
            ok: false,
            output: `Invalid permission mode "${trimmed}": expected "default" or "full_access".`,
          };
        }
        ctx.setPermissionMode(next);
        return {
          kind: "reply",
          ok: true,
          output: `Permission mode switched to ${next}.`,
        };
      },
    },
    {
      name: "compact",
      description: "Force context compaction to shrink active conversation history.",
      mode: "control",
      execute: async (_args, ctx) => {
        const result = await ctx.compact();
        switch (result.action) {
          case "compacted":
            return {
              kind: "reply",
              ok: true,
              output: `Compacted up to seq ${result.coveredUpToSeq} (summary ~${result.summaryTokens} tokens) -> segment #${result.nextSegment} (${result.nextFile}).`,
            };
          case "tool_cleared":
            return {
              kind: "reply",
              ok: true,
              output: `Cleared tool outputs up to seq ${result.clearedUpToSeq} (~${result.savedTokens} tokens saved).`,
            };
          case "skipped":
            return {
              kind: "reply",
              ok: true,
              output: `Compaction skipped: ${result.reason}`,
            };
          case "none":
            return {
              kind: "reply",
              ok: true,
              output: "No compaction needed.",
            };
        }
      },
    },
  ];
}
