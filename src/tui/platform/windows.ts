import { lstat, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CliRenderer } from "@opentui/core";
import type {
  ClipboardReadResult,
  DesktopNotificationTestResult,
  TuiPlatform,
} from "../ports/types.ts";
import { sanitizeUntrustedText, validateOpenableUrl } from "../state/sanitize.ts";
import type { ClipboardWorkerResponse } from "./clipboard-worker.ts";
import { listWindowsRecentTargets } from "./lnk.ts";
import {
  createWindowsToastDispatcher,
  evaluateWindowsDesktopToastGate,
  formatWindowsToastDiagnostic,
  isAutomatedTestEnvironment,
  resolvePlatformWorkerUrl,
  shouldSendWindowsDesktopToast,
  type WindowsToastOutcome,
  type WindowsToastParams,
} from "./win-toast.ts";

export function resolveClipboardWorkerUrl(moduleUrl: string = import.meta.url): string {
  return resolvePlatformWorkerUrl(
    "./clipboard-worker.ts",
    "src/tui/platform/clipboard-worker.js",
    moduleUrl,
  );
}

function openLocalFileViaWorker(
  filePath: string,
  timeoutMs = 4000,
): Promise<"opened" | "failed" | "timeout"> {
  if (process.platform !== "win32" || filePath.length === 0) {
    return Promise.resolve("failed");
  }
  return new Promise<"opened" | "failed" | "timeout">((resolve) => {
    const workerHref = resolveClipboardWorkerUrl();
    let worker: Worker | null = null;
    let settled = false;

    const finish = (outcome: "opened" | "failed" | "timeout"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker?.terminate();
      worker = null;
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      finish("timeout");
    }, timeoutMs);

    try {
      worker = new Worker(workerHref);
      worker.onmessage = (event: MessageEvent<ClipboardWorkerResponse>) => {
        finish(event.data?.opened === true ? "opened" : "failed");
      };
      worker.onerror = () => {
        finish("failed");
      };
      worker.postMessage({ id: 1, action: "open_file", filePath });
    } catch {
      finish("failed");
    }
  });
}

