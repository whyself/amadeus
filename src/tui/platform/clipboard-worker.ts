import { dlopen, FFIType, ptr } from "bun:ffi";
import { encodeDibToPng } from "./dib-png.ts";

const CF_DIB = 8;
const CF_UNICODETEXT = 13;
const CF_HDROP = 15;
const GMEM_MOVEABLE = 0x0002;
const MAX_CLIPBOARD_BYTES = 24 * 1024 * 1024;
const MAX_CLIPBOARD_TEXT_CHARS = 2 * 1024 * 1024;
const MAX_PNG_BYTES = 10 * 1024 * 1024;

export interface ClipboardWorkerRequest {
  readonly id: number;
  readonly action?: "read" | "write" | "open_file";
  readonly text?: string;
  readonly filePath?: string;
}

export interface ClipboardWorkerResponse {
  readonly id: number;
  readonly imageBase64?: string;
  readonly filePaths?: readonly string[];
  readonly written?: boolean;
  readonly opened?: boolean;
  readonly error?: string;
}

export function encodeUtf16LeNullTerminated(text: string): Uint8Array {
  const bytes = new Uint8Array((text.length + 1) * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < text.length; i++) {
    view.setUint16(i * 2, text.charCodeAt(i), true);
  }
  view.setUint16(text.length * 2, 0, true);
  return bytes;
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
  let user32: ReturnType<typeof dlopen> | null = null;
  let kernel32: ReturnType<typeof dlopen> | null = null;
  try {
    const u32 = dlopen("user32.dll", {
      OpenClipboard: { args: [FFIType.ptr], returns: FFIType.i32 },
      CloseClipboard: { args: [], returns: FFIType.i32 },
      IsClipboardFormatAvailable: { args: [FFIType.u32], returns: FFIType.i32 },
      GetClipboardData: { args: [FFIType.u32], returns: FFIType.ptr },
    });
    user32 = u32;
    const k32 = dlopen("kernel32.dll", {
      GlobalLock: { args: [FFIType.ptr], returns: FFIType.ptr },
      GlobalUnlock: { args: [FFIType.ptr], returns: FFIType.i32 },
      GlobalSize: { args: [FFIType.ptr], returns: FFIType.u64 },
      RtlMoveMemory: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.void },
    });
    kernel32 = k32;

    const hasHdrop = Number(u32.symbols.IsClipboardFormatAvailable(CF_HDROP)) !== 0;
    const hasDib = Number(u32.symbols.IsClipboardFormatAvailable(CF_DIB)) !== 0;
    if (!hasHdrop && !hasDib) return {};
    if (Number(u32.symbols.OpenClipboard(null)) === 0) return {};

    try {
      if (hasHdrop) {
        const handle = u32.symbols.GetClipboardData(CF_HDROP);
        if (handle !== null && typeof handle !== "bigint") {
          const size = Number(k32.symbols.GlobalSize(handle));
          if (size >= 20 && size <= 1024 * 1024) {
            const locked = k32.symbols.GlobalLock(handle);
            if (locked !== null && typeof locked !== "bigint") {
              try {
                const raw = new Uint8Array(size);
                k32.symbols.RtlMoveMemory(ptr(raw), locked, size);
                const paths = parseHdropBytes(raw);
                if (paths.length > 0) {
                  return { filePaths: paths };
                }
              } finally {
                k32.symbols.GlobalUnlock(handle);
              }
            }
          }
        }
      }

      if (hasDib) {
        const handle = u32.symbols.GetClipboardData(CF_DIB);
        if (handle !== null && typeof handle !== "bigint") {
          const size = Number(k32.symbols.GlobalSize(handle));
          if (size > MAX_CLIPBOARD_BYTES) {
            return { error: "剪贴板图片体积超过上限，请保存为文件后附加" };
          }
          if (size >= 40) {
            const locked = k32.symbols.GlobalLock(handle);
            if (locked !== null && typeof locked !== "bigint") {
              try {
                const raw = new Uint8Array(size);
                k32.symbols.RtlMoveMemory(ptr(raw), locked, size);
                const png = encodeDibToPng(raw);
                if (!png) return {};
                if (png.length > MAX_PNG_BYTES) {
                  return { error: "剪贴板图片编码后体积超过上限" };
                }
                return { imageBase64: Buffer.from(png).toString("base64") };
              } finally {
                k32.symbols.GlobalUnlock(handle);
              }
            }
          }
        }
      }
      return {};
    } finally {
      u32.symbols.CloseClipboard();
    }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      kernel32?.close();
    } catch {
      void 0;
    }
    try {
      user32?.close();
    } catch {
      void 0;
    }
  }
}

