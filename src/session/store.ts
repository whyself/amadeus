import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { formatIsoDate } from "../context/prefix.ts";
import type { ImageInput, ImageMediaType, LlmUsage, TurnRecord } from "../core/types.ts";
import {
  assertValidByteLimit,
  DEFAULT_MAX_IMAGE_BYTES,
  readFileWithByteLimit,
} from "../runtime/image-validation.ts";
import type {
  CarriedFromRef,
  CarriedToolClearedState,
  EventEnvelope,
  ImageRef,
  SessionEvent,
  SessionEventPayload,
  SessionLoadResult,
  SessionLoadWarning,
  SessionPointer,
  SessionSegmentEvents,
  SessionSegmentInfo,
} from "./types.ts";

const IMAGE_EXTENSIONS: Readonly<Record<ImageMediaType, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const SEGMENT_FILE_RE = /^(\d{4,})_\d{4}-\d{2}-\d{2}\.jsonl$/;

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

async function writeAtomicText(filePath: string, content: string): Promise<void> {
  const absPath = path.resolve(filePath);
  const dir = path.dirname(absPath);
  await ensureDir(dir);
  const tmpPath = path.join(dir, `.${path.basename(absPath)}.${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, absPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export async function persistImageBlob(
  blobDir: string,
  image: ImageInput,
  relativeToDir?: string,
): Promise<ImageRef> {
  const bytes = Buffer.from(image.dataBase64, "base64");
  const fullHash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const digest = fullHash.slice(0, 24);
  const absDir = path.resolve(blobDir);
  await ensureDir(absDir);
  const absPath = path.join(absDir, `${digest}${IMAGE_EXTENSIONS[image.mediaType]}`);

  let reuseExisting = false;
  if (existsSync(absPath)) {
    try {
      const existingBytes = await readFileWithByteLimit(absPath, bytes.length, absPath);
      if (
        existingBytes.length === bytes.length &&
        new Bun.CryptoHasher("sha256").update(existingBytes).digest("hex") === fullHash
      ) {
        reuseExisting = true;
      }
    } catch {
      reuseExisting = false;
    }
  }

  if (!reuseExisting) {
    const tmpPath = path.join(absDir, `.${digest}.${crypto.randomUUID()}.tmp`);
    try {
      await writeFile(tmpPath, bytes);
      await rename(tmpPath, absPath);
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  const storedPath = relativeToDir
    ? path.relative(path.resolve(relativeToDir), absPath).replaceAll("\\", "/")
    : absPath;
  return {
    path: storedPath,
    mediaType: image.mediaType,
  };
}

export async function loadImageRef(
  ref: ImageRef,
  baseDir?: string,
  maxImageBytes: number = DEFAULT_MAX_IMAGE_BYTES,
): Promise<ImageInput> {
  assertValidByteLimit(maxImageBytes, "maxImageBytes");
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
  const bytes = await readFileWithByteLimit(absPath, maxImageBytes, ref.path);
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
  "segment_started",
  "segment_sealed",
  "request_header",
  "user_message",
  "assistant_message",
  "tool_result",
  "hook_blocked",
  "tool_cleared_checkpoint",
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

function isSystemBlock(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value["text"] !== "string") return false;
  const cacheControl = value["cacheControl"];
  return cacheControl === undefined || cacheControl === "ephemeral";
}

function isToolSchema(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value["name"] === "string" &&
    typeof value["description"] === "string" &&
    isPlainObject(value["inputSchema"])
  );
}

function isRequestHeaderSnapshot(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value["model"] !== "string" || typeof value["prefixHash"] !== "string") {
    return false;
  }
  if (!Array.isArray(value["system"]) || !value["system"].every(isSystemBlock)) {
    return false;
  }
  if (!Array.isArray(value["tools"]) || !value["tools"].every(isToolSchema)) {
    return false;
  }
  return true;
}

function isCarriedFromRef(value: unknown): value is CarriedFromRef {
  if (!isPlainObject(value)) return false;
  return (
    isPositiveInteger(value["segment"]) &&
    isPositiveInteger(value["seq"]) &&
    typeof value["id"] === "string" &&
    value["id"].length > 0
  );
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function hasValidPayload(value: Record<string, unknown>, type: SessionEventPayload["type"]): boolean {
  switch (type) {
    case "session_created":
      return typeof value["model"] === "string" && typeof value["workspace"] === "string";
    case "segment_started":
      return (
        isPositiveInteger(value["segment"]) &&
        isPositiveInteger(value["prevSegment"]) &&
        typeof value["prevFile"] === "string" &&
        value["prevFile"].length > 0 &&
        typeof value["handoffSummary"] === "string" &&
        isPositiveInteger(value["coveredUpToSeq"]) &&
        typeof value["compactionModel"] === "string"
      );
    case "segment_sealed":
      return (
        isPositiveInteger(value["segment"]) &&
        isPositiveInteger(value["nextSegment"]) &&
        typeof value["nextFile"] === "string" &&
        value["nextFile"].length > 0 &&
        isPositiveInteger(value["coveredUpToSeq"]) &&
        typeof value["handoffSummary"] === "string" &&
        typeof value["compactionModel"] === "string"
      );
    case "request_header":
      return (
        (value["reason"] === "initial" ||
          value["reason"] === "resume" ||
          value["reason"] === "change") &&
        isRequestHeaderSnapshot(value["header"])
      );
    case "user_message":
      return (
        typeof value["content"] === "string" &&
        typeof value["channel"] === "string" &&
        (value["turnMetaLines"] === undefined || isStringArray(value["turnMetaLines"]))
      );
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
        isStringArray(value["protectedTools"])
      );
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
  if (value["carriedFrom"] !== undefined && !isCarriedFromRef(value["carriedFrom"])) return false;
  if (!isValidEventType(value["type"])) return false;
  return hasValidPayload(value, value["type"]);
}

function isSessionPointer(value: unknown): value is SessionPointer {
  if (!isPlainObject(value)) return false;
  return (
    value["version"] === 1 &&
    isPositiveInteger(value["activeSegment"]) &&
    typeof value["activeFile"] === "string" &&
    value["activeFile"].length > 0
  );
}

function formatSegmentRelativeFile(segment: number, date: Date): string {
  const padded = String(segment).padStart(4, "0");
  return `segments/${padded}_${formatIsoDate(date)}.jsonl`;
}

function resolveSafeSegmentPath(sessionDir: string, relativeFile: string): string {
  const resolvedBase = path.resolve(sessionDir);
  if (path.isAbsolute(relativeFile)) {
    throw new Error(`Segment file "${relativeFile}" must be relative to sessionDir.`);
  }
  const absPath = path.resolve(resolvedBase, relativeFile);
  const rel = path.relative(resolvedBase, absPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Segment file "${relativeFile}" escapes sessionDir "${resolvedBase}".`);
  }
  return absPath;
}

