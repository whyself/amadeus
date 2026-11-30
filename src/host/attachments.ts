import { open, readlink } from "node:fs/promises";
import path from "node:path";
import { estimateTokens } from "../context/tokens.ts";
import { parseToolArguments } from "../core/stream-accumulator.ts";
import type { ImageInput } from "../core/types.ts";
import {
  assertValidByteLimit,
  DEFAULT_MAX_IMAGE_BYTES,
  detectImageMediaType,
  validateImageBytes,
} from "../runtime/image-validation.ts";
import { evaluatePathAccess } from "../runtime/path-policy.ts";
import type { PathPolicyConfig } from "../runtime/types.ts";
import { persistImageBlob } from "../session/store.ts";
import type { ImageRef, SessionEvent, SessionSegmentEvents } from "../session/types.ts";
import type { RecentFileCandidate, UserAttachment } from "./types.ts";
import type {
  WinAttachmentWorkerRequest,
  WinAttachmentWorkerResponse,
} from "./win-attachment-worker.ts";

export const DEFAULT_MAX_INLINE_ATTACHMENT_BYTES = 32 * 1024;
export const DEFAULT_MAX_INLINE_ATTACHMENT_TOKENS = 2_000;
export const DEFAULT_MAX_ATTACHMENTS_PER_TURN = 16;
export const DEFAULT_MAX_TOTAL_INLINE_ATTACHMENT_BYTES = 128 * 1024;
export const DEFAULT_MAX_TOTAL_INLINE_ATTACHMENT_TOKENS = 8_000;
export const DEFAULT_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;

const PATH_ARG_KEYS = ["path", "source", "destination"] as const;

export interface OpenAttachmentOptions {
  readonly maxBytes?: number;
  readonly pathPolicy?: PathPolicyConfig;
  readonly signal?: AbortSignal;
}

export interface OpenedAttachmentHandle {
  readonly finalPath: string | null;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly size: number;
  readWithLimit(maxBytes: number): Promise<Buffer>;
  close(): Promise<void>;
}

export interface AttachmentFileOpener {
  readonly verifiesPathPolicy?: boolean;
  open(filePath: string, options?: OpenAttachmentOptions): Promise<OpenedAttachmentHandle>;
  close?(): Promise<void>;
}

export interface PlatformAttachmentOpenerOptions {
  readonly shutdownTimeoutMs?: number;
  readonly workerScriptUrl?: string;
}

function normalizePathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function assertValidCountLimit(limit: number, label: string): void {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`Invalid ${label}: expected positive integer, got ${limit}.`);
  }
}

interface PendingWorkerEntry {
  readonly cancelFlag: Int32Array | null;
  readonly settleCaller: (res: WinAttachmentWorkerResponse) => void;
  readonly rejectCaller: (err: Error) => void;
  readonly resolveCleanup: () => void;
  callerSettled: boolean;
}

function unrefWorker(instance: Worker): void {
  const fn: unknown = Reflect.get(instance, "unref");
  if (typeof fn === "function") {
    Reflect.apply(fn, instance, []);
  }
}

export function resolveAttachmentWorkerUrl(moduleUrl: string = import.meta.url): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(moduleUrl);
  } catch {
    decoded = moduleUrl;
  }
  const winMatch = /^(file:\/\/\/B:\/~BUN\/root\/)/i.exec(decoded);
  if (winMatch?.[1]) {
    return new URL("src/host/win-attachment-worker.js", winMatch[1]).href;
  }
  const unixMatch = /^(file:\/\/\/\$bunfs\/root\/)/.exec(decoded);
  if (unixMatch?.[1]) {
    return new URL("src/host/win-attachment-worker.js", unixMatch[1]).href;
  }
  return new URL("./win-attachment-worker.ts", moduleUrl).href;
}

