import { dlopen, FFIType, ptr } from "bun:ffi";
import { encodeDibToPng } from "./dib-png.ts";

const CF_DIB = 8;
const CF_HDROP = 15;
const MAX_CLIPBOARD_BYTES = 24 * 1024 * 1024;
const MAX_PNG_BYTES = 10 * 1024 * 1024;

export interface ClipboardWorkerRequest {
  readonly id: number;
}

export interface ClipboardWorkerResponse {
  readonly id: number;
  readonly imageBase64?: string;
  readonly filePaths?: readonly string[];
  readonly error?: string;
}

export function parseHdropBytes(bytes: Uint8Array): readonly string[] {
  if (bytes.length < 20) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pFiles = view.getUint32(0, true);
  const fWide = view.getUint32(16, true) !== 0;
  if (pFiles < 20 || pFiles >= bytes.length) return [];

  const out: string[] = [];
  if (fWide) {
    const decoder = new TextDecoder("utf-16le");
    let offset = pFiles;
    while (offset + 1 < bytes.length) {
      let end = offset;
      while (end + 1 < bytes.length && !(bytes[end] === 0 && bytes[end + 1] === 0)) {
        end += 2;
      }
      if (end === offset) break;
      const item = decoder.decode(bytes.subarray(offset, end)).trim();
      if (item.length > 0) out.push(item);
      offset = end + 2;
    }
    return out;
  }

  const decoder = new TextDecoder("latin1");
  let offset = pFiles;
  while (offset < bytes.length) {
    let end = offset;
    while (end < bytes.length && bytes[end] !== 0) {
      end += 1;
    }
    if (end === offset) break;
    const item = decoder.decode(bytes.subarray(offset, end)).trim();
    if (item.length > 0) out.push(item);
    offset = end + 1;
  }
  return out;
}

function readClipboardSync(): Omit<ClipboardWorkerResponse, "id"> {
  if (process.platform !== "win32") return {};
  try {
    const user32 = dlopen("user32.dll", {
      OpenClipboard: { args: [FFIType.ptr], returns: FFIType.i32 },
      CloseClipboard: { args: [], returns: FFIType.i32 },
      IsClipboardFormatAvailable: { args: [FFIType.u32], returns: FFIType.i32 },
      GetClipboardData: { args: [FFIType.u32], returns: FFIType.ptr },
    });
    const kernel32 = dlopen("kernel32.dll", {
      GlobalLock: { args: [FFIType.ptr], returns: FFIType.ptr },
      GlobalUnlock: { args: [FFIType.ptr], returns: FFIType.i32 },
      GlobalSize: { args: [FFIType.ptr], returns: FFIType.u64 },
      RtlMoveMemory: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.void },
    });

    const hasHdrop = Number(user32.symbols.IsClipboardFormatAvailable(CF_HDROP)) !== 0;
    const hasDib = Number(user32.symbols.IsClipboardFormatAvailable(CF_DIB)) !== 0;
    if (!hasHdrop && !hasDib) return {};
    if (Number(user32.symbols.OpenClipboard(null)) === 0) return {};

    try {
      if (hasHdrop) {
        const handle = user32.symbols.GetClipboardData(CF_HDROP);
        if (handle !== null && typeof handle !== "bigint") {
          const size = Number(kernel32.symbols.GlobalSize(handle));
          if (size >= 20 && size <= 1024 * 1024) {
            const locked = kernel32.symbols.GlobalLock(handle);
            if (locked !== null && typeof locked !== "bigint") {
              try {
                const raw = new Uint8Array(size);
                kernel32.symbols.RtlMoveMemory(ptr(raw), locked, size);
                const paths = parseHdropBytes(raw);
                if (paths.length > 0) {
                  return { filePaths: paths };
                }
              } finally {
                kernel32.symbols.GlobalUnlock(handle);
              }
            }
          }
        }
      }

      if (hasDib) {
        const handle = user32.symbols.GetClipboardData(CF_DIB);
        if (handle !== null && typeof handle !== "bigint") {
          const size = Number(kernel32.symbols.GlobalSize(handle));
          if (size > MAX_CLIPBOARD_BYTES) {
            return { error: "剪贴板图片体积超过上限，请保存为文件后附加" };
          }
          if (size >= 40) {
            const locked = kernel32.symbols.GlobalLock(handle);
            if (locked !== null && typeof locked !== "bigint") {
              try {
                const raw = new Uint8Array(size);
                kernel32.symbols.RtlMoveMemory(ptr(raw), locked, size);
                const png = encodeDibToPng(raw);
                if (!png) return {};
                if (png.length > MAX_PNG_BYTES) {
                  return { error: "剪贴板图片编码后体积超过上限" };
                }
                return { imageBase64: Buffer.from(png).toString("base64") };
              } finally {
                kernel32.symbols.GlobalUnlock(handle);
              }
            }
          }
        }
      }
      return {};
    } finally {
      user32.symbols.CloseClipboard();
    }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

declare const self: Worker;

if (typeof self !== "undefined" && typeof self.postMessage === "function") {
  self.onmessage = (event: MessageEvent<ClipboardWorkerRequest>) => {
    const id = event.data?.id ?? 0;
    const result = readClipboardSync();
    const response: ClipboardWorkerResponse = { id, ...result };
    self.postMessage(response);
  };
}
