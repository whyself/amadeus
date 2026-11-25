import { dlopen, FFIType, ptr } from "bun:ffi";
import path from "node:path";
import { assertValidByteLimit } from "../runtime/image-validation.ts";
import { evaluatePathAccess } from "../runtime/path-policy.ts";
import type { PathPolicyConfig } from "../runtime/types.ts";

const WIN_INVALID_HANDLE = 0xffffffffffffffffn;
const WIN_GENERIC_READ = 0x80000000;
const WIN_FILE_SHARE_ALL = 0x00000007;
const WIN_OPEN_EXISTING = 3;
const WIN_FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
const WIN_FILE_FLAG_OVERLAPPED = 0x40000000;
const WIN_FILE_TYPE_DISK = 1;
const WIN_FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
const WIN_ERROR_HANDLE_EOF = 38;
const WIN_ERROR_IO_PENDING = 997;
const WIN_WAIT_OBJECT_0 = 0;
const WIN_WAIT_TIMEOUT = 258;
const WIN_POLL_INTERVAL_MS = 15;

export type WinAttachmentWorkerRequest =
  | {
      readonly type: "open";
      readonly id: number;
      readonly filePath: string;
      readonly maxBytes?: number;
      readonly pathPolicy?: PathPolicyConfig;
      readonly cancelBuffer?: SharedArrayBuffer;
    }
  | {
      readonly type: "shutdown";
      readonly id: number;
    };

export type WinAttachmentWorkerResponse =
  | {
      readonly type: "opened";
      readonly id: number;
      readonly finalPath: string | null;
      readonly isFile: boolean;
      readonly isDirectory: boolean;
      readonly size: number;
      readonly bytes?: Uint8Array;
      readonly exceedsLimit: boolean;
    }
  | {
      readonly type: "aborted";
      readonly id: number;
    }
  | {
      readonly type: "error";
      readonly id: number;
      readonly message: string;
    }
  | {
      readonly type: "shutdown_ok";
      readonly id: number;
    };

