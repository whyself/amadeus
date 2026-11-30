import type { AgentLoopContext } from "../core/agent-loop.ts";
import type { LlmMessage, SystemBlock, ToolSchema } from "../core/types.ts";

export interface FreezePrefixInput {
  readonly systemBlocks: readonly SystemBlock[];
  readonly tools: readonly ToolSchema[];
}

export interface FrozenPrefix {
  readonly systemBlocks: readonly SystemBlock[];
  readonly stableTools: readonly ToolSchema[];
  readonly prefixHash: string;
}

export interface AssemblePromptOptions {
  readonly turnMetaLines?: readonly string[];
}

export function formatIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function formatLocalDateTime(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${formatIsoDate(date)} ${hours}:${minutes}:${seconds}`;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const prop of Object.values(value as Record<string, unknown>)) {
    deepFreeze(prop);
  }
  return Object.freeze(value);
}

export function freezePrefix(input: FreezePrefixInput): FrozenPrefix {
  const frozenSystem = input.systemBlocks
    .filter((block) => block.text.length > 0)
    .map((block) => deepFreeze(structuredClone(block)));
  const sortedTools = [...input.tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((tool) => deepFreeze(structuredClone(tool)));

  const canonical = JSON.stringify({
    s: frozenSystem,
    t: sortedTools,
  });
  const prefixHash = new Bun.CryptoHasher("sha256")
    .update(canonical)
    .digest("hex")
    .slice(0, 12);

  return Object.freeze({
    systemBlocks: Object.freeze(frozenSystem),
    stableTools: Object.freeze(sortedTools),
    prefixHash,
  });
}

export function assemblePrompt(
  prefix: FrozenPrefix,
  projectedMessages: readonly LlmMessage[],
  options?: AssemblePromptOptions,
): AgentLoopContext {
  const messages: LlmMessage[] = [...projectedMessages];
  const metaParts = (options?.turnMetaLines ?? [])
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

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

  return {
    system: prefix.systemBlocks,
    tools: prefix.stableTools,
    messages,
  };
}