export async function openSafeExternalUrl(rawUrl: string): Promise<boolean> {
  const checked = validateOpenableUrl(rawUrl);
  if (!checked.ok || !checked.normalizedUrl) return false;

  if (checked.kind === "local_file" && checked.localFilePath) {
    let resolvedPath: string;
    try {
      resolvedPath = await realpath(checked.localFilePath);
      const rechecked = validateOpenableUrl(resolvedPath);
      if (!rechecked.ok || rechecked.kind !== "local_file" || !rechecked.localFilePath) {
        return false;
      }
      const info = await stat(rechecked.localFilePath);
      if (!info.isFile()) return false;
      resolvedPath = rechecked.localFilePath;
    } catch {
      return false;
    }

    try {
      if (process.platform === "win32") {
        const outcome = await openLocalFileViaWorker(resolvedPath);
        return outcome === "opened";
      }
      const opener = process.platform === "darwin" ? "open" : "xdg-open";
      const proc = Bun.spawn([opener, resolvedPath], {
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
    const workerHref = resolveClipboardWorkerUrl();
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
      worker = new Worker(workerHref);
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
      worker.postMessage({ id: 1, action: "read" });
    } catch {
      finish({});
    }
  });
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export const TERMINAL_THEME_OSC_RESET = "\x1b]110\x1b\\\x1b]111\x1b\\";

function formatHexToXtermRgb(hex: string): string {
  const clean = hex.slice(1).toLowerCase();
  return `rgb:${clean.slice(0, 2)}/${clean.slice(2, 4)}/${clean.slice(4, 6)}`;
}

export function buildTerminalThemeOscSequence(fgHex: string, bgHex: string): string | null {
  if (!HEX_COLOR_RE.test(fgHex) || !HEX_COLOR_RE.test(bgHex)) {
    return null;
  }
  return `\x1b]10;${formatHexToXtermRgb(fgHex)}\x1b\\\x1b]11;${formatHexToXtermRgb(bgHex)}\x1b\\`;
}

export function classifyHexBackgroundScheme(hexColor: string | null | undefined): "dark" | "light" | null {
  if (!hexColor || !HEX_COLOR_RE.test(hexColor)) return null;
  const r = Number.parseInt(hexColor.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hexColor.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hexColor.slice(5, 7), 16) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance < 0.5 ? "dark" : "light";
}

export async function detectTerminalThemeScheme(
  renderer: Pick<CliRenderer, "themeMode" | "waitForThemeMode" | "getPalette">,
  stdout: Pick<NodeJS.WriteStream, "isTTY" | "write"> | undefined,
  timeoutMs = 150,
): Promise<"dark" | "light" | null> {
  if (!stdout || stdout.isTTY !== true) return null;
  if (renderer.themeMode === "dark" || renderer.themeMode === "light") {
    return renderer.themeMode;
  }
  try {
    const mode = await renderer.waitForThemeMode(timeoutMs);
    if (mode === "dark" || mode === "light") {
      return mode;
    }
  } catch {
    void 0;
  }
  try {
    const palette = await renderer.getPalette({ timeout: timeoutMs, size: 1 });
    return classifyHexBackgroundScheme(palette.defaultBackground);
  } catch {
    return null;
  }
}

export function writeTerminalThemeOscColors(
  stdout: Pick<NodeJS.WriteStream, "isTTY" | "write"> | undefined,
  fgHex: string,
  bgHex: string,
): boolean {
  if (!stdout || stdout.isTTY !== true) return false;
  const seq = buildTerminalThemeOscSequence(fgHex, bgHex);
  if (!seq) return false;
  try {
    stdout.write(seq);
    return true;
  } catch {
    return false;
  }
}

export function resetTerminalThemeOscColors(
  stdout: Pick<NodeJS.WriteStream, "isTTY" | "write"> | undefined,
): boolean {
  if (!stdout || stdout.isTTY !== true) return false;
  try {
    stdout.write(TERMINAL_THEME_OSC_RESET);
    return true;
  } catch {
    return false;
  }
}

export function sanitizeOscNotificationText(raw: string, maxChars: number): string {
  const cleaned = sanitizeUntrustedText(raw);
  let out = "";
  for (let i = 0; i < cleaned.length; i++) {
    const code = cleaned.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || code === 0x09) {
      out += " ";
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }
    const ch = cleaned[i] ?? "";
    out += ch === ";" ? "：" : ch;
  }
  const compact = out.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function buildTerminalAttentionSequence(params: {
  readonly title: string;
  readonly body?: string;
  readonly bell?: boolean;
  readonly protocol?: "osc9" | "osc99";
}): string {
  const title = sanitizeOscNotificationText(params.title, 64) || "Amadeus";
  const body = params.body ? sanitizeOscNotificationText(params.body, 160) : "";
  const bellPrefix = params.bell === false ? "" : "\x07";
  const protocol = params.protocol ?? "osc9";
  if (protocol === "osc99") {
    if (body.length > 0) {
      return `${bellPrefix}\x1b]99;i=1:d=0:p=title;${title}\x1b\\\x1b]99;i=1:d=1:p=body;${body}\x1b\\`;
    }
    return `${bellPrefix}\x1b]99;i=1:d=1:p=title;${title}\x1b\\`;
  }
  const message = body.length > 0 ? `${title} - ${body}` : title;
  return `${bellPrefix}\x1b]9;${message}\x07`;
}

export function detectTerminalNotificationProtocol(
  env: Readonly<Record<string, string | undefined>> = process.env,
): "osc9" | "osc99" {
  if (env["KITTY_WINDOW_ID"] || env["GHOSTTY_RESOURCES_DIR"]) {
    return "osc99";
  }
  return "osc9";
}

export function writeTerminalAttentionAlert(
  stdout: Pick<NodeJS.WriteStream, "isTTY" | "write"> | undefined,
  params: {
    readonly title: string;
    readonly body?: string;
    readonly bell?: boolean;
    readonly protocol?: "osc9" | "osc99";
  },
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly isTestRunner?: boolean },
): boolean {
  if (!stdout || stdout.isTTY !== true) return false;
  if (env["AMADEUS_TUI_NOTIFICATIONS"] === "0") return false;
  if (isAutomatedTestEnvironment(env, options)) return false;
  const seq = buildTerminalAttentionSequence({
    ...params,
    protocol: params.protocol ?? detectTerminalNotificationProtocol(env),
  });
  try {
    stdout.write(seq);
    return true;
  } catch {
    return false;
  }
}

function writeClipboardTextViaWorker(text: string, timeoutMs = 2000): Promise<boolean> {
  if (process.platform !== "win32" || text.length === 0) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const workerHref = resolveClipboardWorkerUrl();
    let worker: Worker | null = null;
    let settled = false;

    const finish = (written: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker?.terminate();
      worker = null;
      resolve(written);
    };

    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);

    try {
      worker = new Worker(workerHref);
      worker.onmessage = (event: MessageEvent<ClipboardWorkerResponse>) => {
        finish(event.data?.written === true);
      };
      worker.onerror = () => {
        finish(false);
      };
      worker.postMessage({ id: 1, action: "write", text });
    } catch {
      finish(false);
    }
  });
}

export interface CreateWindowsTuiPlatformOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly isTestRunner?: boolean;
  readonly sendDesktopToast?: (params: WindowsToastParams) => Promise<WindowsToastOutcome> | void;
}

export function createWindowsTuiPlatform(
  stdout?: Pick<NodeJS.WriteStream, "isTTY" | "write">,
  options?: CreateWindowsTuiPlatformOptions,
): TuiPlatform {
  const getEnv = (): Readonly<Record<string, string | undefined>> => options?.env ?? process.env;
  const targetPlatform = options?.platform ?? process.platform;
  const testRunnerOpt =
    options?.isTestRunner !== undefined ? { isTestRunner: options.isTestRunner } : undefined;
  const toastDispatcher = options?.sendDesktopToast
    ? null
    : createWindowsToastDispatcher({
        platform: targetPlatform,
        ...(options?.isTestRunner !== undefined ? { isTestRunner: options.isTestRunner } : {}),
      });

  return {
    openUrl: openSafeExternalUrl,
    listWindowsRecentFiles: (query, limit) => listWindowsRecentTargets(query, limit),
    listPathCompletions: listPathCompletionsSafe,
    extractDroppedPaths: extractDroppedFilePaths,
    readClipboard: () => readClipboardViaWorker(),
    writeClipboardText: (text) => writeClipboardTextViaWorker(text),
    syncTerminalThemeColors: (fgHex, bgHex) => {
      writeTerminalThemeOscColors(stdout, fgHex, bgHex);
    },
    resetTerminalThemeColors: () => {
      resetTerminalThemeOscColors(stdout);
    },
    detectTerminalColorScheme: (renderer) => detectTerminalThemeScheme(renderer, stdout, 150),
    notifyTerminalAttention: (params) => {
      const env = getEnv();
      writeTerminalAttentionAlert(stdout, params, env, testRunnerOpt);
      if (!shouldSendWindowsDesktopToast(stdout, env, targetPlatform, testRunnerOpt)) {
        return;
      }
      try {
        const result = options?.sendDesktopToast
          ? options.sendDesktopToast(params)
          : toastDispatcher?.notify(params);
        if (result && typeof result.catch === "function") {
          void result.catch(() => {
            void 0;
          });
        }
      } catch {
        void 0;
      }
    },
    testDesktopNotification: async (params): Promise<DesktopNotificationTestResult> => {
      const env = getEnv();
      const gate = evaluateWindowsDesktopToastGate(stdout, env, targetPlatform, testRunnerOpt);
      if (!gate.allowed) {
        const reason = gate.reason ?? "unsupported_platform";
        const terminalBellSent =
          reason === "unsupported_platform"
            ? writeTerminalAttentionAlert(stdout, params, env, testRunnerOpt)
            : false;
        const diag = formatWindowsToastDiagnostic({ ok: false, reason });
        return {
          ok: false,
          terminalBellSent,
          summary: diag.summary,
          detail: diag.detail,
          reason,
        };
      }

      try {
        if (options?.sendDesktopToast) {
          const customOutcome = await options.sendDesktopToast(params);
          if (!customOutcome) {
            return {
              ok: false,
              terminalBellSent: false,
              summary: "未获得桌面通知投递回执",
              detail:
                "自定义桌面通知发送器未返回结构化投递结果（WindowsToastOutcome），无法确认系统弹窗是否送达。",
              reason: "missing_toast_outcome",
            };
          }
          const terminalBellSent = customOutcome.ok
            ? writeTerminalAttentionAlert(stdout, params, env, testRunnerOpt)
            : false;
          const diag = formatWindowsToastDiagnostic(customOutcome);
          return {
            ok: diag.ok,
            terminalBellSent,
            summary: diag.summary,
            detail: diag.detail,
            ...(customOutcome.reason ? { reason: customOutcome.reason } : {}),
          };
        }

        const outcome = toastDispatcher
          ? await toastDispatcher.notify(params)
          : { ok: false, reason: "dispatcher_unavailable" };
        const terminalBellSent = outcome.ok
          ? writeTerminalAttentionAlert(stdout, params, env, testRunnerOpt)
          : false;
        const diag = formatWindowsToastDiagnostic(outcome);
        return {
          ok: diag.ok,
          terminalBellSent,
          summary: diag.summary,
          detail: diag.detail,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const diag = formatWindowsToastDiagnostic({
          ok: false,
          step: options?.sendDesktopToast ? "custom_sender" : "notify_dispatch",
          reason,
        });
        return {
          ok: false,
          terminalBellSent: false,
          summary: diag.summary,
          detail: diag.detail,
          reason,
        };
      }
    },
    dispose: () => {
      toastDispatcher?.dispose();
    },
  };
}