function createWindowsWorkerAttachmentOpener(
  options?: PlatformAttachmentOpenerOptions,
): AttachmentFileOpener {
  const shutdownTimeoutMs = options?.shutdownTimeoutMs ?? 2_000;
  const workerScriptUrl = options?.workerScriptUrl ?? resolveAttachmentWorkerUrl();
  let worker: Worker | null = null;
  let workerErrorMessage: string | null = null;
  let nextId = 1;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  const pending = new Map<number, PendingWorkerEntry>();
  const inflightCleanups = new Set<Promise<void>>();

  const rejectAllPending = (reason: string, excludeId?: number): void => {
    for (const [id, entry] of pending) {
      if (excludeId !== undefined && id === excludeId) continue;
      pending.delete(id);
      if (entry.cancelFlag) {
        Atomics.store(entry.cancelFlag, 0, 1);
      }
      if (!entry.callerSettled) {
        entry.callerSettled = true;
        entry.rejectCaller(new Error(reason));
      }
      entry.resolveCleanup();
    }
  };

  const terminateWorker = (reason: string, target?: Worker): void => {
    const current = target ?? worker;
    if (worker === current) {
      worker = null;
    }
    rejectAllPending(reason);
    if (current) {
      try {
        current.terminate();
      } catch {
        void 0;
      }
      unrefWorker(current);
    }
  };

  const ensureWorker = (): Worker => {
    if (closed) {
      throw new Error("Attachment opener has been closed.");
    }
    if (worker) return worker;
    workerErrorMessage = null;
    const instance = new Worker(workerScriptUrl);
    instance.onmessage = (event: MessageEvent<WinAttachmentWorkerResponse>) => {
      const msg = event.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      entry.resolveCleanup();
      if (!entry.callerSettled) {
        entry.callerSettled = true;
        entry.settleCaller(msg);
      }
    };
    instance.onerror = (event: ErrorEvent) => {
      workerErrorMessage = event.message || "Windows attachment worker failed.";
      terminateWorker(workerErrorMessage, instance);
    };
    worker = instance;
    return instance;
  };

  const sendRequest = (
    req: WinAttachmentWorkerRequest,
    cancelFlag: Int32Array | null,
    signal?: AbortSignal,
  ): Promise<WinAttachmentWorkerResponse> => {
    if (signal?.aborted) {
      if (cancelFlag) {
        Atomics.store(cancelFlag, 0, 1);
      }
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    const instance = ensureWorker();

    let resolveCleanup!: () => void;
    const cleanupPromise = new Promise<void>((resolve) => {
      resolveCleanup = resolve;
    });
    inflightCleanups.add(cleanupPromise);
    void cleanupPromise.finally(() => {
      inflightCleanups.delete(cleanupPromise);
    });

    return new Promise<WinAttachmentWorkerResponse>((resolve, reject) => {
      const onAbort = (): void => {
        if (cancelFlag) {
          Atomics.store(cancelFlag, 0, 1);
        }
        const entry = pending.get(req.id);
        if (entry && !entry.callerSettled) {
          entry.callerSettled = true;
          reject(new DOMException("Aborted", "AbortError"));
        }
      };

      const entry: PendingWorkerEntry = {
        cancelFlag,
        settleCaller: (res) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(res);
        },
        rejectCaller: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        resolveCleanup,
        callerSettled: false,
      };
      pending.set(req.id, entry);
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        instance.postMessage(req);
      } catch (postError) {
        signal?.removeEventListener("abort", onAbort);
        pending.delete(req.id);
        entry.callerSettled = true;
        resolveCleanup();
        reject(postError instanceof Error ? postError : new Error(String(postError)));
      }
    });
  };

  return {
    verifiesPathPolicy: true,

    async open(filePath: string, options?: OpenAttachmentOptions): Promise<OpenedAttachmentHandle> {
      if (options?.maxBytes !== undefined) {
        assertValidByteLimit(options.maxBytes, "maxBytes");
      }
      const reqId = nextId++;
      const cancelBuffer = new SharedArrayBuffer(4);
      const cancelFlag = new Int32Array(cancelBuffer);
      const res = await sendRequest(
        {
          type: "open",
          id: reqId,
          filePath,
          ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
          ...(options?.pathPolicy ? { pathPolicy: options.pathPolicy } : {}),
          cancelBuffer,
        },
        cancelFlag,
        options?.signal,
      );
      if (res.type === "aborted") {
        throw new DOMException("Aborted", "AbortError");
      }
      if (res.type === "error") {
        throw new Error(res.message);
      }
      if (res.type !== "opened") {
        throw new Error("Unexpected response from Windows attachment worker.");
      }

      const preloadedBytes = res.bytes ? Buffer.from(res.bytes) : null;
      const exceededOnOpen = res.exceedsLimit;
      const reportedSize = res.size;

      return {
        finalPath: res.finalPath,
        isFile: res.isFile,
        isDirectory: res.isDirectory,
        size: reportedSize,
        readWithLimit(maxBytes: number): Promise<Buffer> {
          assertValidByteLimit(maxBytes, "maxBytes");
          if (exceededOnOpen || reportedSize > maxBytes) {
            return Promise.reject(
              new Error(`File "${filePath}" exceeds max size limit (${maxBytes} bytes).`),
            );
          }
          if (preloadedBytes !== null) {
            if (preloadedBytes.length > maxBytes) {
              return Promise.reject(
                new Error(`File "${filePath}" exceeds max size limit (${maxBytes} bytes).`),
              );
            }
            return Promise.resolve(preloadedBytes);
          }
          return Promise.reject(new Error(`File "${filePath}" was not opened for bounded read.`));
        },
        close(): Promise<void> {
          return Promise.resolve();
        },
      };
    },

    close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;

      const runClose = async (): Promise<void> => {
        for (const entry of pending.values()) {
          if (entry.cancelFlag) {
            Atomics.store(entry.cancelFlag, 0, 1);
          }
        }
        const current = worker;
        if (!current) {
          if (workerErrorMessage !== null) {
            const message = workerErrorMessage;
            workerErrorMessage = null;
            throw new Error(`Windows attachment worker terminated abnormally: ${message}`);
          }
          return;
        }

        const reqId = nextId++;
        let shutdownAcked = false;
        let timedOut = false;

        const shutdownPromise = new Promise<void>((resolve, reject) => {
          const entry: PendingWorkerEntry = {
            cancelFlag: null,
            settleCaller: (res) => {
              if (res.type === "shutdown_ok") {
                shutdownAcked = true;
                if (timedOut) {
                  terminateWorker("Attachment opener closed after timeout.", current);
                }
                resolve();
                return;
              }
              reject(new Error("Windows attachment worker returned unexpected shutdown response."));
            },
            rejectCaller: (err) => {
              reject(err);
            },
            resolveCleanup: () => {},
            callerSettled: false,
          };
          pending.set(reqId, entry);
          try {
            current.postMessage({
              type: "shutdown",
              id: reqId,
            } satisfies WinAttachmentWorkerRequest);
          } catch (postError) {
            pending.delete(reqId);
            entry.callerSettled = true;
            reject(postError instanceof Error ? postError : new Error(String(postError)));
          }
        });

        const allConfirmed = Promise.all([Promise.all([...inflightCleanups]), shutdownPromise]);
        void allConfirmed.catch(() => {});
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            if (worker === current) {
              worker = null;
            }
            const timeoutMessage = `Timed out after ${shutdownTimeoutMs}ms waiting for Windows attachment worker shutdown_ok confirmation.`;
            rejectAllPending(timeoutMessage, reqId);
            unrefWorker(current);
            reject(new Error(timeoutMessage));
          }, shutdownTimeoutMs);
        });

        try {
          await Promise.race([allConfirmed, timeoutPromise]);
        } catch (closeError) {
          if (!timedOut) {
            terminateWorker("Attachment opener shutdown failed.", current);
          }
          throw closeError;
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }

        if (shutdownAcked) {
          terminateWorker("Attachment opener closed.", current);
        }
      };

      closePromise = runClose();
      return closePromise;
    },
  };
}

