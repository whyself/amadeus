import { open, readlink } from "node:fs/promises";
import path from "node:path";
import { estimateTokens } from "../context/tokens.ts";
import { parseToolArguments } from "../core/stream-accumulator.ts";
import {
  assertValidByteLimit,
  DEFAULT_MAX_IMAGE_BYTES,
  detectImageMediaType,
  validateImageBytes,
} from "../runtime/image-validation.ts";
import { evaluatePathAccess } from "../runtime/path-policy.ts";
import type { PathPolicyConfig } from "../runtime/types.ts";
import { persistImageBlob } from "../session/store.ts";
import type { ImageRef, SessionEvent } from "../session/types.ts";
import type { RecentFileCandidate, UserAttachment } from "./types.ts";
import type {
  WinAttachmentWorkerRequest,
  WinAttachmentWorkerResponse,
} from "./win-attachment-worker.ts";

export const DEFAULT_MAX_INLINE_ATTACHMENT_BYTES = 32 * 1024;
export const DEFAULT_MAX_INLINE_ATTACHMENT_TOKENS = 2_000;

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

function createWindowsWorkerAttachmentOpener(
  options?: PlatformAttachmentOpenerOptions,
): AttachmentFileOpener {
  const shutdownTimeoutMs = options?.shutdownTimeoutMs ?? 2_000;
  const workerScriptUrl =
    options?.workerScriptUrl ?? new URL("./win-attachment-worker.ts", import.meta.url).href;
  let worker: Worker | null = null;
  let workerErrorMessage: string | null = null;
  let nextId = 1;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  const pending = new Map<number, PendingWorkerEntry>();
  const inflightCleanups = new Set<Promise<void>>();

  const rejectAllPending = (reason: string): void => {
    for (const [id, entry] of pending) {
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

  const terminateWorker = (reason: string): void => {
    const current = worker;
    worker = null;
    rejectAllPending(reason);
    if (current) {
      current.terminate();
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
      terminateWorker(workerErrorMessage);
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
                  if (worker === current) {
                    worker = null;
                  }
                  current.terminate();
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
            reject(postError instanceof Error ? postError : new Error(String(postError)));
          }
        });

        const allConfirmed = Promise.all([Promise.all([...inflightCleanups]), shutdownPromise]);
        void allConfirmed.catch(() => {});
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            unrefWorker(current);
            reject(
              new Error(
                `Timed out after ${shutdownTimeoutMs}ms waiting for Windows attachment worker shutdown_ok confirmation.`,
              ),
            );
          }, shutdownTimeoutMs);
        });

        try {
          await Promise.race([allConfirmed, timeoutPromise]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }

        if (shutdownAcked) {
          terminateWorker("Attachment opener closed.");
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

export function extractRecentFiles(
  events: readonly SessionEvent[],
  pathPolicy: PathPolicyConfig,
  query?: string,
  limit = 20,
): readonly RecentFileCandidate[] {
  const succeededToolCalls = new Set<string>();
  for (const ev of events) {
    if (ev.type === "tool_result" && !ev.isError) {
      succeededToolCalls.add(ev.callId);
    }
  }

  const byKey = new Map<string, RecentFileCandidate>();
  const recordCandidate = (rawPath: string, source: "tool" | "attachment", seq: number): void => {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) return;
    const resolved = path.resolve(trimmed);
    const key = normalizePathKey(resolved);
    const prev = byKey.get(key);
    if (!prev || seq >= prev.lastSeenSeq) {
      byKey.set(key, { path: resolved, source, lastSeenSeq: seq });
    }
  };

  for (const ev of events) {
    if (ev.type === "user_message" && ev.attachedPaths) {
      for (const attached of ev.attachedPaths) {
        recordCandidate(attached, "attachment", ev.seq);
      }
    } else if (ev.type === "assistant_message" && ev.toolCalls) {
      for (const call of ev.toolCalls) {
        if (!succeededToolCalls.has(call.id)) continue;
        const parsed = parseToolArguments(call.argumentsJson);
        if (!parsed.ok) continue;
        for (const key of PATH_ARG_KEYS) {
          const val = parsed.value[key];
          if (typeof val === "string" && val.trim().length > 0) {
            recordCandidate(val, "tool", ev.seq);
          }
        }
      }
    }
  }

  const normalizedQuery = query?.trim().toLowerCase() ?? "";
  const safeLimit = Math.max(1, limit);

  return [...byKey.values()]
    .sort((a, b) => b.lastSeenSeq - a.lastSeenSeq)
    .filter((item) => {
      if (evaluatePathAccess(item.path, "read", pathPolicy).decision !== "allow") {
        return false;
      }
      if (normalizedQuery.length > 0) {
        return item.path.toLowerCase().includes(normalizedQuery);
      }
      return true;
    })
    .slice(0, safeLimit);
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
  assertValidByteLimit(maxInlineBytes, "maxInlineAttachmentBytes");
  assertValidByteLimit(maxImageBytes, "maxImageBytes");

  if (attachments.length === 0) {
    return { textBlocks: [], images: [], attachedPaths: [] };
  }

  const maxBase64Chars = Math.ceil((maxImageBytes * 4) / 3) + 4;
  const ownsOpener = options.fileOpener === undefined;
  const fileOpener = options.fileOpener ?? createPlatformAttachmentOpener();
  const openerVerifiesPolicy = fileOpener.verifiesPathPolicy === true;

  const textBlocks: string[] = [];
  const images: ImageRef[] = [];
  const attachedPaths: string[] = [];

  try {
    for (const att of attachments) {
      if (options.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      switch (att.kind) {
        case "image_data": {
          const cleanBase64 = att.image.dataBase64.replace(/\s+/g, "");
          if (cleanBase64.length === 0) {
            throw new Error("Image attachment dataBase64 must not be empty.");
          }
          if (cleanBase64.length > maxBase64Chars) {
            throw new Error(
              `Image attachment exceeds max encoded length (${cleanBase64.length} > ${maxBase64Chars}).`,
            );
          }
          const bytes = Buffer.from(cleanBase64, "base64");
          validateImageBytes(bytes, att.image.mediaType, maxImageBytes, "image_data");
          const ref = await persistImageBlob(
            options.blobDir,
            { mediaType: att.image.mediaType, dataBase64: bytes.toString("base64") },
            options.sessionDir,
          );
          images.push(ref);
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
          const handle = await fileOpener.open(resolved, {
            maxBytes: maxImageBytes,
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
            const bytes = await handle.readWithLimit(maxImageBytes);
            const mediaType = detectImageMediaType(bytes, verifiedPath);
            const ref = await persistImageBlob(
              options.blobDir,
              { mediaType, dataBase64: bytes.toString("base64") },
              options.sessionDir,
            );
            images.push(ref);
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
          const handle = await fileOpener.open(resolved, {
            maxBytes: maxInlineBytes,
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
            if (handle.size > maxInlineBytes) {
              textBlocks.push(
                `<attached_file path="${verifiedPath}" bytes="${handle.size}" note="File exceeds inline budget; use read_file with startLine/endLine to inspect." />`,
              );
              attachedPaths.push(verifiedPath);
              break;
            }

            const bytes = await handle.readWithLimit(maxInlineBytes);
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

            if (estimateTokens(decoded) > maxInlineTokens) {
              textBlocks.push(
                `<attached_file path="${verifiedPath}" bytes="${bytes.length}" note="File exceeds inline token budget; use read_file with startLine/endLine to inspect." />`,
              );
            } else {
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
  } finally {
    if (ownsOpener) {
      await fileOpener.close?.();
    }
  }

  return {
    textBlocks,
    images,
    attachedPaths,
  };
}
