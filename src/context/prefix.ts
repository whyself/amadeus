import type { AgentLoopContext } from "../core/agent-loop.ts";
import type { LlmMessage, SystemBlock, ToolSchema } from "../core/types.ts";

export interface FreezeSessionPrefixInput {
  readonly coreSystemPrompt: string;
  readonly tools: readonly ToolSchema[];
  readonly memorySnapshot?: string;
  readonly environmentLines?: readonly string[];
  readonly now?: () => Date;
}

export interface FrozenSessionPrefix {
  readonly coreSystemPrompt: string;
  readonly stableTools: readonly ToolSchema[];
  readonly frozenMemorySnapshot: string;
  readonly sessionStartedDate: string;
  readonly prefixHash: string;
}

export interface AssemblePromptOptions {
  readonly currentDate?: string;
  readonly lastTurnDate?: string;
  readonly turnVolatileNote?: string;
}

export function formatIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const prop of Object.values(value as Record<string, unknown>)) {
    deepFreeze(prop);
  }
  return Object.freeze(value);
}

export function freezeSessionPrefix(input: FreezeSessionPrefixInput): FrozenSessionPrefix {
  const sortedTools = [...input.tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((tool) => deepFreeze(structuredClone(tool)));
  const sessionStartedDate = formatIsoDate((input.now ?? (() => new Date()))());

  const envLines = [
    `session_started_date: ${sessionStartedDate}`,
    ...(input.environmentLines ?? []),
  ];

  const snapshotParts: string[] = [
    `<session_environment>\n${envLines.join("\n")}\n</session_environment>`,
  ];
  const trimmedMemory = input.memorySnapshot?.trim() ?? "";
  if (trimmedMemory.length > 0) {
    snapshotParts.push(`<user_memory_snapshot>\n${trimmedMemory}\n</user_memory_snapshot>`);
  }

  const frozenMemorySnapshot = snapshotParts.join("\n\n");
  const canonical = JSON.stringify({
    s: input.coreSystemPrompt,
    t: sortedTools,
    m: frozenMemorySnapshot,
  });
  const prefixHash = new Bun.CryptoHasher("sha256")
    .update(canonical)
    .digest("hex")
    .slice(0, 12);

  return Object.freeze({
    coreSystemPrompt: input.coreSystemPrompt,
    stableTools: Object.freeze(sortedTools),
    frozenMemorySnapshot,
    sessionStartedDate,
    prefixHash,
  });
}

export function assemblePrompt(
  prefix: FrozenSessionPrefix,
  projectedMessages: readonly LlmMessage[],
  options?: AssemblePromptOptions,
): AgentLoopContext {
  const messages: LlmMessage[] = [...projectedMessages];
  const metaParts: string[] = [];

  const baselineDate = options?.lastTurnDate ?? prefix.sessionStartedDate;
  if (options?.currentDate && options.currentDate !== baselineDate) {
    metaParts.push(`current_date: ${options.currentDate}`);
  }
  const extraNote = options?.turnVolatileNote?.trim();
  if (extraNote && extraNote.length > 0) {
    metaParts.push(extraNote);
  }

  if (metaParts.length > 0 && messages.length > 0) {
    const lastIdx = messages.length - 1;
    const last = messages[lastIdx];
    if (last && last.role === "user") {
      messages[lastIdx] = {
        ...last,
        content: `<turn_meta>\n${metaParts.join("\n")}\n</turn_meta>\n${last.content}`,
      };
    }
  }

  const system: SystemBlock[] = [];
  if (prefix.coreSystemPrompt.length > 0) {
    system.push({ text: prefix.coreSystemPrompt, cacheControl: "ephemeral" });
  }
  if (prefix.frozenMemorySnapshot.length > 0) {
    system.push({ text: prefix.frozenMemorySnapshot, cacheControl: "ephemeral" });
  }

  return {
    system,
    tools: prefix.stableTools,
    messages,
  };
}