function extractSegmentNumber(fileName: string): number | null {
  const match = SEGMENT_FILE_RE.exec(fileName);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

function cloneCarriedPayload(
  ev: Extract<SessionEvent, { type: "user_message" | "assistant_message" | "tool_result" }>,
): SessionEventPayload {
  switch (ev.type) {
    case "user_message":
      return {
        type: "user_message",
        content: ev.content,
        channel: ev.channel,
        ...(ev.turnMetaLines !== undefined ? { turnMetaLines: [...ev.turnMetaLines] } : {}),
        ...(ev.images !== undefined ? { images: ev.images.map((img) => ({ ...img })) } : {}),
        ...(ev.attachedPaths !== undefined ? { attachedPaths: [...ev.attachedPaths] } : {}),
      };
    case "assistant_message":
      return {
        type: "assistant_message",
        content: ev.content,
        ...(ev.reasoning !== undefined ? { reasoning: ev.reasoning } : {}),
        ...(ev.toolCalls !== undefined
          ? { toolCalls: ev.toolCalls.map((call) => ({ ...call })) }
          : {}),
        stopReason: ev.stopReason,
      };
    case "tool_result":
      return {
        type: "tool_result",
        callId: ev.callId,
        toolName: ev.toolName,
        content: ev.content,
        ...(ev.offloadPath !== undefined ? { offloadPath: ev.offloadPath } : {}),
        ...(ev.images !== undefined ? { images: ev.images.map((img) => ({ ...img })) } : {}),
        isError: ev.isError,
        durationMs: ev.durationMs,
      };
  }
}

export class JsonlSessionStore {
  readonly filePath: string;
  private readonly now: () => Date;
  private readonly blobBaseDir: string;
  private seq = 0;
  private lastId: string | null = null;
  private cursorSynced = false;
  private needsLeadingNewline = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    filePath: string,
    now: () => Date = () => new Date(),
    blobBaseDir?: string,
  ) {
    this.filePath = path.resolve(filePath);
    this.now = now;
    this.blobBaseDir = path.resolve(blobBaseDir ?? path.dirname(this.filePath));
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
        ts: this.now().toISOString(),
      };
      await this.writeEventsLocked([event]);
      return event;
    });
  }

  appendBatch(payloads: readonly SessionEventPayload[]): Promise<readonly SessionEvent[]> {
    if (payloads.length === 0) return Promise.resolve([]);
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
          ts: this.now().toISOString(),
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
    const blobDir =
      (isOptionsObj ? (options as AppendTurnOptions).blobDir : undefined) ??
      path.join(this.blobBaseDir, "blobs");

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
      const offloadPath = offloadPaths?.[result.callId] ?? result.offloadPath;
      let imageRefs: ImageRef[] | undefined;
      if (result.images && result.images.length > 0) {
        imageRefs = [];
        for (const image of result.images) {
          imageRefs.push(await persistImageBlob(blobDir, image, this.blobBaseDir));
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
      source: "turn",
    });

    return this.appendBatch(payloads);
  }
}