function writeClipboardTextSync(text: string): Omit<ClipboardWorkerResponse, "id"> {
  if (process.platform !== "win32") return { written: false };
  if (text.length === 0) return { written: false };
  if (text.length > MAX_CLIPBOARD_TEXT_CHARS) {
    return { written: false, error: "剪贴板文本超出写入上限" };
  }

  let closeUser32: (() => void) | null = null;
  let closeKernel32: (() => void) | null = null;
  let closeClipboardFn: (() => void) | null = null;
  let freeGlobalFn: (() => void) | null = null;
  let destroyWindowFn: (() => void) | null = null;
  let clipboardOpened = false;
  let transferred = false;

  try {
    const u32 = dlopen("user32.dll", {
      CreateWindowExW: {
        args: [
          FFIType.u32,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.u32,
          FFIType.i32,
          FFIType.i32,
          FFIType.i32,
          FFIType.i32,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.ptr,
        ],
        returns: FFIType.ptr,
      },
      DestroyWindow: { args: [FFIType.ptr], returns: FFIType.i32 },
      OpenClipboard: { args: [FFIType.ptr], returns: FFIType.i32 },
      EmptyClipboard: { args: [], returns: FFIType.i32 },
      SetClipboardData: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.ptr },
      CloseClipboard: { args: [], returns: FFIType.i32 },
    });
    closeUser32 = () => u32.close();
    closeClipboardFn = () => {
      u32.symbols.CloseClipboard();
    };
    const k32 = dlopen("kernel32.dll", {
      GlobalAlloc: { args: [FFIType.u32, FFIType.u64], returns: FFIType.ptr },
      GlobalLock: { args: [FFIType.ptr], returns: FFIType.ptr },
      GlobalUnlock: { args: [FFIType.ptr], returns: FFIType.i32 },
      GlobalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
      RtlMoveMemory: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.void },
    });
    closeKernel32 = () => k32.close();

    const className = encodeUtf16LeNullTerminated("STATIC");
    const windowName = encodeUtf16LeNullTerminated("");
    const createdHwnd = u32.symbols.CreateWindowExW(
      0,
      ptr(className),
      ptr(windowName),
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      null,
      null,
    );
    if (createdHwnd === null || typeof createdHwnd === "bigint") {
      return { written: false };
    }
    const hwnd = createdHwnd;
    destroyWindowFn = () => {
      u32.symbols.DestroyWindow(hwnd);
    };

    const encoded = encodeUtf16LeNullTerminated(text);
    const allocated = k32.symbols.GlobalAlloc(GMEM_MOVEABLE, encoded.byteLength);
    if (allocated === null || typeof allocated === "bigint") {
      return { written: false };
    }
    const hGlobal = allocated;
    freeGlobalFn = () => {
      k32.symbols.GlobalFree(hGlobal);
    };

    const locked = k32.symbols.GlobalLock(hGlobal);
    if (locked === null || typeof locked === "bigint") {
      return { written: false };
    }
    try {
      k32.symbols.RtlMoveMemory(locked, ptr(encoded), encoded.byteLength);
    } finally {
      k32.symbols.GlobalUnlock(hGlobal);
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      if (Number(u32.symbols.OpenClipboard(hwnd)) !== 0) {
        clipboardOpened = true;
        break;
      }
      Bun.sleepSync(10);
    }
    if (!clipboardOpened) {
      return { written: false };
    }

    if (Number(u32.symbols.EmptyClipboard()) === 0) {
      return { written: false };
    }
    const setRes = u32.symbols.SetClipboardData(CF_UNICODETEXT, hGlobal);
    if (setRes === null || typeof setRes === "bigint") {
      return { written: false };
    }
    transferred = true;
    return { written: true };
  } catch (error) {
    return {
      written: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (clipboardOpened) {
      try {
        closeClipboardFn?.();
      } catch {
        void 0;
      }
    }
    if (!transferred) {
      try {
        freeGlobalFn?.();
      } catch {
        void 0;
      }
    }
    try {
      destroyWindowFn?.();
    } catch {
      void 0;
    }
    try {
      closeKernel32?.();
    } catch {
      void 0;
    }
    try {
      closeUser32?.();
    } catch {
      void 0;
    }
  }
}

