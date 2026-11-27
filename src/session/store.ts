import { existsSync } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { formatIsoDate } from "../context/prefix.ts";
import {
  isValidServerToolKind,
  isValidServerToolPhase,
  sanitizeServerToolActivity,
} from "../core/stream-accumulator.ts";
import { MAX_SERVER_ACTIVITIES_PER_TURN } from "../core/types.ts";
import type {
  ImageInput,
  ImageMediaType,
  LlmUsage,
  ServerToolActivity,
  ServerToolSourceRef,
  TurnRecord,
} from "../core/types.ts";
import {
  assertValidByteLimit,
  DEFAULT_MAX_IMAGE_BYTES,
  readFileWithByteLimit,
  validateImageBytes,
} from "../runtime/image-validation.ts";
import type {
  CarriedFromRef,
  CarriedToolClearedState,
  EventEnvelope,
  ImageRef,
  ReadSegmentsOptions,
  SessionEvent,
  SessionEventPayload,
  SessionLoadResult,
  SessionLoadWarning,
  SessionPointer,
  SessionRecoveryReport,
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
const CANONICAL_SEGMENT_RELATIVE_RE = /^segments\/(\d{4,})_\d{4}-\d{2}-\d{2}\.jsonl$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export class SessionLockError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "SessionLockError";
  }
}

export class SessionRecoveryError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "SessionRecoveryError";
  }
}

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

function isPathInsideDir(resolvedBase: string, resolvedTarget: string): boolean {
  const normalizedBase = process.platform === "win32" ? resolvedBase.toLowerCase() : resolvedBase;
  const normalizedTarget =
    process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = path.relative(normalizedBase, normalizedTarget);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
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
    sha256: fullHash,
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
  let targetPath = absPath;
  if (baseDir !== undefined) {
    const resolvedBase = path.resolve(baseDir);
    if (!isPathInsideDir(resolvedBase, absPath)) {
      throw new Error(`Image ref "${ref.path}" escapes baseDir "${resolvedBase}".`);
    }
    const realBase = await realpath(resolvedBase);
    const realTarget = await realpath(absPath);
    if (!isPathInsideDir(realBase, realTarget)) {
      throw new Error(`Image ref "${ref.path}" resolves outside baseDir "${resolvedBase}".`);
    }
    targetPath = realTarget;
  }
  const bytes = await readFileWithByteLimit(targetPath, maxImageBytes, ref.path);
  validateImageBytes(bytes, ref.mediaType, maxImageBytes, ref.path);
  if (ref.sha256 !== undefined) {
    if (!SHA256_HEX_RE.test(ref.sha256)) {
      throw new Error(`Image ref "${ref.path}" has invalid sha256 digest.`);
    }
    const actualHash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    if (actualHash !== ref.sha256) {
      throw new Error(`Image ref "${ref.path}" failed SHA-256 integrity verification.`);
    }
  }
  return {
    mediaType: ref.mediaType,
    dataBase64: bytes.toString("base64"),
  };
}

export interface AppendEventOptions {
  readonly ts?: string;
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

function isProviderReasoningState(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value["protocol"] === "string" &&
    typeof value["modelId"] === "string" &&
    typeof value["endpointDigest"] === "string" &&
    Array.isArray(value["blocks"]) &&
    value["blocks"].every(isPlainObject)
  );
}

function isRequestHeaderSnapshot(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value["model"] !== "string" || typeof value["prefixHash"] !== "string") {
    return false;
  }
  if (value["profileId"] !== undefined && typeof value["profileId"] !== "string") {
    return false;
  }
  if (value["protocol"] !== undefined && typeof value["protocol"] !== "string") {
    return false;
  }
  if (value["reasoningEffort"] !== undefined && typeof value["reasoningEffort"] !== "string") {
    return false;
  }
  if (value["endpointDigest"] !== undefined && typeof value["endpointDigest"] !== "string") {
    return false;
  }
  if (value["contextWindow"] !== undefined && !isPositiveInteger(value["contextWindow"])) {
    return false;
  }
  if (value["maxOutputTokens"] !== undefined && !isPositiveInteger(value["maxOutputTokens"])) {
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

function isSystemTriggerSignal(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value["deliveryId"] === "string" &&
    value["deliveryId"].length > 0 &&
    typeof value["ruleId"] === "string" &&
    value["ruleId"].length > 0 &&
    typeof value["ruleName"] === "string" &&
    (value["kind"] === "schedule" || value["kind"] === "event_trigger") &&
    typeof value["prompt"] === "string" &&
    typeof value["triggeredAt"] === "string" &&
    (value["eventContext"] === undefined || typeof value["eventContext"] === "string") &&
    (value["coalescedCount"] === undefined || isPositiveInteger(value["coalescedCount"]))
  );
}

function isSystemTriggerSignalArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(isSystemTriggerSignal);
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

function isImageRefArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((item) => {
    if (!isPlainObject(item)) return false;
    if (typeof item["path"] !== "string" || item["path"].length === 0) return false;
    const mediaType = item["mediaType"];
    if (
      mediaType !== "image/png" &&
      mediaType !== "image/jpeg" &&
      mediaType !== "image/webp" &&
      mediaType !== "image/gif"
    ) {
      return false;
    }
    if (item["sha256"] !== undefined && typeof item["sha256"] !== "string") {
      return false;
    }
    return true;
  });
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
        (value["origin"] === undefined || value["origin"] === "system_trigger") &&
        (value["attachedTriggers"] === undefined ||
          isSystemTriggerSignalArray(value["attachedTriggers"])) &&
        (value["turnMetaLines"] === undefined || isStringArray(value["turnMetaLines"])) &&
        (value["pluginTurnMetaCleared"] === undefined ||
          typeof value["pluginTurnMetaCleared"] === "boolean") &&
        (value["images"] === undefined || isImageRefArray(value["images"])) &&
        (value["attachedPaths"] === undefined || isStringArray(value["attachedPaths"]))
      );
    case "assistant_message":
      return (
        typeof value["content"] === "string" &&
        typeof value["stopReason"] === "string" &&
        (value["providerReasoning"] === undefined ||
          isProviderReasoningState(value["providerReasoning"]))
      );
    case "tool_result":
      return (
        typeof value["callId"] === "string" &&
        typeof value["toolName"] === "string" &&
        typeof value["content"] === "string" &&
        typeof value["isError"] === "boolean" &&
        isNonNegativeNumber(value["durationMs"]) &&
        (value["images"] === undefined || isImageRefArray(value["images"]))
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

function normalizeRelativeSegmentFile(relativeFile: string): string {
  return relativeFile.replaceAll("\\", "/");
}

function resolveSafeSegmentPath(sessionDir: string, relativeFile: string): string {
  const resolvedBase = path.resolve(sessionDir);
  if (path.isAbsolute(relativeFile)) {
    throw new Error(`Segment file "${relativeFile}" must be relative to sessionDir.`);
  }
  const absPath = path.resolve(resolvedBase, relativeFile);
  if (!isPathInsideDir(resolvedBase, absPath)) {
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

async function assertSegmentsDirInsideSession(
  sessionDir: string,
  segmentsDir: string,
): Promise<string | null> {
  const resolvedSessionDir = path.resolve(sessionDir);
  const resolvedSegmentsDir = path.resolve(segmentsDir);
  if (!isPathInsideDir(resolvedSessionDir, resolvedSegmentsDir)) {
    throw new SessionRecoveryError(
      `Segments directory "${resolvedSegmentsDir}" escapes sessionDir "${resolvedSessionDir}".`,
    );
  }
  let segLinkStat;
  try {
    segLinkStat = await lstat(resolvedSegmentsDir);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (segLinkStat.isSymbolicLink()) {
    throw new SessionRecoveryError(
      `Segments directory "${resolvedSegmentsDir}" must not be a symlink or junction.`,
    );
  }
  if (!segLinkStat.isDirectory()) {
    throw new SessionRecoveryError(
      `Segments path "${resolvedSegmentsDir}" is not a directory.`,
    );
  }
  const realSessionDir = await realpath(resolvedSessionDir);
  const realSegmentsDir = await realpath(resolvedSegmentsDir);
  if (!isPathInsideDir(realSessionDir, realSegmentsDir)) {
    throw new SessionRecoveryError(
      `Segments directory "${resolvedSegmentsDir}" resolves outside sessionDir "${resolvedSessionDir}" via symlink or junction.`,
    );
  }
  return realSegmentsDir;
}

async function resolveCanonicalSegmentFile(
  sessionDir: string,
  segmentsDir: string,
  relativeFile: string,
  expectedSegment: number,
  requireExists: boolean,
): Promise<{ readonly normalizedRelative: string; readonly filePath: string }> {
  const normalizedRelative = normalizeRelativeSegmentFile(relativeFile);
  const match = CANONICAL_SEGMENT_RELATIVE_RE.exec(normalizedRelative);
  if (!match?.[1]) {
    throw new SessionRecoveryError(
      `Invalid segment file path "${relativeFile}": expected canonical "segments/NNNN_YYYY-MM-DD.jsonl".`,
    );
  }
  const parsedSegment = Number(match[1]);
  if (!Number.isInteger(parsedSegment) || parsedSegment !== expectedSegment) {
    throw new SessionRecoveryError(
      `Segment file "${normalizedRelative}" does not match expected segment #${expectedSegment}.`,
    );
  }
  const filePath = resolveSafeSegmentPath(sessionDir, normalizedRelative);
  const resolvedSegmentsDir = path.resolve(segmentsDir);
  if (!isPathInsideDir(resolvedSegmentsDir, filePath)) {
    throw new SessionRecoveryError(
      `Segment file "${normalizedRelative}" escapes segments directory "${resolvedSegmentsDir}".`,
    );
  }
  const realSegmentsDir = await assertSegmentsDirInsideSession(sessionDir, segmentsDir);
  let fileLinkStat;
  try {
    fileLinkStat = await lstat(filePath);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      if (requireExists) {
        throw new SessionRecoveryError(`Segment file "${normalizedRelative}" does not exist.`);
      }
      return { normalizedRelative, filePath };
    }
    throw error;
  }
  if (fileLinkStat.isSymbolicLink()) {
    throw new SessionRecoveryError(
      `Segment file "${normalizedRelative}" must not be a symlink.`,
    );
  }
  if (!fileLinkStat.isFile()) {
    throw new SessionRecoveryError(
      `Segment path "${normalizedRelative}" is not a regular file.`,
    );
  }
  const effectiveRealSegmentsDir = realSegmentsDir ?? (await realpath(resolvedSegmentsDir));
  const realFilePath = await realpath(filePath);
  if (!isPathInsideDir(effectiveRealSegmentsDir, realFilePath)) {
    throw new SessionRecoveryError(
      `Segment file "${normalizedRelative}" resolves outside segments directory via symlink.`,
    );
  }
  return { normalizedRelative, filePath };
}

function parseStoredServerSource(raw: unknown): ServerToolSourceRef | null {
  if (!isPlainObject(raw) || typeof raw["url"] !== "string") return null;
  if (raw["title"] !== undefined && typeof raw["title"] !== "string") return null;
  if (raw["pageAge"] !== undefined && typeof raw["pageAge"] !== "string") return null;
  if (raw["snippet"] !== undefined && typeof raw["snippet"] !== "string") return null;
  return {
    url: raw["url"],
    ...(typeof raw["title"] === "string" ? { title: raw["title"] } : {}),
    ...(typeof raw["pageAge"] === "string" ? { pageAge: raw["pageAge"] } : {}),
    ...(typeof raw["snippet"] === "string" ? { snippet: raw["snippet"] } : {}),
  };
}

function parseStoredServerActivity(raw: unknown): ServerToolActivity | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw["id"] !== "string") return null;
  if (!isValidServerToolKind(raw["tool"]) || !isValidServerToolPhase(raw["phase"])) return null;
  if (raw["query"] !== undefined && typeof raw["query"] !== "string") return null;
  if (raw["url"] !== undefined && typeof raw["url"] !== "string") return null;
  if (
    raw["resultCount"] !== undefined &&
    (typeof raw["resultCount"] !== "number" ||
      !Number.isInteger(raw["resultCount"]) ||
      raw["resultCount"] < 0)
  ) {
    return null;
  }
  if (raw["error"] !== undefined && typeof raw["error"] !== "string") return null;
  let sources: ServerToolSourceRef[] | undefined;
  if (raw["sources"] !== undefined) {
    if (!Array.isArray(raw["sources"])) return null;
    sources = [];
    for (const entry of raw["sources"]) {
      const parsedSource = parseStoredServerSource(entry);
      if (parsedSource) {
        sources.push(parsedSource);
      }
    }
  }
  return sanitizeServerToolActivity({
    id: raw["id"],
    tool: raw["tool"],
    phase: raw["phase"],
    ...(typeof raw["query"] === "string" ? { query: raw["query"] } : {}),
    ...(typeof raw["url"] === "string" ? { url: raw["url"] } : {}),
    ...(typeof raw["resultCount"] === "number" ? { resultCount: raw["resultCount"] } : {}),
    ...(sources && sources.length > 0 ? { sources } : {}),
    ...(typeof raw["error"] === "string" ? { error: raw["error"] } : {}),
  });
}

function normalizeAssistantServerActivities(rawEvent: SessionEvent): {
  readonly event: SessionEvent;
  readonly warningReason?: string;
} {
  if (rawEvent.type !== "assistant_message") {
    return { event: rawEvent };
  }
  const rawList: unknown = rawEvent.serverActivities;
  if (rawList === undefined) {
    return { event: rawEvent };
  }
  if (!Array.isArray(rawList)) {
    const { serverActivities: _dropped, ...rest } = rawEvent;
    return {
      event: rest,
      warningReason: "Dropped malformed assistant_message.serverActivities field.",
    };
  }
  const valid: ServerToolActivity[] = [];
  let droppedCount = 0;
  for (const item of rawList) {
    if (valid.length >= MAX_SERVER_ACTIVITIES_PER_TURN) {
      droppedCount += 1;
      continue;
    }
    const parsedItem = parseStoredServerActivity(item);
    if (!parsedItem) {
      droppedCount += 1;
      continue;
    }
    valid.push(parsedItem);
  }
  if (droppedCount === 0 && valid.length === rawList.length) {
    return {
      event: {
        ...rawEvent,
        ...(valid.length > 0 ? { serverActivities: valid } : {}),
      },
    };
  }
  const { serverActivities: _dropped, ...rest } = rawEvent;
  return {
    event: {
      ...rest,
      ...(valid.length > 0 ? { serverActivities: valid } : {}),
    },
    warningReason: `Dropped ${droppedCount} malformed or excess assistant_message.serverActivities item(s).`,
  };
}

function cloneServerActivities(
  activities: readonly ServerToolActivity[],
): readonly ServerToolActivity[] {
  return activities.map((act) => ({
    ...act,
    ...(act.sources !== undefined
      ? { sources: act.sources.map((src) => ({ ...src })) }
      : {}),
  }));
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
        ...(ev.origin !== undefined ? { origin: ev.origin } : {}),
        ...(ev.attachedTriggers !== undefined
          ? { attachedTriggers: ev.attachedTriggers.map((sig) => ({ ...sig })) }
          : {}),
        ...(ev.turnMetaLines !== undefined ? { turnMetaLines: [...ev.turnMetaLines] } : {}),
        ...(ev.pluginTurnMetaCleared !== undefined
          ? { pluginTurnMetaCleared: ev.pluginTurnMetaCleared }
          : {}),
        ...(ev.images !== undefined ? { images: ev.images.map((img) => ({ ...img })) } : {}),
        ...(ev.attachedPaths !== undefined ? { attachedPaths: [...ev.attachedPaths] } : {}),
      };
    case "assistant_message":
      return {
        type: "assistant_message",
        content: ev.content,
        ...(ev.reasoning !== undefined ? { reasoning: ev.reasoning } : {}),
        ...(ev.providerReasoning !== undefined
          ? {
              providerReasoning: {
                protocol: ev.providerReasoning.protocol,
                modelId: ev.providerReasoning.modelId,
                endpointDigest: ev.providerReasoning.endpointDigest,
                blocks: ev.providerReasoning.blocks.map((block) => ({ ...block })),
              },
            }
          : {}),
        ...(ev.serverActivities !== undefined && ev.serverActivities.length > 0
          ? { serverActivities: cloneServerActivities(ev.serverActivities) }
          : {}),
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

interface LockFileRecord {
  readonly version: 1;
  readonly pid: number;
  readonly instanceId: string;
  readonly acquiredAt: string;
}

function parseLockRecord(raw: string): LockFileRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (
    parsed["version"] !== 1 ||
    typeof parsed["pid"] !== "number" ||
    typeof parsed["instanceId"] !== "string" ||
    typeof parsed["acquiredAt"] !== "string"
  ) {
    return null;
  }
  return {
    version: 1,
    pid: parsed["pid"],
    instanceId: parsed["instanceId"],
    acquiredAt: parsed["acquiredAt"],
  };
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
    readonly firstNonEmptyLineCorrupt: boolean;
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
          firstNonEmptyLineCorrupt: false,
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
    let seenFirstNonEmpty = false;
    let firstNonEmptyLineCorrupt = false;

    for (let i = 0; i < lines.length; i++) {
      const trimmed = (lines[i] ?? "").trim();
      if (trimmed.length === 0) continue;

      const isFirstNonEmpty = !seenFirstNonEmpty;
      seenFirstNonEmpty = true;
      const isTrailingLine = i === lastNonEmptyIndex;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        if (isFirstNonEmpty) firstNonEmptyLineCorrupt = true;
        warnings.push({
          line: i + 1,
          isTrailingLine,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      if (!isSessionEvent(parsed)) {
        if (isFirstNonEmpty) firstNonEmptyLineCorrupt = true;
        warnings.push({
          line: i + 1,
          isTrailingLine,
          reason: "Invalid SessionEvent envelope or payload.",
        });
        continue;
      }

      const normalized = normalizeAssistantServerActivities(parsed);
      if (normalized.warningReason) {
        warnings.push({
          line: i + 1,
          isTrailingLine: false,
          reason: normalized.warningReason,
        });
      }
      events.push(normalized.event);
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
      firstNonEmptyLineCorrupt,
    };
  }

  invalidateCursor(): void {
    this.cursorSynced = false;
  }

  async loadDetailed(): Promise<{
    readonly result: SessionLoadResult;
    readonly firstNonEmptyLineCorrupt: boolean;
  }> {
    const snapshot = await this.readSnapshot();
    if (!this.cursorSynced) {
      this.seq = snapshot.maxSeq;
      this.lastId = snapshot.lastId;
      this.needsLeadingNewline = snapshot.needsLeadingNewline;
      this.cursorSynced = true;
    }
    return {
      result: snapshot.result,
      firstNonEmptyLineCorrupt: snapshot.firstNonEmptyLineCorrupt,
    };
  }

  async load(): Promise<SessionLoadResult> {
    const detailed = await this.loadDetailed();
    return detailed.result;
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

  private async writeEventsLocked(events: readonly SessionEvent[]): Promise<void> {
    const prefix = this.needsLeadingNewline ? "\n" : "";
    const chunk = events.map((event) => `${JSON.stringify(event)}\n`).join("");
    try {
      await appendFile(this.filePath, `${prefix}${chunk}`, "utf8");
    } catch (error) {
      this.cursorSynced = false;
      throw error;
    }
    const last = events[events.length - 1];
    if (last) {
      this.seq = last.seq;
      this.lastId = last.id;
    }
    this.needsLeadingNewline = false;
  }

  append<TPayload extends SessionEventPayload>(
    payload: TPayload,
    options?: AppendEventOptions,
  ): Promise<EventEnvelope & TPayload> {
    return this.enqueueWrite(async () => {
      const ts = options?.ts ?? this.now().toISOString();
      if (ts.trim().length === 0) {
        throw new Error("Event timestamp must be a non-empty string.");
      }
      const event: EventEnvelope & TPayload = {
        ...payload,
        id: crypto.randomUUID(),
        seq: this.seq + 1,
        parentId: this.lastId,
        ts,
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

    const sanitizedServerActivities =
      turn.serverActivities && turn.serverActivities.length > 0
        ? turn.serverActivities
            .slice(0, MAX_SERVER_ACTIVITIES_PER_TURN)
            .map((item) => sanitizeServerToolActivity(item))
            .filter((item): item is ServerToolActivity => item !== null)
        : [];

    const payloads: SessionEventPayload[] = [
      {
        type: "assistant_message",
        content: turn.assistantText,
        ...(turn.reasoningText.length > 0 ? { reasoning: turn.reasoningText } : {}),
        ...(turn.providerReasoning !== undefined
          ? { providerReasoning: turn.providerReasoning }
          : {}),
        ...(sanitizedServerActivities.length > 0
          ? { serverActivities: sanitizedServerActivities }
          : {}),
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

interface InspectedCommittedChain {
  readonly segments: readonly SessionSegmentEvents[];
  readonly activeSegment: number;
  readonly activeRelativeFile: string;
  readonly activeFilePath: string;
  readonly activeResult: SessionLoadResult;
  readonly pointerExists: boolean;
  readonly pointerCorrupt: boolean;
  readonly rolledForward: boolean;
  readonly needsPointerRepair: boolean;
  readonly warnings: readonly string[];
}

export class SegmentedSessionStore {
  readonly sessionDir: string;
  readonly pointerPath: string;
  readonly segmentsDir: string;
  readonly blobDir: string;
  readonly lockPath: string;
  private readonly now: () => Date;
  private readonly instanceId = crypto.randomUUID();
  private lockHeld = false;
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
    this.lockPath = path.join(this.sessionDir, ".host.lock");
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

  isLockHeld(): boolean {
    return this.lockHeld;
  }

  private setActivePointer(segment: number, relativeFile: string, persisted: boolean): void {
    const normalized = normalizeRelativeSegmentFile(relativeFile);
    const filePath = resolveSafeSegmentPath(this.sessionDir, normalized);
    if (
      this.activeSegment === segment &&
      this.activeRelativeFile === normalized &&
      this.activeStore.filePath === filePath
    ) {
      this.pointerPersisted = persisted;
      return;
    }
    this.activeSegment = segment;
    this.activeRelativeFile = normalized;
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

  private async acquireLockLocked(): Promise<void> {
    if (this.lockHeld) return;
    await ensureDir(this.sessionDir);
    const record: LockFileRecord = {
      version: 1,
      pid: process.pid,
      instanceId: this.instanceId,
      acquiredAt: this.now().toISOString(),
    };
    try {
      const handle = await open(this.lockPath, "wx");
      try {
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
        await handle.close();
      } catch (initError) {
        await handle.close().catch(() => {});
        await unlink(this.lockPath).catch(() => {});
        throw initError;
      }
      this.lockHeld = true;
    } catch (error) {
      if (isErrnoException(error) && error.code === "EEXIST") {
        let detail = "";
        try {
          const raw = await readFile(this.lockPath, "utf8");
          const existing = parseLockRecord(raw);
          if (existing) {
            detail = ` (held by pid=${existing.pid}, instance=${existing.instanceId}, acquiredAt=${existing.acquiredAt})`;
          }
        } catch {
          detail = "";
        }
        throw new SessionLockError(
          `Session directory "${this.sessionDir}" is locked by "${this.lockPath}"${detail}. Stop the active writer or manually remove a stale lock file after confirming no writer is running.`,
          error,
        );
      }
      throw new SessionLockError(
        `Failed to acquire session lock "${this.lockPath}": ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  acquireLock(): Promise<void> {
    return this.enqueue(() => this.acquireLockLocked());
  }

  releaseLock(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.lockHeld) return;
      try {
        const raw = await readFile(this.lockPath, "utf8");
        const existing = parseLockRecord(raw);
        if (existing && existing.instanceId === this.instanceId) {
          await unlink(this.lockPath);
        }
      } catch (error) {
        if (!isErrnoException(error) || error.code !== "ENOENT") {
          throw error;
        }
      } finally {
        this.lockHeld = false;
        this.pointerSynced = false;
        this.pointerPersisted = false;
        this.activeStore.invalidateCursor();
      }
    });
  }

  private async readPointerFile(): Promise<{
    readonly exists: boolean;
    readonly corrupt: boolean;
    readonly pointer: SessionPointer | null;
  }> {
    let raw: string;
    try {
      raw = await readFile(this.pointerPath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return { exists: false, corrupt: false, pointer: null };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch {
      return { exists: true, corrupt: true, pointer: null };
    }
    if (!isSessionPointer(parsed)) {
      return { exists: true, corrupt: true, pointer: null };
    }
    return { exists: true, corrupt: false, pointer: parsed };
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

  private async inspectCommittedChain(): Promise<InspectedCommittedChain> {
    await assertSegmentsDirInsideSession(this.sessionDir, this.segmentsDir);
    const pointerRead = await this.readPointerFile();
    const scanned = await this.scanSegmentFiles();
    const warnings: string[] = [];

    if (pointerRead.corrupt) {
      warnings.push(`Corrupt session pointer "${this.pointerPath}" will be ignored.`);
    }

    if (scanned.length === 0) {
      if (pointerRead.pointer) {
        if (pointerRead.pointer.activeSegment !== 1) {
          throw new SessionRecoveryError(
            `Session pointer targets segment #${pointerRead.pointer.activeSegment} ("${pointerRead.pointer.activeFile}"), but no segment files exist.`,
          );
        }
        const { normalizedRelative, filePath } = await resolveCanonicalSegmentFile(
          this.sessionDir,
          this.segmentsDir,
          pointerRead.pointer.activeFile,
          1,
          false,
        );
        return {
          segments: [],
          activeSegment: 1,
          activeRelativeFile: normalizedRelative,
          activeFilePath: filePath,
          activeResult: { events: [], warnings: [] },
          pointerExists: true,
          pointerCorrupt: false,
          rolledForward: false,
          needsPointerRepair: false,
          warnings,
        };
      }
      const initialRelative =
        this.activeSegment === 1
          ? this.activeRelativeFile
          : formatSegmentRelativeFile(1, this.now());
      return {
        segments: [],
        activeSegment: 1,
        activeRelativeFile: initialRelative,
        activeFilePath: resolveSafeSegmentPath(this.sessionDir, initialRelative),
        activeResult: { events: [], warnings: [] },
        pointerExists: pointerRead.exists,
        pointerCorrupt: pointerRead.corrupt,
        rolledForward: false,
        needsPointerRepair: pointerRead.corrupt,
        warnings,
      };
    }

    const roots = scanned.filter((item) => item.segment === 1);
    if (roots.length === 0) {
      throw new SessionRecoveryError(
        `Session directory "${this.sessionDir}" has segment files without root segment #1.`,
      );
    }
    if (roots.length > 1) {
      const files = roots.map((r) => r.relativeFile).join(", ");
      throw new SessionRecoveryError(
        `Ambiguous root segment #1 files in "${this.sessionDir}": ${files}.`,
      );
    }

    const root = roots[0];
    if (!root) {
      throw new SessionRecoveryError("Unexpected empty root segment list.");
    }

    const committed: SessionSegmentEvents[] = [];
    const committedFiles = new Set<string>();
    let currentInfo: SessionSegmentInfo = root;
    let preloadedLoaded: SessionLoadResult | null = null;

    while (true) {
      if (committedFiles.has(currentInfo.relativeFile)) {
        throw new SessionRecoveryError(
          `Cycle detected in segment seal chain at "${currentInfo.relativeFile}".`,
        );
      }
      let loaded: SessionLoadResult;
      if (preloadedLoaded !== null) {
        loaded = preloadedLoaded;
        preloadedLoaded = null;
      } else {
        await resolveCanonicalSegmentFile(
          this.sessionDir,
          this.segmentsDir,
          currentInfo.relativeFile,
          currentInfo.segment,
          true,
        );
        const store =
          currentInfo.relativeFile === this.activeRelativeFile
            ? this.activeStore
            : new JsonlSessionStore(currentInfo.filePath, this.now, this.sessionDir);
        loaded = await store.load();
      }

      for (const warn of loaded.warnings) {
        if (!warn.isTrailingLine) {
          warnings.push(
            `Corrupt middle line ${warn.line} in "${currentInfo.relativeFile}": ${warn.reason}`,
          );
        }
      }

      const sealedIndices: number[] = [];
      for (let i = 0; i < loaded.events.length; i++) {
        if (loaded.events[i]?.type === "segment_sealed") {
          sealedIndices.push(i);
        }
      }

      if (sealedIndices.length > 1) {
        throw new SessionRecoveryError(
          `Segment #${currentInfo.segment} ("${currentInfo.relativeFile}") contains multiple segment_sealed records.`,
        );
      }

      const sealedIdx = sealedIndices[0];
      if (sealedIdx === undefined) {
        committedFiles.add(currentInfo.relativeFile);
        committed.push({
          segment: currentInfo.segment,
          relativeFile: currentInfo.relativeFile,
          filePath: currentInfo.filePath,
          sealed: false,
          events: loaded.events,
          warnings: loaded.warnings,
        });
        break;
      }

      if (sealedIdx !== loaded.events.length - 1) {
        throw new SessionRecoveryError(
          `Segment #${currentInfo.segment} ("${currentInfo.relativeFile}") has events after segment_sealed.`,
        );
      }

      const sealedEvent = loaded.events[sealedIdx];
      if (!sealedEvent || sealedEvent.type !== "segment_sealed") {
        throw new SessionRecoveryError(
          `Invalid segment_sealed record in "${currentInfo.relativeFile}".`,
        );
      }

      if (sealedEvent.segment !== currentInfo.segment) {
        throw new SessionRecoveryError(
          `Segment #${currentInfo.segment} ("${currentInfo.relativeFile}") has mismatched segment_sealed.segment=${sealedEvent.segment}.`,
        );
      }
      if (sealedEvent.nextSegment !== currentInfo.segment + 1) {
        throw new SessionRecoveryError(
          `Segment #${currentInfo.segment} ("${currentInfo.relativeFile}") seals into non-consecutive segment #${sealedEvent.nextSegment}.`,
        );
      }

      const { normalizedRelative: nextRelative, filePath: nextFilePath } =
        await resolveCanonicalSegmentFile(
          this.sessionDir,
          this.segmentsDir,
          sealedEvent.nextFile,
          sealedEvent.nextSegment,
          true,
        );

      const nextStore =
        nextRelative === this.activeRelativeFile
          ? this.activeStore
          : new JsonlSessionStore(nextFilePath, this.now, this.sessionDir);
      const nextDetailed = await nextStore.loadDetailed();
      const firstNextEvent = nextDetailed.result.events[0];
      if (
        nextDetailed.firstNonEmptyLineCorrupt ||
        !firstNextEvent ||
        firstNextEvent.type !== "segment_started" ||
        firstNextEvent.segment !== sealedEvent.nextSegment ||
        firstNextEvent.prevSegment !== currentInfo.segment ||
        normalizeRelativeSegmentFile(firstNextEvent.prevFile) !== currentInfo.relativeFile ||
        firstNextEvent.coveredUpToSeq !== sealedEvent.coveredUpToSeq ||
        firstNextEvent.handoffSummary !== sealedEvent.handoffSummary ||
        firstNextEvent.compactionModel !== sealedEvent.compactionModel
      ) {
        throw new SessionRecoveryError(
          `Segment #${sealedEvent.nextSegment} ("${nextRelative}") fails back-link verification against "${currentInfo.relativeFile}".`,
        );
      }

      committedFiles.add(currentInfo.relativeFile);
      committed.push({
        segment: currentInfo.segment,
        relativeFile: currentInfo.relativeFile,
        filePath: currentInfo.filePath,
        sealed: true,
        events: loaded.events,
        warnings: loaded.warnings,
      });

      preloadedLoaded = nextDetailed.result;
      currentInfo = {
        segment: sealedEvent.nextSegment,
        relativeFile: nextRelative,
        filePath: nextFilePath,
      };
    }

    for (const fileInfo of scanned) {
      if (!committedFiles.has(fileInfo.relativeFile)) {
        warnings.push(
          `Uncommitted orphan candidate segment file "${fileInfo.relativeFile}" was ignored.`,
        );
      }
    }

    const tail = committed[committed.length - 1];
    if (!tail) {
      throw new SessionRecoveryError("Committed segment chain unexpectedly empty.");
    }

    let rolledForward = false;
    let needsPointerRepair = false;

    if (!pointerRead.exists || pointerRead.corrupt || !pointerRead.pointer) {
      needsPointerRepair = true;
    } else {
      const pointerFile = normalizeRelativeSegmentFile(pointerRead.pointer.activeFile);
      const matched = committed.find(
        (seg) =>
          seg.segment === pointerRead.pointer?.activeSegment && seg.relativeFile === pointerFile,
      );
      if (!matched) {
        throw new SessionRecoveryError(
          `Session pointer "${this.pointerPath}" targets uncommitted or mismatched segment #${pointerRead.pointer.activeSegment} ("${pointerFile}").`,
        );
      }
      if (matched.segment < tail.segment) {
        rolledForward = true;
        needsPointerRepair = true;
      }
    }

    return {
      segments: committed,
      activeSegment: tail.segment,
      activeRelativeFile: tail.relativeFile,
      activeFilePath: tail.filePath,
      activeResult: { events: tail.events, warnings: tail.warnings },
      pointerExists: pointerRead.exists,
      pointerCorrupt: pointerRead.corrupt,
      rolledForward,
      needsPointerRepair,
      warnings,
    };
  }

  private async recoverLocked(): Promise<{
    readonly chain: InspectedCommittedChain;
    readonly recoveredPointer: boolean;
  }> {
    this.activeStore.invalidateCursor();
    const chain = await this.inspectCommittedChain();
    this.setActivePointer(
      chain.activeSegment,
      chain.activeRelativeFile,
      chain.pointerExists && !chain.needsPointerRepair,
    );
    this.activeStore.invalidateCursor();
    this.pointerSynced = true;

    let recoveredPointer = false;
    if (chain.segments.length > 0 && chain.needsPointerRepair) {
      await this.persistPointerLocked();
      recoveredPointer = true;
    }
    return { chain, recoveredPointer };
  }

  openAndRecover(): Promise<SessionRecoveryReport> {
    return this.enqueue(async () => {
      await this.acquireLockLocked();
      const { chain, recoveredPointer } = await this.recoverLocked();
      return {
        activeSegment: chain.activeSegment,
        activeFile: chain.activeRelativeFile,
        rolledForward: chain.rolledForward,
        recoveredPointer,
        warnings: chain.warnings,
      };
    });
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
    return this.enqueue(async () => {
      const chain = await this.inspectCommittedChain();
      this.setActivePointer(
        chain.activeSegment,
        chain.activeRelativeFile,
        chain.pointerExists && !chain.needsPointerRepair,
      );
      return chain.activeResult;
    });
  }

  async loadAll(): Promise<readonly SessionEvent[]> {
    const result = await this.loadActive();
    return result.events;
  }

  loadAllSegments(options?: ReadSegmentsOptions): Promise<readonly SessionSegmentEvents[]> {
    return this.enqueue(async () => {
      const chain = await this.inspectCommittedChain();
      this.setActivePointer(
        chain.activeSegment,
        chain.activeRelativeFile,
        chain.pointerExists && !chain.needsPointerRepair,
      );
      let filtered = chain.segments;
      if (options?.sealedOnly === true) {
        filtered = filtered.filter((seg) => seg.sealed);
      }
      if (options?.afterSegment !== undefined) {
        const after = options.afterSegment;
        filtered = filtered.filter((seg) => seg.segment > after);
      }
      if (options?.limit !== undefined) {
        if (!Number.isInteger(options.limit) || options.limit < 1) {
          throw new Error(`Invalid readSegments limit: ${options.limit}.`);
        }
        filtered = filtered.slice(0, options.limit);
      }
      return filtered;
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

  private async ensureReadyForWriteLocked(): Promise<void> {
    await this.acquireLockLocked();
    if (!this.pointerSynced) {
      await this.recoverLocked();
    }
  }

  append<TPayload extends SessionEventPayload>(
    payload: TPayload,
    options?: AppendEventOptions,
  ): Promise<EventEnvelope & TPayload> {
    return this.enqueue(async () => {
      await this.ensureReadyForWriteLocked();
      const event = await this.activeStore.append(payload, options);
      if (!this.pointerPersisted) {
        await this.persistPointerLocked();
      }
      return event;
    });
  }

  appendBatch(payloads: readonly SessionEventPayload[]): Promise<readonly SessionEvent[]> {
    if (payloads.length === 0) return Promise.resolve([]);
    return this.enqueue(async () => {
      await this.ensureReadyForWriteLocked();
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
      await this.ensureReadyForWriteLocked();
      const written = await this.activeStore.appendTurn(turn, options);
      if (!this.pointerPersisted) {
        await this.persistPointerLocked();
      }
      return written;
    });
  }

  rotateSegment(params: RotateSegmentParams): Promise<RotateSegmentResult> {
    return this.enqueue(async () => {
      await this.ensureReadyForWriteLocked();

      const previousSegment = this.activeSegment;
      const previousFile = this.activeRelativeFile;
      const previousFilePath = this.activeStore.filePath;
      const nextSegment = previousSegment + 1;
      const nextFile = formatSegmentRelativeFile(nextSegment, this.now());
      const nextFilePath = resolveSafeSegmentPath(this.sessionDir, nextFile);

      if (existsSync(nextFilePath)) {
        throw new SessionRecoveryError(
          `Refusing to overwrite existing candidate segment file "${nextFile}".`,
        );
      }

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
        this.pointerSynced = false;
        this.activeStore.invalidateCursor();
        let confirmedUnsealed = false;
        try {
          const verifyStore = new JsonlSessionStore(previousFilePath, this.now, this.sessionDir);
          const verifyLoad = await verifyStore.load();
          const hasMatchingSeal = verifyLoad.events.some(
            (ev) =>
              ev.type === "segment_sealed" &&
              ev.segment === previousSegment &&
              ev.nextSegment === nextSegment &&
              normalizeRelativeSegmentFile(ev.nextFile) === nextFile,
          );
          if (!hasMatchingSeal && verifyLoad.warnings.length === 0) {
            confirmedUnsealed = true;
          }
        } catch {
          confirmedUnsealed = false;
        }
        if (confirmedUnsealed) {
          await unlink(nextFilePath).catch(() => {});
        }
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