export interface RotateSegmentParams {
  readonly coveredUpToSeq: number;
  readonly handoffSummary: string;
  readonly compactionModel: string;
  readonly compactionUsage: LlmUsage;
  readonly retainedEvents: readonly SessionEvent[];
  readonly retainedToolCleared?: CarriedToolClearedState;
}

export interface RotateSegmentResult {
  readonly previousSegment: number;
  readonly previousFile: string;
  readonly nextSegment: number;
  readonly nextFile: string;
  readonly nextFilePath: string;
}

export class SegmentedSessionStore {
  readonly sessionDir: string;
  readonly pointerPath: string;
  readonly segmentsDir: string;
  readonly blobDir: string;
  private readonly now: () => Date;
  private activeSegment: number;
  private activeRelativeFile: string;
  private activeStore: JsonlSessionStore;
  private pointerSynced = false;
  private pointerPersisted = false;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(sessionDir: string, now: () => Date = () => new Date()) {
    this.sessionDir = path.resolve(sessionDir);
    this.pointerPath = path.join(this.sessionDir, "current.json");
    this.segmentsDir = path.join(this.sessionDir, "segments");
    this.blobDir = path.join(this.sessionDir, "blobs");
    this.now = now;
    this.activeSegment = 1;
    this.activeRelativeFile = formatSegmentRelativeFile(1, this.now());
    this.activeStore = new JsonlSessionStore(
      resolveSafeSegmentPath(this.sessionDir, this.activeRelativeFile),
      this.now,
      this.sessionDir,
    );
  }

  getActiveSegment(): SessionSegmentInfo {
    return {
      segment: this.activeSegment,
      relativeFile: this.activeRelativeFile,
      filePath: this.activeStore.filePath,
    };
  }

  private setActivePointer(segment: number, relativeFile: string, persisted: boolean): void {
    const filePath = resolveSafeSegmentPath(this.sessionDir, relativeFile);
    this.activeSegment = segment;
    this.activeRelativeFile = relativeFile.replaceAll("\\", "/");
    this.activeStore = new JsonlSessionStore(filePath, this.now, this.sessionDir);
    this.pointerPersisted = persisted;
  }

  private async persistPointerLocked(): Promise<void> {
    const pointer: SessionPointer = {
      version: 1,
      activeSegment: this.activeSegment,
      activeFile: this.activeRelativeFile,
    };
    await writeAtomicText(this.pointerPath, `${JSON.stringify(pointer, null, 2)}\n`);
    this.pointerPersisted = true;
  }

