import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ImageInput, ImageMediaType, TurnRecord } from "../core/types.ts";
import type {
  EventEnvelope,
  ImageRef,
  SessionEvent,
  SessionEventPayload,
  SessionLoadResult,
  SessionLoadWarning,
} from "./types.ts";

const IMAGE_EXTENSIONS: Readonly<Record<ImageMediaType, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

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

export async function persistImageBlob(
  blobDir: string,
  image: ImageInput,
  relativeToDir?: string,
): Promise<ImageRef> {
  const bytes = Buffer.from(image.dataBase64, "base64");
  const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 24);
  const absDir = path.resolve(blobDir);
  await ensureDir(absDir);
  const absPath = path.join(absDir, `${digest}${IMAGE_EXTENSIONS[image.mediaType]}`);
  if (!existsSync(absPath)) {
    await writeFile(absPath, bytes);
  }
  const storedPath = relativeToDir
    ? path.relative(path.resolve(relativeToDir), absPath).replaceAll("\\", "/")
    : absPath;
  return {
    path: storedPath,
    mediaType: image.mediaType,
  };
}

export async function loadImageRef(ref: ImageRef, baseDir?: string): Promise<ImageInput> {
  const absPath = path.isAbsolute(ref.path)
    ? path.resolve(ref.path)
    : path.resolve(baseDir ?? process.cwd(), ref.path);
  if (baseDir !== undefined) {
    const resolvedBase = path.resolve(baseDir);
    const rel = path.relative(resolvedBase, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Image ref "${ref.path}" escapes baseDir "${resolvedBase}".`);
    }
  }
  const bytes = await readFile(absPath);
  return {
    mediaType: ref.mediaType,
    dataBase64: bytes.toString("base64"),
  };
}

export interface AppendTurnOptions {
  readonly offloadPaths?: Readonly<Record<string, string>>;
  readonly blobDir?: string;
}

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set<SessionEventPayload["type"]>([
  "session_created",
  "user_message",
  "assistant_message",
  "tool_result",
  "hook_blocked",
  "tool_cleared_checkpoint",
  "compaction_checkpoint",
  "usage_recorded",
]);

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidEventType(value: unknown): value is SessionEventPayload["type"] {
  return typeof value === "string" && KNOWN_EVENT_TYPES.has(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isUsageRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    isNonNegativeNumber(value["uncachedInputTokens"]) &&
    isNonNegativeNumber(value["cacheReadTokens"]) &&
    isNonNegativeNumber(value["cacheWriteTokens"]) &&
    isNonNegativeNumber(value["outputTokens"])
  );
}

function hasValidPayload(value: Record<string, unknown>, type: SessionEventPayload["type"]): boolean {
  switch (type) {
    case "session_created":
      return typeof value["model"] === "string" && typeof value["workspace"] === "string";
    case "user_message":
      return typeof value["content"] === "string" && typeof value["channel"] === "string";
    case "assistant_message":
      return typeof value["content"] === "string" && typeof value["stopReason"] === "string";
    case "tool_result":
      return (
        typeof value["callId"] === "string" &&
        typeof value["toolName"] === "string" &&
        typeof value["content"] === "string" &&
        typeof value["isError"] === "boolean" &&
        isNonNegativeNumber(value["durationMs"])
      );
    case "hook_blocked":
      return (
        typeof value["hookName"] === "string" &&
        typeof value["toolName"] === "string" &&
        typeof value["reason"] === "string"
      );
    case "tool_cleared_checkpoint":
      return (
        isPositiveInteger(value["clearedUpToSeq"]) &&
        isNonNegativeNumber(value["minTokensToClear"]) &&
        Array.isArray(value["protectedTools"])
      );
    case "compaction_checkpoint":
      return isPositiveInteger(value["coveredUpToSeq"]) && typeof value["handoffSummary"] === "string";
    case "usage_recorded":
      return isUsageRecord(value["usage"]);
  }
}

function isSessionEvent(value: unknown): value is SessionEvent {
  if (!isPlainObject(value)) return false;
  if (typeof value["id"] !== "string" || value["id"].length === 0) return false;
  if (!isPositiveInteger(value["seq"])) return false;
  if (value["parentId"] !== null && typeof value["parentId"] !== "string") return false;
  if (typeof value["ts"] !== "string" || value["ts"].length === 0) return false;
  if (!isValidEventType(value["type"])) return false;
  return hasValidPayload(value, value["type"]);
}

export class JsonlSessionStore {
  readonly filePath: string;
  private seq = 0;
  private lastId: string | null = null;
  private cursorSynced = false;
  private needsLeadingNewline = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  private async readSnapshot(): Promise<{
    readonly result: SessionLoadResult;
    readonly maxSeq: number;
    readonly lastId: string | null;
    readonly needsLeadingNewline: boolean;
  }> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return {
          result: { events: [], warnings: [] },
          maxSeq: 0,
          lastId: null,
          needsLeadingNewline: false,
        };
      }
      throw error;
    }

    const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
    let lastNonEmptyIndex = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if ((lines[i] ?? "").trim().length > 0) {
        lastNonEmptyIndex = i;
        break;
      }
    }

    const events: SessionEvent[] = [];
    const warnings: SessionLoadWarning[] = [];
    let maxSeq = 0;
    let lastId: string | null = null;

    for (let i = 0; i < lines.length; i++) {
      const trimmed = (lines[i] ?? "").trim();
      if (trimmed.length === 0) continue;

      const isTrailingLine = i === lastNonEmptyIndex;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        warnings.push({
          line: i + 1,
          isTrailingLine,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      if (!isSessionEvent(parsed)) {
        warnings.push({
          line: i + 1,
          isTrailingLine,
          reason: "Invalid SessionEvent envelope or payload.",
        });
        continue;
      }

      events.push(parsed);
      if (parsed.seq >= maxSeq) {
        maxSeq = parsed.seq;
        lastId = parsed.id;
      }
    }

    return {
      result: { events, warnings },
      maxSeq,
      lastId,
      needsLeadingNewline: raw.length > 0 && !raw.endsWith("\n"),
    };
  }

  async load(): Promise<SessionLoadResult> {
    const snapshot = await this.readSnapshot();
    if (!this.cursorSynced) {
      this.seq = snapshot.maxSeq;
      this.lastId = snapshot.lastId;
      this.needsLeadingNewline = snapshot.needsLeadingNewline;
      this.cursorSynced = true;
    }
    return snapshot.result;
  }

  async loadAll(): Promise<readonly SessionEvent[]> {
    const result = await this.load();
    return result.events;
  }

  private enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
    const task = this.writeQueue.then(async () => {
      if (!this.cursorSynced) {
        const snapshot = await this.readSnapshot();
        this.seq = snapshot.maxSeq;
        this.lastId = snapshot.lastId;
        this.needsLeadingNewline = snapshot.needsLeadingNewline;
        this.cursorSynced = true;
      }
      await ensureDir(path.dirname(this.filePath));
      return work();
    });

    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private writeEventsLocked(events: readonly SessionEvent[]): Promise<void> {
    const prefix = this.needsLeadingNewline ? "\n" : "";
    const chunk = events.map((event) => `${JSON.stringify(event)}\n`).join("");
    return appendFile(this.filePath, `${prefix}${chunk}`, "utf8").then(() => {
      const last = events[events.length - 1];
      if (last) {
        this.seq = last.seq;
        this.lastId = last.id;
      }
      this.needsLeadingNewline = false;
    });
  }

  append<TPayload extends SessionEventPayload>(
    payload: TPayload,
  ): Promise<EventEnvelope & TPayload> {
    return this.enqueueWrite(async () => {
      const event: EventEnvelope & TPayload = {
        ...payload,
        id: crypto.randomUUID(),
        seq: this.seq + 1,
        parentId: this.lastId,
        ts: new Date().toISOString(),
      };
      await this.writeEventsLocked([event]);
      return event;
    });
  }

  private appendBatch(payloads: readonly SessionEventPayload[]): Promise<SessionEvent[]> {
    return this.enqueueWrite(async () => {
      const written: SessionEvent[] = [];
      let nextSeq = this.seq;
      let nextParentId = this.lastId;
      for (const payload of payloads) {
        nextSeq++;
        const event: SessionEvent = {
          ...payload,
          id: crypto.randomUUID(),
          seq: nextSeq,
          parentId: nextParentId,
          ts: new Date().toISOString(),
        };
        nextParentId = event.id;
        written.push(event);
      }
      await this.writeEventsLocked(written);
      return written;
    });
  }

  async appendTurn(
    turn: TurnRecord,
    options?: Readonly<Record<string, string>> | AppendTurnOptions,
  ): Promise<readonly SessionEvent[]> {
    const isOptionsObj =
      options !== undefined && ("offloadPaths" in options || "blobDir" in options);
    const offloadPaths: Readonly<Record<string, string>> | undefined = isOptionsObj
      ? (options as AppendTurnOptions).offloadPaths
      : (options as Readonly<Record<string, string>> | undefined);
    const sessionDir = path.dirname(this.filePath);
    const blobDir =
      (isOptionsObj ? (options as AppendTurnOptions).blobDir : undefined) ??
      path.join(sessionDir, "blobs");

    const payloads: SessionEventPayload[] = [
      {
        type: "assistant_message",
        content: turn.assistantText,
        ...(turn.reasoningText.length > 0 ? { reasoning: turn.reasoningText } : {}),
        ...(turn.toolCalls.length > 0 ? { toolCalls: turn.toolCalls } : {}),
        stopReason: turn.stopReason,
      },
    ];

    for (const result of turn.results) {
      const offloadPath = offloadPaths?.[result.callId];
      let imageRefs: ImageRef[] | undefined;
      if (result.images && result.images.length > 0) {
        imageRefs = [];
        for (const image of result.images) {
          imageRefs.push(await persistImageBlob(blobDir, image, sessionDir));
        }
      }
      payloads.push({
        type: "tool_result",
        callId: result.callId,
        toolName: result.name,
        content: result.output,
        ...(offloadPath ? { offloadPath } : {}),
        ...(imageRefs && imageRefs.length > 0 ? { images: imageRefs } : {}),
        isError: result.isError,
        durationMs: result.durationMs,
      });
    }

    payloads.push({
      type: "usage_recorded",
      usage: turn.usage,
    });

    return this.appendBatch(payloads);
  }
}