function createPosixAttachmentOpener(): AttachmentFileOpener {
  return {
    verifiesPathPolicy: false,

    async open(filePath: string, options?: OpenAttachmentOptions): Promise<OpenedAttachmentHandle> {
      if (options?.maxBytes !== undefined) {
        assertValidByteLimit(options.maxBytes, "maxBytes");
      }
      if (options?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const handle = await open(filePath, "r");
      try {
        const info = await handle.stat();
        let finalPath: string | null = null;
        if (process.platform === "linux") {
          try {
            finalPath = await readlink(`/proc/self/fd/${handle.fd}`);
          } catch {
            finalPath = null;
          }
        }
        return {
          finalPath,
          isFile: info.isFile(),
          isDirectory: info.isDirectory(),
          size: info.size,
          async readWithLimit(maxBytes: number): Promise<Buffer> {
            assertValidByteLimit(maxBytes, "maxBytes");
            const chunks: Buffer[] = [];
            let total = 0;
            const chunkSize = Math.min(64 * 1024, Math.max(1, maxBytes + 1));
            while (true) {
              if (options?.signal?.aborted) {
                throw new DOMException("Aborted", "AbortError");
              }
              const remaining = maxBytes + 1 - total;
              const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
              const { bytesRead } = await handle.read(buf, 0, buf.length, null);
              if (bytesRead === 0) break;
              total += bytesRead;
              if (total > maxBytes) {
                throw new Error(`File "${filePath}" exceeds max size limit (${maxBytes} bytes).`);
              }
              chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
            }
            return Buffer.concat(chunks, total);
          },
          close: () => handle.close(),
        };
      } catch (error) {
        await handle.close().catch(() => {});
        throw error;
      }
    },
    close: () => Promise.resolve(),
  };
}

export function createPlatformAttachmentOpener(
  options?: PlatformAttachmentOpenerOptions,
): AttachmentFileOpener {
  return process.platform === "win32"
    ? createWindowsWorkerAttachmentOpener(options)
    : createPosixAttachmentOpener();
}

interface RankedFileCandidate {
  readonly path: string;
  readonly source: "tool" | "attachment";
  readonly lastSeenSeq: number;
  readonly orderRank: number;
}

function scanEventsIntoCandidates(
  events: readonly SessionEvent[],
  skipCarried: boolean,
  startOrderRank: number,
  byKey: Map<string, RankedFileCandidate>,
): number {
  let orderRank = startOrderRank;
  const recordCandidate = (
    rawPath: string,
    source: "tool" | "attachment",
    seq: number,
    rank: number,
  ): void => {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) return;
    const resolved = path.resolve(trimmed);
    const key = normalizePathKey(resolved);
    const prev = byKey.get(key);
    if (!prev || rank >= prev.orderRank) {
      byKey.set(key, { path: resolved, source, lastSeenSeq: seq, orderRank: rank });
    }
  };

  let pendingBatchCalls: Map<
    string,
    Array<{ readonly paths: readonly string[]; readonly seq: number; readonly rank: number }>
  > | null = null;

  for (const ev of events) {
    if (skipCarried && ev.carriedFrom !== undefined) continue;
    orderRank++;
    const currentRank = orderRank;

    if (ev.type === "tool_result") {
      if (pendingBatchCalls) {
        const queue = pendingBatchCalls.get(ev.callId);
        if (queue && queue.length > 0) {
          const matched = queue.shift();
          if (queue.length === 0) {
            pendingBatchCalls.delete(ev.callId);
          }
          if (pendingBatchCalls.size === 0) {
            pendingBatchCalls = null;
          }
          if (matched && !ev.isError) {
            for (const rawPath of matched.paths) {
              recordCandidate(rawPath, "tool", matched.seq, matched.rank);
            }
          }
        }
      }
      continue;
    }

    if (ev.type === "user_message" || ev.type === "assistant_message") {
      pendingBatchCalls = null;
    }

    if (ev.type === "user_message" && ev.attachedPaths) {
      for (const attached of ev.attachedPaths) {
        recordCandidate(attached, "attachment", ev.seq, currentRank);
      }
    } else if (ev.type === "assistant_message" && ev.toolCalls && ev.toolCalls.length > 0) {
      const batch = new Map<
        string,
        Array<{ readonly paths: readonly string[]; readonly seq: number; readonly rank: number }>
      >();
      for (const call of ev.toolCalls) {
        const parsed = parseToolArguments(call.argumentsJson);
        const paths: string[] = [];
        if (parsed.ok) {
          for (const key of PATH_ARG_KEYS) {
            const val = parsed.value[key];
            if (typeof val === "string" && val.trim().length > 0) {
              paths.push(val);
            }
          }
        }
        const list = batch.get(call.id) ?? [];
        list.push({ paths, seq: ev.seq, rank: currentRank });
        batch.set(call.id, list);
      }
      if (batch.size > 0) {
        pendingBatchCalls = batch;
      }
    }
  }

  return orderRank;
}