  private async readPointerFile(): Promise<SessionPointer | null> {
    let raw: string;
    try {
      raw = await readFile(this.pointerPath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch {
      return null;
    }
    return isSessionPointer(parsed) ? parsed : null;
  }

  private async scanSegmentFiles(): Promise<readonly SessionSegmentInfo[]> {
    let entries: string[];
    try {
      entries = await readdir(this.segmentsDir);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return [];
      }
      throw error;
    }
    const found: SessionSegmentInfo[] = [];
    for (const name of entries) {
      const seg = extractSegmentNumber(name);
      if (seg === null) continue;
      const relativeFile = `segments/${name}`;
      found.push({
        segment: seg,
        relativeFile,
        filePath: resolveSafeSegmentPath(this.sessionDir, relativeFile),
      });
    }
    found.sort((a, b) =>
      a.segment !== b.segment
        ? a.segment - b.segment
        : a.relativeFile < b.relativeFile
          ? -1
          : a.relativeFile > b.relativeFile
            ? 1
            : 0,
    );
    return found;
  }

  private async resolveActiveLocked(): Promise<SessionLoadResult> {
    if (!this.pointerSynced) {
      const pointer = await this.readPointerFile();
      if (pointer) {
        this.setActivePointer(pointer.activeSegment, pointer.activeFile, true);
      } else {
        const scanned = await this.scanSegmentFiles();
        const latest = scanned[scanned.length - 1];
        if (latest) {
          this.setActivePointer(latest.segment, latest.relativeFile, false);
          await this.persistPointerLocked();
        } else {
          this.setActivePointer(1, formatSegmentRelativeFile(1, this.now()), false);
        }
      }
      this.pointerSynced = true;
    }

    let loaded = await this.activeStore.load();
    const visited = new Set<string>([this.activeRelativeFile]);

    while (true) {
      let sealed: Extract<SessionEvent, { type: "segment_sealed" }> | null = null;
      for (let i = loaded.events.length - 1; i >= 0; i--) {
        const ev = loaded.events[i];
        if (ev?.type === "segment_sealed") {
          sealed = ev;
          break;
        }
      }
      if (!sealed) break;
      const normalizedNext = sealed.nextFile.replaceAll("\\", "/");
      if (visited.has(normalizedNext)) break;
      const nextAbs = resolveSafeSegmentPath(this.sessionDir, normalizedNext);
      if (!existsSync(nextAbs)) break;

      const candidateStore = new JsonlSessionStore(nextAbs, this.now, this.sessionDir);
      const candidateLoad = await candidateStore.load();
      if (
        !candidateLoad.events.some(
          (ev) => ev.type === "segment_started" && ev.segment === sealed.nextSegment,
        )
      ) {
        break;
      }

      visited.add(normalizedNext);
      this.activeSegment = sealed.nextSegment;
      this.activeRelativeFile = normalizedNext;
      this.activeStore = candidateStore;
      await this.persistPointerLocked();
      loaded = candidateLoad;
    }

    return loaded;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const task = this.operationQueue.then(work);
    this.operationQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  loadActive(): Promise<SessionLoadResult> {
    return this.enqueue(() => this.resolveActiveLocked());
  }

  async loadAll(): Promise<readonly SessionEvent[]> {
    const result = await this.loadActive();
    return result.events;
  }

  loadAllSegments(): Promise<readonly SessionSegmentEvents[]> {
    return this.enqueue(async () => {
      await this.resolveActiveLocked();
      const files = await this.scanSegmentFiles();
      const results: SessionSegmentEvents[] = [];
      for (const info of files) {
        const store =
          info.relativeFile === this.activeRelativeFile
            ? this.activeStore
            : new JsonlSessionStore(info.filePath, this.now, this.sessionDir);
        const loaded = await store.load();
        results.push({
          segment: info.segment,
          relativeFile: info.relativeFile,
          filePath: info.filePath,
          events: loaded.events,
          warnings: loaded.warnings,
        });
      }
      return results;
    });
  }

  async loadFullHistory(): Promise<readonly SessionEvent[]> {
    const segments = await this.loadAllSegments();
    const merged: SessionEvent[] = [];
    for (const seg of segments) {
      for (const ev of seg.events) {
        if (ev.carriedFrom !== undefined) continue;
        merged.push(ev);
      }
    }
    return merged;
  }

  append<TPayload extends SessionEventPayload>(
    payload: TPayload,
  ): Promise<EventEnvelope & TPayload> {
    return this.enqueue(async () => {
      await this.resolveActiveLocked();
      const event = await this.activeStore.append(payload);
      if (!this.pointerPersisted) {
        await this.persistPointerLocked();
      }
      return event;
    });
  }

  appendBatch(payloads: readonly SessionEventPayload[]): Promise<readonly SessionEvent[]> {
    if (payloads.length === 0) return Promise.resolve([]);
    return this.enqueue(async () => {
      await this.resolveActiveLocked();
      const written = await this.activeStore.appendBatch(payloads);
      if (!this.pointerPersisted) {
        await this.persistPointerLocked();
      }
      return written;
    });
  }

  appendTurn(
    turn: TurnRecord,
    options?: Readonly<Record<string, string>> | AppendTurnOptions,
  ): Promise<readonly SessionEvent[]> {
    return this.enqueue(async () => {
      await this.resolveActiveLocked();
      const written = await this.activeStore.appendTurn(turn, options);
      if (!this.pointerPersisted) {
        await this.persistPointerLocked();
      }
      return written;
    });
  }

  rotateSegment(params: RotateSegmentParams): Promise<RotateSegmentResult> {
    return this.enqueue(async () => {
      await this.resolveActiveLocked();

      const previousSegment = this.activeSegment;
      const previousFile = this.activeRelativeFile;
      const nextSegment = previousSegment + 1;
      const nextFile = formatSegmentRelativeFile(nextSegment, this.now());
      const nextFilePath = resolveSafeSegmentPath(this.sessionDir, nextFile);

      const newSegmentEvents: SessionEvent[] = [];
      let nextSeq = 0;
      let parentId: string | null = null;
      const pushNewEvent = (
        payload: SessionEventPayload,
        ts: string,
        carriedFrom?: CarriedFromRef,
      ): SessionEvent => {
        nextSeq++;
        const event: SessionEvent = {
          ...payload,
          id: crypto.randomUUID(),
          seq: nextSeq,
          parentId,
          ts,
          ...(carriedFrom !== undefined ? { carriedFrom } : {}),
        };
        parentId = event.id;
        newSegmentEvents.push(event);
        return event;
      };

      const rotationTs = this.now().toISOString();
      pushNewEvent(
        {
          type: "segment_started",
          segment: nextSegment,
          prevSegment: previousSegment,
          prevFile: previousFile,
          handoffSummary: params.handoffSummary,
          coveredUpToSeq: params.coveredUpToSeq,
          compactionModel: params.compactionModel,
        },
        rotationTs,
      );

      let carriedClearedUpToSeq = 0;
      for (const ev of params.retainedEvents) {
        if (
          ev.type !== "user_message" &&
          ev.type !== "assistant_message" &&
          ev.type !== "tool_result"
        ) {
          continue;
        }
        const origin: CarriedFromRef = ev.carriedFrom ?? {
          segment: previousSegment,
          seq: ev.seq,
          id: ev.id,
        };
        const copied = pushNewEvent(cloneCarriedPayload(ev), ev.ts, origin);
        if (
          params.retainedToolCleared !== undefined &&
          ev.seq <= params.retainedToolCleared.clearedUpToSeq
        ) {
          carriedClearedUpToSeq = copied.seq;
        }
      }

      if (params.retainedToolCleared !== undefined && carriedClearedUpToSeq > 0) {
        pushNewEvent(
          {
            type: "tool_cleared_checkpoint",
            clearedUpToSeq: carriedClearedUpToSeq,
            minTokensToClear: params.retainedToolCleared.minTokensToClear,
            protectedTools: [...params.retainedToolCleared.protectedTools],
          },
          rotationTs,
          {
            segment: previousSegment,
            seq: params.retainedToolCleared.clearedUpToSeq,
            id: `tool_cleared:${previousSegment}:${params.retainedToolCleared.clearedUpToSeq}`,
          },
        );
      }

      const serialized = newSegmentEvents.map((ev) => `${JSON.stringify(ev)}\n`).join("");
      await writeAtomicText(nextFilePath, serialized);

      try {
        await this.activeStore.appendBatch([
          {
            type: "usage_recorded",
            usage: params.compactionUsage,
            source: "compaction",
          },
          {
            type: "segment_sealed",
            segment: previousSegment,
            nextSegment,
            nextFile,
            coveredUpToSeq: params.coveredUpToSeq,
            handoffSummary: params.handoffSummary,
            compactionModel: params.compactionModel,
          },
        ]);
      } catch (sealError) {
        await unlink(nextFilePath).catch(() => {});
        throw sealError;
      }

      const nextStore = new JsonlSessionStore(nextFilePath, this.now, this.sessionDir);
      this.activeSegment = nextSegment;
      this.activeRelativeFile = nextFile;
      this.activeStore = nextStore;
      await this.persistPointerLocked();

      return {
        previousSegment,
        previousFile,
        nextSegment,
        nextFile,
        nextFilePath,
      };
    });
  }
}