function normalizeWinFinalPath(raw: string): string | null {
  if (raw.length === 0) return null;
  if (raw.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${raw.slice(8)}`;
  }
  if (raw.startsWith("\\\\?\\")) {
    return raw.slice(4);
  }
  return raw;
}

function createWin32KernelBinding() {
  return dlopen("kernel32.dll", {
    CreateFileW: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
      ],
      returns: FFIType.u64,
    },
    CreateEventW: {
      args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr],
      returns: FFIType.u64,
    },
    ResetEvent: {
      args: [FFIType.u64],
      returns: FFIType.i32,
    },
    GetFileType: {
      args: [FFIType.u64],
      returns: FFIType.u32,
    },
    GetFileInformationByHandle: {
      args: [FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetFinalPathNameByHandleW: {
      args: [FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.u32],
      returns: FFIType.u32,
    },
    ReadFile: {
      args: [FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetLastError: {
      args: [],
      returns: FFIType.u32,
    },
    WaitForSingleObject: {
      args: [FFIType.u64, FFIType.u32],
      returns: FFIType.u32,
    },
    GetOverlappedResult: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    CancelIoEx: {
      args: [FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    CloseHandle: {
      args: [FFIType.u64],
      returns: FFIType.i32,
    },
  });
}

let kernelBinding: ReturnType<typeof createWin32KernelBinding> | null = null;

function getKernelBinding(): ReturnType<typeof createWin32KernelBinding> {
  if (!kernelBinding) {
    kernelBinding = createWin32KernelBinding();
  }
  return kernelBinding;
}

function closeKernelBinding(): void {
  if (!kernelBinding) return;
  const current = kernelBinding;
  kernelBinding = null;
  current.close();
}

function isCancelled(cancelFlag: Int32Array | null): boolean {
  return cancelFlag !== null && Atomics.load(cancelFlag, 0) !== 0;
}

function readChunkOverlapped(
  k32: ReturnType<typeof createWin32KernelBinding>,
  handle: bigint,
  ioEvent: bigint,
  buf: Buffer,
  offset: number,
  cancelFlag: Int32Array | null,
): { readonly status: "ok"; readonly bytesRead: number } | { readonly status: "eof" } | { readonly status: "aborted" } | { readonly status: "error" } {
  if (isCancelled(cancelFlag)) {
    return { status: "aborted" };
  }

  k32.symbols.ResetEvent(ioEvent);
  const overlapped = new Uint8Array(32);
  const ovView = new DataView(overlapped.buffer, overlapped.byteOffset, overlapped.byteLength);
  ovView.setUint32(16, offset >>> 0, true);
  ovView.setUint32(20, Math.floor(offset / 0x100000000) >>> 0, true);
  ovView.setBigUint64(24, ioEvent, true);

  const transferred = new Uint32Array(1);
  const ok = k32.symbols.ReadFile(handle, ptr(buf), buf.length, ptr(transferred), ptr(overlapped));
  if (ok !== 0) {
    const read = transferred[0] ?? 0;
    return read === 0 ? { status: "eof" } : { status: "ok", bytesRead: read };
  }

  const err = k32.symbols.GetLastError();
  if (err === WIN_ERROR_HANDLE_EOF) {
    return { status: "eof" };
  }
  if (err !== WIN_ERROR_IO_PENDING) {
    return { status: "error" };
  }

  while (true) {
    if (isCancelled(cancelFlag)) {
      k32.symbols.CancelIoEx(handle, ptr(overlapped));
      k32.symbols.GetOverlappedResult(handle, ptr(overlapped), ptr(transferred), 1);
      return { status: "aborted" };
    }
    const waited = k32.symbols.WaitForSingleObject(ioEvent, WIN_POLL_INTERVAL_MS);
    if (waited === WIN_WAIT_TIMEOUT) {
      continue;
    }
    if (waited !== WIN_WAIT_OBJECT_0) {
      k32.symbols.CancelIoEx(handle, ptr(overlapped));
      k32.symbols.GetOverlappedResult(handle, ptr(overlapped), ptr(transferred), 1);
      return { status: "error" };
    }
    const resultOk = k32.symbols.GetOverlappedResult(handle, ptr(overlapped), ptr(transferred), 1);
    if (resultOk === 0) {
      const doneErr = k32.symbols.GetLastError();
      if (doneErr === WIN_ERROR_HANDLE_EOF) {
        return { status: "eof" };
      }
      return { status: "error" };
    }
    const read = transferred[0] ?? 0;
    return read === 0 ? { status: "eof" } : { status: "ok", bytesRead: read };
  }
}

function handleOpenRequest(
  req: Extract<WinAttachmentWorkerRequest, { type: "open" }>,
): WinAttachmentWorkerResponse {
  const cancelFlag = req.cancelBuffer ? new Int32Array(req.cancelBuffer) : null;
  if (isCancelled(cancelFlag)) {
    return { type: "aborted", id: req.id };
  }

  if (req.maxBytes !== undefined) {
    assertValidByteLimit(req.maxBytes, "maxBytes");
  }

  if (req.pathPolicy) {
    const requestedDecision = evaluatePathAccess(req.filePath, "read", req.pathPolicy);
    if (requestedDecision.decision !== "allow") {
      return {
        type: "error",
        id: req.id,
        message: `Attachment path "${req.filePath}" is not allowed: ${requestedDecision.reason}`,
      };
    }
  }

  if (isCancelled(cancelFlag)) {
    return { type: "aborted", id: req.id };
  }

  const k32 = getKernelBinding();
  const widePath = Buffer.from(`${req.filePath}\0`, "utf16le");
  const handle = k32.symbols.CreateFileW(
    ptr(widePath),
    WIN_GENERIC_READ,
    WIN_FILE_SHARE_ALL,
    null,
    WIN_OPEN_EXISTING,
    WIN_FILE_FLAG_BACKUP_SEMANTICS | WIN_FILE_FLAG_OVERLAPPED,
    null,
  );
  if (handle === WIN_INVALID_HANDLE) {
    return {
      type: "error",
      id: req.id,
      message: `Unable to open attachment path "${req.filePath}".`,
    };
  }

  let ioEvent = 0n;
  try {
    if (isCancelled(cancelFlag)) {
      return { type: "aborted", id: req.id };
    }

    const fileType = k32.symbols.GetFileType(handle);
    if (fileType !== WIN_FILE_TYPE_DISK) {
      return {
        type: "error",
        id: req.id,
        message: `Attachment "${req.filePath}" is not a regular disk file or directory.`,
      };
    }

    const infoBuf = new Uint8Array(52);
    const infoOk = k32.symbols.GetFileInformationByHandle(handle, ptr(infoBuf));
    if (infoOk === 0) {
      return {
        type: "error",
        id: req.id,
        message: `Unable to inspect opened attachment handle for "${req.filePath}".`,
      };
    }

    const infoView = new DataView(infoBuf.buffer, infoBuf.byteOffset, infoBuf.byteLength);
    const attrs = infoView.getUint32(0, true);
    const isDirectory = (attrs & WIN_FILE_ATTRIBUTE_DIRECTORY) !== 0;
    const isFile = !isDirectory;
    const sizeHigh = infoView.getUint32(32, true);
    const sizeLow = infoView.getUint32(36, true);
    const size = isFile ? sizeHigh * 0x100000000 + sizeLow : 0;

    let bufLen = 512;
    let pathBuf = new Uint16Array(bufLen);
    let pathLen = k32.symbols.GetFinalPathNameByHandleW(handle, ptr(pathBuf), bufLen, 0);
    if (pathLen >= bufLen) {
      bufLen = pathLen + 1;
      pathBuf = new Uint16Array(bufLen);
      pathLen = k32.symbols.GetFinalPathNameByHandleW(handle, ptr(pathBuf), bufLen, 0);
    }
    const rawFinalPath =
      pathLen > 0 && pathLen < bufLen
        ? Buffer.from(pathBuf.buffer, 0, pathLen * 2).toString("utf16le")
        : "";
    const finalPath = normalizeWinFinalPath(rawFinalPath);

    if (finalPath === null || finalPath.trim().length === 0) {
      return {
        type: "error",
        id: req.id,
        message: `Unable to verify opened file handle target for "${req.filePath}"; refusing fail-closed.`,
      };
    }

    if (req.pathPolicy) {
      const verifiedPath = path.resolve(finalPath);
      const decision = evaluatePathAccess(verifiedPath, "read", req.pathPolicy);
      if (decision.decision !== "allow") {
        return {
          type: "error",
          id: req.id,
          message: `Opened attachment handle target "${verifiedPath}" is not allowed: ${decision.reason}`,
        };
      }
    }

    if (!isFile || req.maxBytes === undefined) {
      return {
        type: "opened",
        id: req.id,
        finalPath,
        isFile,
        isDirectory,
        size,
        exceedsLimit: false,
      };
    }

    if (size > req.maxBytes) {
      return {
        type: "opened",
        id: req.id,
        finalPath,
        isFile,
        isDirectory,
        size,
        exceedsLimit: true,
      };
    }

    ioEvent = k32.symbols.CreateEventW(null, 1, 0, null);
    if (ioEvent === 0n) {
      return {
        type: "error",
        id: req.id,
        message: `Unable to create I/O event for "${req.filePath}".`,
      };
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const maxBytes = req.maxBytes;
    const chunkSize = Math.min(64 * 1024, Math.max(1, maxBytes + 1));
    while (true) {
      const remaining = maxBytes + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const step = readChunkOverlapped(k32, handle, ioEvent, buf, total, cancelFlag);
      if (step.status === "aborted") {
        return { type: "aborted", id: req.id };
      }
      if (step.status === "error") {
        return {
          type: "error",
          id: req.id,
          message: `Failed to read attachment "${req.filePath}".`,
        };
      }
      if (step.status === "eof") {
        break;
      }
      total += step.bytesRead;
      if (total > maxBytes) {
        return {
          type: "opened",
          id: req.id,
          finalPath,
          isFile,
          isDirectory,
          size: total,
          exceedsLimit: true,
        };
      }
      chunks.push(step.bytesRead === buf.length ? buf : buf.subarray(0, step.bytesRead));
    }

    const combined = Buffer.concat(chunks, total);
    const copy = new Uint8Array(combined.length);
    copy.set(combined);
    return {
      type: "opened",
      id: req.id,
      finalPath,
      isFile,
      isDirectory,
      size: copy.length,
      bytes: copy,
      exceedsLimit: false,
    };
  } finally {
    if (ioEvent !== 0n) {
      k32.symbols.CloseHandle(ioEvent);
    }
    k32.symbols.CloseHandle(handle);
  }
}

function isWorkerRequest(value: unknown): value is WinAttachmentWorkerRequest {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec["id"] !== "number") return false;
  if (rec["type"] === "shutdown") return true;
  return rec["type"] === "open" && typeof rec["filePath"] === "string";
}

globalThis.addEventListener("message", (event: Event) => {
  const data = "data" in event ? (event as MessageEvent).data : undefined;
  if (!isWorkerRequest(data)) return;

  if (data.type === "shutdown") {
    closeKernelBinding();
    globalThis.postMessage({
      type: "shutdown_ok",
      id: data.id,
    } satisfies WinAttachmentWorkerResponse);
    return;
  }

  let response: WinAttachmentWorkerResponse;
  try {
    response = handleOpenRequest(data);
  } catch (error) {
    response = {
      type: "error",
      id: data.id,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  globalThis.postMessage(response);
});