function finalizeRecentCandidates(
  byKey: Map<string, RankedFileCandidate>,
  pathPolicy: PathPolicyConfig,
  query?: string,
  limit = 20,
): readonly RecentFileCandidate[] {
  const normalizedQuery = query?.trim().toLowerCase() ?? "";
  const safeLimit = Math.max(1, limit);

  return [...byKey.values()]
    .sort((a, b) => b.orderRank - a.orderRank)
    .filter((item) => {
      if (evaluatePathAccess(item.path, "read", pathPolicy).decision !== "allow") {
        return false;
      }
      if (normalizedQuery.length > 0) {
        return item.path.toLowerCase().includes(normalizedQuery);
      }
      return true;
    })
    .slice(0, safeLimit)
    .map((item) => ({
      path: item.path,
      source: item.source,
      lastSeenSeq: item.lastSeenSeq,
    }));
}

export function extractRecentFiles(
  events: readonly SessionEvent[],
  pathPolicy: PathPolicyConfig,
  query?: string,
  limit = 20,
): readonly RecentFileCandidate[] {
  const byKey = new Map<string, RankedFileCandidate>();
  scanEventsIntoCandidates(events, false, 0, byKey);
  return finalizeRecentCandidates(byKey, pathPolicy, query, limit);
}

export function extractRecentFilesFromSegments(
  segments: readonly SessionSegmentEvents[],
  pathPolicy: PathPolicyConfig,
  query?: string,
  limit = 20,
): readonly RecentFileCandidate[] {
  const byKey = new Map<string, RankedFileCandidate>();
  let orderRank = 0;
  for (const seg of segments) {
    orderRank = scanEventsIntoCandidates(seg.events, true, orderRank, byKey);
  }
  return finalizeRecentCandidates(byKey, pathPolicy, query, limit);
}

