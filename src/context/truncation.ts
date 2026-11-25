import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PostToolUseHook } from "../runtime/types.ts";
import { estimateTokens, sliceHeadByTokens, sliceTailByTokens } from "./tokens.ts";

async function ensureDir(dirPath: string): Promise<void> {
  try {
    await mkdir(dirPath, { recursive: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      const info = await stat(dirPath);
      if (info.isDirectory()) return;
    }
    throw error;
  }
}

export interface ToolTruncationConfig {
  readonly offloadDir: string;
  readonly maxInlineTokens?: number;
  readonly headTokens?: number;
  readonly tailTokens?: number;
  readonly skipTools?: readonly string[];
  readonly onOffloaded?: (callId: string, offloadPath: string) => void;
}

export const DEFAULT_MAX_INLINE_TOKENS = 4_000;
export const DEFAULT_HEAD_TOKENS = 2_500;
export const DEFAULT_TAIL_TOKENS = 1_000;
export const DEFAULT_SKIP_TRUNCATION_TOOLS: readonly string[] = ["read_file"];

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "item";
}

export function createToolTruncationHook(config: ToolTruncationConfig): PostToolUseHook {
  const maxInlineTokens = config.maxInlineTokens ?? DEFAULT_MAX_INLINE_TOKENS;
  const headTokens = config.headTokens ?? DEFAULT_HEAD_TOKENS;
  const tailTokens = config.tailTokens ?? DEFAULT_TAIL_TOKENS;
  const skipSet = new Set(config.skipTools ?? DEFAULT_SKIP_TRUNCATION_TOOLS);
  const offloadDir = path.resolve(config.offloadDir);

  if (maxInlineTokens <= 0 || headTokens < 0 || tailTokens < 0 || headTokens + tailTokens >= maxInlineTokens) {
    throw new Error(
      `Invalid ToolTruncationConfig: headTokens (${headTokens}) + tailTokens (${tailTokens}) must be less than maxInlineTokens (${maxInlineTokens}).`,
    );
  }

  return async ({ call, output, isError, images }) => {
    if (skipSet.has(call.name)) {
      return undefined;
    }

    const totalTokens = estimateTokens(output);
    if (totalTokens <= maxInlineTokens) {
      return undefined;
    }

    await ensureDir(offloadDir);
    const digest = new Bun.CryptoHasher("sha256").update(output).digest("hex").slice(0, 12);
    const fileName = `${sanitizeFileSegment(call.name)}_${sanitizeFileSegment(call.id)}_${digest}.txt`;
    const offloadPath = path.join(offloadDir, fileName);
    await writeFile(offloadPath, output, "utf8");
    config.onOffloaded?.(call.id, offloadPath);

    const head = sliceHeadByTokens(output, headTokens);
    const remaining = output.slice(head.length);
    const tail = sliceTailByTokens(remaining, tailTokens);
    const omittedTokens = Math.max(0, totalTokens - estimateTokens(head) - estimateTokens(tail));
    const totalLines = output.split(/\r?\n/).length;

    const notice = [
      `... [omitted ~${omittedTokens} tokens (${totalLines} total lines); full output saved at "${offloadPath}". Use read_file with startLine/endLine to inspect details.] ...`,
    ].join("\n");

    const combined = [head, notice, tail].filter((part) => part.length > 0).join("\n\n");

    return {
      output: combined,
      isError,
      offloadPath,
      ...(images && images.length > 0 ? { images } : {}),
    };
  };
}
