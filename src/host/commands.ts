import type { Disposer } from "../runtime/types.ts";
import type {
  CommandMeta,
  ControlCommandContext,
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
  readonly isHost: boolean;
}

export class CommandRegistry {
  private readonly commands = new Map<string, RegisteredCommand>();

  register(definition: SlashCommandDefinition, source: string, isHost = false): Disposer {
    const cmdName = definition.name;
    if (!COMMAND_NAME_RE.test(cmdName)) {
      throw new Error(`Invalid slash command name "${cmdName}".`);
    }
    if (this.commands.has(cmdName)) {
      throw new Error(`Slash command "/${cmdName}" is already registered.`);
    }
    const frozenDef: SlashCommandDefinition =
      definition.mode === "control"
        ? Object.freeze({
            name: cmdName,
            description: definition.description,
            ...(definition.usage !== undefined ? { usage: definition.usage } : {}),
            mode: "control" as const,
            ...(definition.requiresTrustedChannel !== undefined
              ? { requiresTrustedChannel: definition.requiresTrustedChannel }
              : {}),
            execute: (args: string, ctx: ControlCommandContext) => definition.execute(args, ctx),
          })
        : Object.freeze({
            name: cmdName,
            description: definition.description,
            ...(definition.usage !== undefined ? { usage: definition.usage } : {}),
            mode: "inline_expand" as const,
            ...(definition.requiresTrustedChannel !== undefined
              ? { requiresTrustedChannel: definition.requiresTrustedChannel }
              : {}),
            execute: (args: string, ctx: ExpandCommandContext) => definition.execute(args, ctx),
          });
    this.commands.set(cmdName, { definition: frozenDef, source, isHost });
    return () => {
      const current = this.commands.get(cmdName);
      if (current && current.definition === frozenDef) {
        this.commands.delete(cmdName);
      }
    };
  }

  get(name: string): SlashCommandDefinition | undefined {
    return this.commands.get(name)?.definition;
  }

  getEntry(
    name: string,
  ):
    | {
        readonly definition: SlashCommandDefinition;
        readonly source: string;
        readonly isHost: boolean;
      }
    | undefined {
    const entry = this.commands.get(name);
    if (!entry) return undefined;
    return { definition: entry.definition, source: entry.source, isHost: entry.isHost };
  }