export interface NormalizeAttachmentsOptions {
  readonly workspaceDir: string;
  readonly sessionDir: string;
  readonly blobDir: string;
  readonly pathPolicy: PathPolicyConfig;
  readonly trustedChannel: boolean;
  readonly maxInlineAttachmentBytes?: number;
  readonly maxInlineAttachmentTokens?: number;
  readonly maxImageBytes?: number;
  readonly maxAttachmentsPerTurn?: number;
  readonly maxTotalInlineAttachmentBytes?: number;
  readonly maxTotalInlineAttachmentTokens?: number;
  readonly maxTotalImageBytes?: number;
  readonly fileOpener?: AttachmentFileOpener;
  readonly signal: AbortSignal;
}

export interface NormalizedAttachmentsResult {
  readonly textBlocks: readonly string[];
  readonly images: readonly ImageRef[];
  readonly attachedPaths: readonly string[];
}

function resolveAttachmentPathPure(
  rawPath: string,
  workspaceDir: string,
  trustedChannel: boolean,
): string {
  if (!trustedChannel) {
    throw new Error("Local file path attachments are restricted to trusted channels.");
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error("Attachment path must not be empty.");
  }
  return path.resolve(workspaceDir, trimmed);
}

function assertAllowedReadPath(resolved: string, pathPolicy: PathPolicyConfig): void {
  const decision = evaluatePathAccess(resolved, "read", pathPolicy);
  if (decision.decision !== "allow") {
    throw new Error(`Attachment path "${resolved}" is not allowed: ${decision.reason}`);
  }
}

function assertVerifiedOpenedHandle(
  handle: OpenedAttachmentHandle,
  requestedPath: string,
  pathPolicy: PathPolicyConfig,
  skipHostPolicyCheck: boolean,
): string {
  if (handle.finalPath === null || handle.finalPath.trim().length === 0) {
    throw new Error(
      `Unable to verify opened file handle target for "${requestedPath}"; refusing fail-closed.`,
    );
  }
  const verifiedPath = path.resolve(handle.finalPath);
  if (!skipHostPolicyCheck) {
    const decision = evaluatePathAccess(verifiedPath, "read", pathPolicy);
    if (decision.decision !== "allow") {
      throw new Error(
        `Opened attachment handle target "${verifiedPath}" is not allowed: ${decision.reason}`,
      );
    }
  }
  return verifiedPath;
}

