import { lstat, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ClipboardReadResult, TuiPlatform } from "../ports/types.ts";
import { validateOpenableUrl } from "../state/sanitize.ts";
import type { ClipboardWorkerResponse } from "./clipboard-worker.ts";
import { listWindowsRecentTargets } from "./lnk.ts";

export async function openSafeExternalUrl(rawUrl: string): Promise<boolean> {
  const checked = validateOpenableUrl(rawUrl);
  if (!checked.ok || !checked.normalizedUrl) return false;

  try {
    if (process.platform === "win32") {
      const systemRoot = process.env["SystemRoot"]?.trim() || "C:\\Windows";
      const rundll = path.join(systemRoot, "System32", "rundll32.exe");
      const proc = Bun.spawn([rundll, "url.dll,FileProtocolHandler", checked.normalizedUrl], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      proc.unref();
      return true;
    }
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const proc = Bun.spawn([opener, checked.normalizedUrl], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    proc.unref();
    return true;
  } catch {
    return false;
  }
}

export async function listPathCompletionsSafe(
  rawPrefix: string,
  limit = 50,
): Promise<readonly string[]> {
  let trimmed = rawPrefix.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1);
  } else if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.length === 0) return [];

  let expanded = trimmed;
  if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(1));
  }

  const looksLikePath =
    path.isAbsolute(expanded) ||
    expanded.startsWith("./") ||
    expanded.startsWith(".\\") ||
    expanded.startsWith("../") ||
    expanded.startsWith("..\\") ||
    expanded.includes("/") ||
    expanded.includes("\\");
  if (!looksLikePath) return [];

  const endsWithSep = expanded.endsWith("/") || expanded.endsWith("\\");
  const targetDir = endsWithSep ? path.resolve(expanded) : path.dirname(path.resolve(expanded));
  const prefix = endsWithSep ? "" : path.basename(expanded).toLowerCase();

  try {
    const dirInfo = await lstat(targetDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return [];
    const entries = await readdir(targetDir, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      if (out.length >= Math.min(limit, 50)) break;
      if (entry.isSymbolicLink()) continue;
      if (prefix.length > 0 && !entry.name.toLowerCase().startsWith(prefix)) continue;
      const full = path.join(targetDir, entry.name);
      out.push(entry.isDirectory() ? `${full}${path.sep}` : full);
    }
    return out;
  } catch {
    return [];
  }
}

export async function extractDroppedFilePaths(rawText: string): Promise<readonly string[]> {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return [];
  const tokens: string[] = [];
  const regex = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    const token = match[1] ?? match[2] ?? match[3] ?? "";
    if (token.length > 0) tokens.push(token);
  }
  if (tokens.length === 0) return [];

  const verified: string[] = [];
  for (const token of tokens) {
    if (!path.isAbsolute(token) && !/^[a-zA-Z]:[/\\]/.test(token)) {
      return [];
    }
    try {
      const info = await stat(token);
      if (!info.isFile()) return [];
      verified.push(path.resolve(token));
    } catch {
      return [];
    }
  }
  return verified;
}

function readClipboardViaWorker(timeoutMs = 2000): Promise<ClipboardReadResult> {
  if (process.platform !== "win32") {
    return Promise.resolve({});
  }
  return new Promise<ClipboardReadResult>((resolve) => {
    const workerUrl = new URL("./clipboard-worker.ts", import.meta.url);
    let worker: Worker | null = null;
    let settled = false;

    const finish = (result: ClipboardReadResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker?.terminate();
      worker = null;
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({});
    }, timeoutMs);

    try {
      worker = new Worker(workerUrl.href);
      worker.onmessage = (event: MessageEvent<ClipboardWorkerResponse>) => {
        const data = event.data;
        if (data.error) {
          finish({ error: data.error });
          return;
        }
        if (data.imageBase64) {
          finish({
            image: {
              mediaType: "image/png",
              dataBase64: data.imageBase64,
            },
          });
          return;
        }
        if (data.filePaths && data.filePaths.length > 0) {
          finish({ filePaths: data.filePaths });
          return;
        }
        finish({});
      };
      worker.onerror = () => {
        finish({});
      };
      worker.postMessage({ id: 1 });
    } catch {
      finish({});
    }
  });
}

export function createWindowsTuiPlatform(): TuiPlatform {
  return {
    openUrl: openSafeExternalUrl,
    listWindowsRecentFiles: (query, limit) => listWindowsRecentTargets(query, limit),
    listPathCompletions: listPathCompletionsSafe,
    extractDroppedPaths: extractDroppedFilePaths,
    readClipboard: () => readClipboardViaWorker(),
  };
}