  validateName(name: string): void {
    if (!COMMAND_NAME_RE.test(name)) {
      throw new Error(`Invalid slash command name "${name}".`);
    }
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

  const isEscapedAt = (text: string, index: number): boolean => {
    let slashes = 0;
    for (let k = index - 1; k >= 0 && text[k] === "\\"; k--) {
      slashes++;
    }
    return slashes % 2 === 1;
  };

  const flushPlain = (): void => {
    if (plainBuf.length === 0) return;
    let i = 0;
    let normalStart = 0;
    while (i < plainBuf.length) {
      if (plainBuf[i] === "`" && !isEscapedAt(plainBuf, i)) {
        let ticks = 1;
        while (i + ticks < plainBuf.length && plainBuf[i + ticks] === "`") ticks++;
        let search = i + ticks;
        let closer = -1;
        while (search < plainBuf.length) {
          if (plainBuf[search] === "`") {
            let run = 1;
            while (search + run < plainBuf.length && plainBuf[search + run] === "`") run++;
            if (run === ticks) {
              closer = search;
              break;
            }
            search += run;
            continue;
          }
          search++;
        }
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
      description: "查看全部可用斜杠指令",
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
      description: "查看当前会话统计、缓存命中率与宿主状态",
      mode: "control",
      execute: async (_args, ctx) => {
        const state = ctx.getState();
        const metrics = await ctx.getMetrics();
        const hitPct = (metrics.cacheHitRatio * 100).toFixed(1);
          const activePlugins = state.plugins.filter((p) => p.active).length;
          return {
          kind: "reply",
          ok: true,
          output: [
            `session=${state.sessionId} segment=#${state.activeSegment} (${state.activeSegmentFile}) status=${state.status} mode=${state.permissionMode}`,
            `prefixHash=${state.prefixHash ?? "none"} queued=${state.queuedTurns} tools=${state.tools.length} plugins=${activePlugins}/${state.plugins.length}`,
            `turns=${metrics.turnCount} toolCalls=${metrics.toolCallCount} toolErrors=${metrics.toolErrorCount} blocked=${metrics.hookBlockedCount}`,
            `usage: in=${metrics.totalUsage.uncachedInputTokens} cacheRead=${metrics.totalUsage.cacheReadTokens} cacheWrite=${metrics.totalUsage.cacheWriteTokens} out=${metrics.totalUsage.outputTokens} (cache=${hitPct}%)`,
          ].join("\n"),
        };
      },
    },
    {
      name: "mode",
      description: "切换权限模式（default | full_access）",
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
      description: "手动压缩历史上下文以释放对话窗口",
      mode: "control",
      requiresTrustedChannel: true,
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
    {
      name: "plugins",
      description: "查看或热启停宿主插件（list | enable | disable）",
      usage: "[list | enable <name> | disable <name>]",
      mode: "control",
      execute: async (args, ctx) => {
        const trimmed = args.trim();
        if (trimmed.length === 0 || trimmed === "list") {
          const plugins = ctx.listPlugins();
          if (plugins.length === 0) {
            return { kind: "reply", ok: true, output: "No plugins registered." };
          }
          const lines = plugins.map((p) => {
            const stateTag = p.active ? "on" : "off";
            return `${p.name} [${stateTag}] tools=${p.toolNames.length} cmds=${p.commandNames.length} prefix=${p.prefixProviderCount} meta=${p.turnMetaProviderCount}`;
          });
          return { kind: "reply", ok: true, output: lines.join("\n") };
        }

        const spaceIdx = trimmed.search(/\s/);
        const action = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
        const targetName = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

        if ((action !== "enable" && action !== "disable") || targetName.length === 0) {
          return {
            kind: "reply",
            ok: false,
            output: "Usage: /plugins [list | enable <name> | disable <name>]",
          };
        }
        if (!ctx.trustedChannel) {
          return {
            kind: "reply",
            ok: false,
            output: `Command "/plugins ${action}" requires a trusted channel.`,
          };
        }

        const enabled = action === "enable";
        const changed = await ctx.setPluginEnabled(targetName, enabled);
        return {
          kind: "reply",
          ok: true,
          output: changed
            ? `Plugin "${targetName}" ${enabled ? "enabled" : "disabled"}.`
            : `Plugin "${targetName}" is already ${enabled ? "enabled" : "disabled"}.`,
        };
      },
    },
    {
      name: "model",
      description: "查看已配置模型档案，或热切换当前模型与思考档位。",
      usage: "[list | reload | <profile> [effort]]",
      mode: "control",
      execute: async (args, ctx) => {
        const trimmed = args.trim();
        const active = ctx.getState().activeModel;
        if (trimmed.length === 0 || trimmed === "list") {
          const profiles = ctx.listModels();
          const activeEffort = active.reasoningEffort ? ` · ${active.reasoningEffort}` : "";
          const header = `Active model: ${active.label} (${active.profileId} / ${active.modelId}${activeEffort})`;
          if (profiles.length === 0) {
            return { kind: "reply", ok: true, output: header };
          }
          const lines = [header];
          for (const p of profiles) {
            const mark = p.id === active.profileId ? "*" : " ";
            const efforts =
              p.supportedEfforts.length > 0 ? ` efforts=[${p.supportedEfforts.join(",")}]` : "";
            const keyFlag = p.apiKeyConfigured ? "" : " [missing-key]";
            lines.push(
              `${mark} ${p.id} (${p.label}) ${p.protocol} ${p.modelId} ctx=${p.contextWindow}${efforts}${keyFlag}`,
            );
          }
          return { kind: "reply", ok: true, output: lines.join("\n") };
        }

        if (!ctx.trustedChannel) {
          return {
            kind: "reply",
            ok: false,
            output: 'Command "/model" mutation requires a trusted channel.',
          };
        }

        if (trimmed === "reload") {
          const reloaded = await ctx.reloadModels();
          return {
            kind: "reply",
            ok: true,
            output: `Reloaded ${reloaded.length} model profile(s).`,
          };
        }

        const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
        if (tokens.length > 2) {
          return {
            kind: "reply",
            ok: false,
            output: "Usage: /model [list | reload | <profile> [effort]]",
          };
        }
        const profileId = tokens[0]!;
        const effort = tokens[1];
        const result = await ctx.switchModel(profileId, effort);
        const effortSuffix = result.next.reasoningEffort
          ? ` (effort=${result.next.reasoningEffort})`
          : "";
        return {
          kind: "reply",
          ok: true,
          output: `Switched model to ${result.next.label} [${result.next.profileId}]${effortSuffix}.`,
        };
      },
    },
    {
      name: "effort",
      description: "查看或热切换当前模型档案的思考档位。",
      usage: "[<level>]",
      mode: "control",
      execute: async (args, ctx) => {
        const trimmed = args.trim();
        const active = ctx.getState().activeModel;
        if (trimmed.length === 0) {
          const supported =
            active.supportedEfforts.length > 0
              ? active.supportedEfforts.join(", ")
              : "(not configurable)";
          return {
            kind: "reply",
            ok: true,
            output: `Active effort for ${active.label}: ${active.reasoningEffort ?? "default"} | supported: ${supported}`,
          };
        }
        if (!ctx.trustedChannel) {
          return {
            kind: "reply",
            ok: false,
            output: 'Command "/effort" mutation requires a trusted channel.',
          };
        }
        if (/\s/.test(trimmed)) {
          return {
            kind: "reply",
            ok: false,
            output: "Usage: /effort [<level>]",
          };
        }
        const result = await ctx.setReasoningEffort(trimmed);
        return {
          kind: "reply",
          ok: true,
          output: `Switched reasoning effort for ${result.next.label} to ${result.next.reasoningEffort ?? "default"}.`,
        };
      },
    },
  ];
}