export async function normalizeAttachments(
  attachments: readonly UserAttachment[],
  options: NormalizeAttachmentsOptions,
): Promise<NormalizedAttachmentsResult> {
  const maxInlineBytes = options.maxInlineAttachmentBytes ?? DEFAULT_MAX_INLINE_ATTACHMENT_BYTES;
  const maxInlineTokens = options.maxInlineAttachmentTokens ?? DEFAULT_MAX_INLINE_ATTACHMENT_TOKENS;
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxAttachmentsPerTurn =
    options.maxAttachmentsPerTurn ?? DEFAULT_MAX_ATTACHMENTS_PER_TURN;
  const maxTotalInlineBytes =
    options.maxTotalInlineAttachmentBytes ?? DEFAULT_MAX_TOTAL_INLINE_ATTACHMENT_BYTES;
  const maxTotalInlineTokens =
    options.maxTotalInlineAttachmentTokens ?? DEFAULT_MAX_TOTAL_INLINE_ATTACHMENT_TOKENS;
  const maxTotalImageBytes =
    options.maxTotalImageBytes ?? DEFAULT_MAX_TOTAL_IMAGE_BYTES;

  assertValidByteLimit(maxInlineBytes, "maxInlineAttachmentBytes");
  assertValidByteLimit(maxImageBytes, "maxImageBytes");
  assertValidCountLimit(maxInlineTokens, "maxInlineAttachmentTokens");
  assertValidCountLimit(maxAttachmentsPerTurn, "maxAttachmentsPerTurn");
  assertValidByteLimit(maxTotalInlineBytes, "maxTotalInlineAttachmentBytes");
  assertValidCountLimit(maxTotalInlineTokens, "maxTotalInlineAttachmentTokens");
  assertValidByteLimit(maxTotalImageBytes, "maxTotalImageBytes");

  if (attachments.length === 0) {
    return { textBlocks: [], images: [], attachedPaths: [] };
  }
  if (attachments.length > maxAttachmentsPerTurn) {
    throw new Error(
      `Too many attachments in one turn (${attachments.length} > ${maxAttachmentsPerTurn}).`,
    );
  }

  const maxBase64Chars = Math.ceil((maxImageBytes * 4) / 3) + 4;
  const maxRawBase64Chars = Math.ceil(maxBase64Chars * 1.5) + 64;
  const ownsOpener = options.fileOpener === undefined;
  const fileOpener = options.fileOpener ?? createPlatformAttachmentOpener();
  const openerVerifiesPolicy = fileOpener.verifiesPathPolicy === true;

  const textBlocks: string[] = [];
  const stagedImages: ImageInput[] = [];
  const attachedPaths: string[] = [];
  let usedInlineBytes = 0;
  let usedInlineTokens = 0;
  let usedImageBytes = 0;

  try {
    for (const att of attachments) {
      if (options.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      switch (att.kind) {
        case "image_data": {
          if (att.image.dataBase64.length > maxRawBase64Chars) {
            throw new Error(
              `Image attachment raw base64 input exceeds limit (${att.image.dataBase64.length} > ${maxRawBase64Chars}).`,
            );
          }
          const cleanBase64 = att.image.dataBase64.replace(/\s+/g, "");
          if (cleanBase64.length === 0) {
            throw new Error("Image attachment dataBase64 must not be empty.");
          }
          if (cleanBase64.length > maxBase64Chars) {
            throw new Error(
              `Image attachment exceeds max encoded length (${cleanBase64.length} > ${maxBase64Chars}).`,
            );
          }
          const remainingImageBytes = maxTotalImageBytes - usedImageBytes;
          if (remainingImageBytes <= 0) {
            throw new Error(
              `Total image attachment bytes exceed per-turn budget (${maxTotalImageBytes} bytes).`,
            );
          }
          const bytes = Buffer.from(cleanBase64, "base64");
          validateImageBytes(bytes, att.image.mediaType, maxImageBytes, "image_data");
          if (bytes.length > remainingImageBytes) {
            throw new Error(
              `Total image attachment bytes exceed per-turn budget (${usedImageBytes + bytes.length} > ${maxTotalImageBytes} bytes).`,
            );
          }
          usedImageBytes += bytes.length;
          stagedImages.push({
            mediaType: att.image.mediaType,
            dataBase64: bytes.toString("base64"),
          });
          break;
        }

        case "image_path": {
          const resolved = resolveAttachmentPathPure(
            att.path,
            options.workspaceDir,
            options.trustedChannel,
          );
          if (!openerVerifiesPolicy) {
            assertAllowedReadPath(resolved, options.pathPolicy);
          }
          const remainingImageBytes = maxTotalImageBytes - usedImageBytes;
          if (remainingImageBytes <= 0) {
            throw new Error(
              `Total image attachment bytes exceed per-turn budget (${maxTotalImageBytes} bytes).`,
            );
          }
          const perFileLimit = Math.min(maxImageBytes, remainingImageBytes);
          const handle = await fileOpener.open(resolved, {
            maxBytes: perFileLimit,
            pathPolicy: options.pathPolicy,
            signal: options.signal,
          });
          try {
            const verifiedPath = assertVerifiedOpenedHandle(
              handle,
              resolved,
              options.pathPolicy,
              openerVerifiesPolicy,
            );
            if (!handle.isFile) {
              throw new Error(`Image attachment path "${verifiedPath}" is not a regular file.`);
            }
            if (handle.size > maxImageBytes) {
              throw new Error(
                `Image "${verifiedPath}" exceeds max image size (${handle.size} > ${maxImageBytes} bytes).`,
              );
            }
            if (handle.size > remainingImageBytes) {
              throw new Error(
                `Total image attachment bytes exceed per-turn budget (${usedImageBytes + handle.size} > ${maxTotalImageBytes} bytes).`,
              );
            }
            const bytes = await handle.readWithLimit(perFileLimit);
            const mediaType = detectImageMediaType(bytes, verifiedPath);
            usedImageBytes += bytes.length;
            stagedImages.push({
              mediaType,
              dataBase64: bytes.toString("base64"),
            });
            attachedPaths.push(verifiedPath);
          } finally {
            await handle.close();
          }
          break;
        }

        case "file": {
          const resolved = resolveAttachmentPathPure(
            att.path,
            options.workspaceDir,
            options.trustedChannel,
          );
          if (!openerVerifiesPolicy) {
            assertAllowedReadPath(resolved, options.pathPolicy);
          }
          const remainingInlineBytes = maxTotalInlineBytes - usedInlineBytes;
          const effectiveInlineByteLimit = Math.min(maxInlineBytes, Math.max(0, remainingInlineBytes));
          const handle = await fileOpener.open(resolved, {
            maxBytes: Math.max(1, effectiveInlineByteLimit),
            pathPolicy: options.pathPolicy,
            signal: options.signal,
          });
          try {
            const verifiedPath = assertVerifiedOpenedHandle(
              handle,
              resolved,
              options.pathPolicy,
              openerVerifiesPolicy,
            );
            if (handle.isDirectory) {
              textBlocks.push(`<attached_directory path="${verifiedPath}" />`);
              attachedPaths.push(verifiedPath);
              break;
            }
            if (!handle.isFile) {
              throw new Error(
                `Attachment path "${verifiedPath}" is neither a regular file nor a directory.`,
              );
            }
            if (handle.size > maxInlineBytes || handle.size > remainingInlineBytes) {
              textBlocks.push(
                `<attached_file path="${verifiedPath}" bytes="${handle.size}" note="File exceeds inline budget; use read_file with startLine/endLine to inspect." />`,
              );
              attachedPaths.push(verifiedPath);
              break;
            }

            const bytes = await handle.readWithLimit(effectiveInlineByteLimit);
            if (bytes.includes(0)) {
              textBlocks.push(
                `<attached_binary_file path="${verifiedPath}" bytes="${bytes.length}" note="Binary file omitted from inline text." />`,
              );
              attachedPaths.push(verifiedPath);
              break;
            }

            let decoded: string;
            try {
              decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            } catch {
              textBlocks.push(
                `<attached_binary_file path="${verifiedPath}" bytes="${bytes.length}" note="Non-UTF-8 file omitted from inline text." />`,
              );
              attachedPaths.push(verifiedPath);
              break;
            }

            const tokens = estimateTokens(decoded);
            if (tokens > maxInlineTokens || usedInlineTokens + tokens > maxTotalInlineTokens) {
              textBlocks.push(
                `<attached_file path="${verifiedPath}" bytes="${bytes.length}" note="File exceeds inline token budget; use read_file with startLine/endLine to inspect." />`,
              );
            } else {
              usedInlineBytes += bytes.length;
              usedInlineTokens += tokens;
              textBlocks.push(`<attached_file path="${verifiedPath}">\n${decoded}\n</attached_file>`);
            }
            attachedPaths.push(verifiedPath);
          } finally {
            await handle.close();
          }
          break;
        }
      }
    }

    const images: ImageRef[] = [];
    for (const img of stagedImages) {
      if (options.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      images.push(await persistImageBlob(options.blobDir, img, options.sessionDir));
    }

    return {
      textBlocks,
      images,
      attachedPaths,
    };
  } finally {
    if (ownsOpener) {
      await fileOpener.close?.();
    }
  }
}