const COINIT_APARTMENTTHREADED = 0x00000002;
const COINIT_DISABLE_OLE1DDE = 0x00000004;
const RPC_E_CHANGED_MODE = -2147417850;
const SW_SHOWNORMAL = 1;

function openLocalFileSync(filePath: string): Omit<ClipboardWorkerResponse, "id"> {
  if (process.platform !== "win32" || filePath.length === 0) {
    return { opened: false };
  }
  let closeOle32: (() => void) | null = null;
  let closeShell32: (() => void) | null = null;
  let coUninitializeFn: (() => void) | null = null;
  let comInitialized = false;
  try {
    const ole32 = dlopen("ole32.dll", {
      CoInitializeEx: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      CoUninitialize: { args: [], returns: FFIType.void },
    });
    closeOle32 = () => ole32.close();
    coUninitializeFn = () => ole32.symbols.CoUninitialize();
    const hr = Number(
      ole32.symbols.CoInitializeEx(null, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE),
    );
    if (hr === 0 || hr === 1) {
      comInitialized = true;
    } else if (hr !== RPC_E_CHANGED_MODE) {
      return { opened: false, error: `CoInitializeEx failed: ${hr}` };
    }
    const shell32 = dlopen("shell32.dll", {
      ShellExecuteW: {
        args: [
          FFIType.ptr,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.i32,
        ],
        returns: FFIType.i64,
      },
    });
    closeShell32 = () => shell32.close();
    const verbBuf = encodeUtf16LeNullTerminated("open");
    const pathBuf = encodeUtf16LeNullTerminated(filePath);
    const result = shell32.symbols.ShellExecuteW(
      null,
      ptr(verbBuf),
      ptr(pathBuf),
      null,
      null,
      SW_SHOWNORMAL,
    );
    const code = typeof result === "bigint" ? result : BigInt(Number(result));
    return { opened: code > 32n };
  } catch (error) {
    return {
      opened: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (comInitialized) {
      try {
        coUninitializeFn?.();
      } catch {
        void 0;
      }
    }
    try {
      closeShell32?.();
    } catch {
      void 0;
    }
    try {
      closeOle32?.();
    } catch {
      void 0;
    }
  }
}

declare const self: Worker;

if (typeof self !== "undefined" && typeof self.postMessage === "function") {
  self.onmessage = (event: MessageEvent<ClipboardWorkerRequest>) => {
    const id = event.data?.id ?? 0;
    const action = event.data?.action ?? "read";
    const result =
      action === "write"
        ? writeClipboardTextSync(event.data?.text ?? "")
        : action === "open_file"
          ? openLocalFileSync(event.data?.filePath ?? "")
          : readClipboardSync();
    const response: ClipboardWorkerResponse = { id, ...result };
    self.postMessage(response);
  };
}
