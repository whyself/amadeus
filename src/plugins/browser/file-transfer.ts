import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createReadStream, realpathSync, statSync } from "node:fs";
import { link, mkdir, open, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { evaluatePathAccess } from "../../runtime/path-policy.ts";
import type { PathPolicyConfig } from "../../runtime/types.ts";
import { classifyHostAddress, evaluateBrowserUrlPolicy, matchesDomainRule } from "./policy.ts";
import type {
  BrowserDownloadConfig,
  BrowserDownloadResult,
  BrowserPolicyConfig,
  BrowserUploadConfig,
  BrowserUploadedFileSummary,
} from "./types.ts";

export const DEFAULT_BROWSER_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_BROWSER_DOWNLOAD_MAX_REDIRECTS = 5;
export const DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS = 60_000;
export const DEFAULT_BROWSER_UPLOAD_MAX_FILES = 10;
export const DEFAULT_BROWSER_UPLOAD_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_BROWSER_UPLOAD_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_FILENAME_CHARS = 160;
const MAX_COLLISION_ATTEMPTS = 1_000;

export const DEFAULT_BLOCKED_DOWNLOAD_EXTENSIONS: readonly string[] = [
  ".exe",
  ".msi",
  ".msp",
  ".bat",
  ".cmd",
  ".com",
  ".ps1",
  ".psm1",
  ".vbs",
  ".vbe",
  ".js",
  ".jse",
  ".wsf",
  ".wsh",
  ".scr",
  ".pif",
  ".dll",
  ".cpl",
  ".hta",
  ".lnk",
  ".reg",
  ".jar",
  ".appinstaller",
  ".msix",
  ".sh",
  ".chm",
  ".iso",
  ".img",
  ".vhd",
  ".vhdx",
  ".url",
  ".scf",
  ".inf",
  ".msh",
  ".sct",
];

const WINDOWS_RESERVED_BASENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "com\u00b9",
  "com\u00b2",
  "com\u00b3",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
  "lpt\u00b9",
  "lpt\u00b2",
  "lpt\u00b3",
]);

const MIME_TO_EXTENSION: Readonly<Record<string, string>> = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/json": ".json",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/msword": ".doc",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.ms-powerpoint": ".ppt",
};

const EXTENSION_TO_MIME: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".html": "text/html",
  ".json": "application/json",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
  ".md": "text/markdown",
};

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export type BrowserDownloadFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export function resolveDefaultDownloadDir(config?: BrowserDownloadConfig): string {
  const configured = config?.downloadDir?.trim();
  if (configured && configured.length > 0) {
    return path.resolve(configured);
  }
  return path.join(os.homedir(), ".amadeus", "downloads");
}

function stripControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += raw[i] ?? "";
    }
  }
  return out;
}

function normalizeMimeType(raw: string | null | undefined): string {
  if (!raw) return "";
  const semi = raw.indexOf(";");
  return (semi >= 0 ? raw.slice(0, semi) : raw).trim().toLowerCase();
}

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return EXTENSION_TO_MIME[ext] ?? "application/octet-stream";
}

export function parseContentDispositionFilename(
  header: string | null | undefined,
): string | undefined {
  if (!header) return undefined;
  const starMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)?'[^']*'([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1]) {
    const raw = starMatch[1].trim().replace(/^"(.*)"$/, "$1");
    try {
      const decoded = decodeURIComponent(raw).trim();
      if (decoded.length > 0) return decoded;
    } catch {
      if (raw.length > 0) return raw;
    }
  }
  const quotedMatch = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header);
  if (quotedMatch?.[1]) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, "$1").trim();
    if (unescaped.length > 0) return unescaped;
  }
  const plainMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(header);
  if (plainMatch?.[1]) {
    const plain = plainMatch[1].trim().replace(/^"(.*)"$/, "$1").trim();
    if (plain.length > 0) return plain;
  }
  return undefined;
}

function extractFilenameFromUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    const tail = segments.at(-1);
    if (!tail) return undefined;
    try {
      return decodeURIComponent(tail);
    } catch {
      return tail;
    }
  } catch {
    return undefined;
  }
}

export function sanitizeDownloadFilename(
  rawName: string | undefined,
  fallbackMimeType?: string,
  fallbackUrl?: string,
): string {
  const source = rawName?.trim() || extractFilenameFromUrl(fallbackUrl) || "";
  const lastSlash = Math.max(source.lastIndexOf("/"), source.lastIndexOf("\\"));
  const baseOnly = lastSlash >= 0 ? source.slice(lastSlash + 1) : source;
  let cleaned = stripControlChars(baseOnly)
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\.\.+/g, ".")
    .replace(/^[\s.]+|[\s.]+$/g, "");

  if (cleaned.length === 0) {
    const mime = normalizeMimeType(fallbackMimeType);
    const ext = MIME_TO_EXTENSION[mime] ?? ".bin";
    cleaned = `download${ext}`;
  } else if (!path.extname(cleaned)) {
    const mime = normalizeMimeType(fallbackMimeType);
    const ext = MIME_TO_EXTENSION[mime];
    if (ext) {
      cleaned = `${cleaned}${ext}`;
    }
  }

  let ext = path.extname(cleaned);
  let stem = ext.length > 0 ? cleaned.slice(0, -ext.length) : cleaned;
  stem = stem.replace(/^[\s.]+|[\s.]+$/g, "");
  if (stem.length === 0) {
    stem = "download";
  }
  const firstSegment = (stem.split(".")[0] ?? "").trim().toLowerCase();
  if (WINDOWS_RESERVED_BASENAMES.has(firstSegment)) {
    stem = `_${stem}`;
  }
  if (ext.length > 24) {
    ext = ext.slice(0, 24);
  }
  const maxStemLen = Math.max(1, MAX_FILENAME_CHARS - ext.length);
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[\s.]+$/g, "") || "download";
  }
  return `${stem}${ext}`;
}

export function assertDownloadExtensionAllowed(
  filename: string,
  blockedExtensions?: readonly string[],
): void {
  const trimmed = filename.trim().replace(/[\s.]+$/g, "");
  const ext = path.extname(trimmed).toLowerCase();
  if (ext.length === 0) return;
  const merged = [...DEFAULT_BLOCKED_DOWNLOAD_EXTENSIONS, ...(blockedExtensions ?? [])];
  const blocked = new Set(
    merged.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)),
  );
  if (blocked.has(ext)) {
    throw new Error(
      `Blocked high-risk executable download extension "${ext}" for filename "${filename}".`,
    );
  }
}

async function commitStagedFileAtomically(
  stagedPath: string,
  downloadDir: string,
  sanitizedFilename: string,
): Promise<{ readonly path: string; readonly filename: string }> {
  await mkdir(downloadDir, { recursive: true });
  const ext = path.extname(sanitizedFilename);
  const stem = ext.length > 0 ? sanitizedFilename.slice(0, -ext.length) : sanitizedFilename;

  for (let attempt = 0; attempt < MAX_COLLISION_ATTEMPTS; attempt++) {
    const candidateName = attempt === 0 ? sanitizedFilename : `${stem} (${attempt})${ext}`;
    const candidatePath = path.join(downloadDir, candidateName);
    try {
      await link(stagedPath, candidatePath);
      await unlink(stagedPath).catch(() => undefined);
      return { path: candidatePath, filename: candidateName };
    } catch (error) {
      const code =
        typeof error === "object" && error !== null
          ? Reflect.get(error, "code")
          : undefined;
      if (code === "EEXIST") {
        continue;
      }
      throw error;
    }
  }
  throw new Error(
    `Failed to allocate unique filename in "${downloadDir}" for "${sanitizedFilename}" after ${MAX_COLLISION_ATTEMPTS} attempts.`,
  );
}

async function hashAndVerifyStagedFile(
  stagedPath: string,
  maxFileBytes: number,
  signal?: AbortSignal,
): Promise<{ readonly sizeBytes: number; readonly sha256: string }> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let sizeBytes = 0;
    let settled = false;
    const stream = createReadStream(stagedPath);

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = (): void => {
      stream.destroy();
      finish(() => reject(new DOMException("Aborted", "AbortError")));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    stream.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      sizeBytes += buf.byteLength;
      if (sizeBytes > maxFileBytes) {
        stream.destroy();
        finish(() =>
          reject(
            new Error(
              `Downloaded file exceeds maximum allowed size (${maxFileBytes} bytes).`,
            ),
          ),
        );
        return;
      }
      hash.update(buf);
    });
    stream.on("error", (err) => finish(() => reject(err)));
    stream.on("end", () =>
      finish(() => resolve({ sizeBytes, sha256: hash.digest("hex") })),
    );
  });
}

export async function finalizeStagedFileToDownloadDir(params: {
  readonly stagedPath: string;
  readonly downloadDir: string;
  readonly rawFilename: string | undefined;
  readonly url: string;
  readonly tabId: string;
  readonly mimeType?: string;
  readonly downloadConfig?: BrowserDownloadConfig;
  readonly signal?: AbortSignal;
}): Promise<BrowserDownloadResult> {
  const maxFileBytes =
    params.downloadConfig?.maxFileBytes ?? DEFAULT_BROWSER_DOWNLOAD_MAX_BYTES;
  try {
    const normalizedMime = normalizeMimeType(params.mimeType);
    const filename = sanitizeDownloadFilename(params.rawFilename, normalizedMime, params.url);
    assertDownloadExtensionAllowed(filename, params.downloadConfig?.blockedExtensions);

    const { sizeBytes, sha256 } = await hashAndVerifyStagedFile(
      params.stagedPath,
      maxFileBytes,
      params.signal,
    );
    const committed = await commitStagedFileAtomically(
      params.stagedPath,
      params.downloadDir,
      filename,
    );
    return {
      tabId: params.tabId,
      url: params.url,
      path: committed.path,
      filename: committed.filename,
      sizeBytes,
      mimeType: normalizedMime || inferMimeTypeFromFilename(committed.filename),
      sha256,
    };
  } catch (error) {
    await unlink(params.stagedPath).catch(() => undefined);
    throw error;
  }
}

export function isValidHttpReferer(
  rawUrl: string | null | undefined,
  targetUrl?: string,
): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
    parsed.hash = "";
    if (targetUrl) {
      const target = new URL(targetUrl);
      if (parsed.protocol === "https:" && target.protocol === "http:") {
        return undefined;
      }
      if (parsed.origin !== target.origin) {
        return `${parsed.origin}/`;
      }
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function isIpLiteralHostname(hostname: string): boolean {
  const unbracketed =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (unbracketed.includes(":")) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(unbracketed);
}

function isOriginExplicitlyAllowedLocal(url: URL, policy: BrowserPolicyConfig): boolean {
  const allowed = policy.allowedLocalOrigins;
  if (!allowed || allowed.length === 0) return false;
  const targetOrigin = url.origin.toLowerCase();
  for (const raw of allowed) {
    try {
      const parsed = new URL(raw);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin.toLowerCase() === targetOrigin) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function racePromiseWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      void promise.catch(() => undefined);
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function verifyResolvedHostAddresses(
  rawUrl: string,
  hop: number,
  policy: BrowserPolicyConfig,
  lookupHostAddresses: (hostname: string) => Promise<readonly string[]>,
  signal: AbortSignal,
): Promise<void> {
  const parsed = new URL(rawUrl);
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname.length === 0 || isIpLiteralHostname(hostname)) {
    return;
  }
  const addresses = await racePromiseWithSignal(lookupHostAddresses(hostname), signal);
  const inAllowedDomains =
    (policy.allowedDomains ?? []).some((rule) => matchesDomainRule(hostname, rule));
  const localOriginAllowed = isOriginExplicitlyAllowedLocal(parsed, policy);

  for (const addr of addresses) {
    const addrClass = classifyHostAddress(addr);
    if (addrClass === "metadata") {
      throw new Error(
        `Download host "${hostname}" resolved to blocked link-local/metadata address "${addr}".`,
      );
    }
    if (addrClass === "loopback" && !localOriginAllowed) {
      throw new Error(
        `Download host "${hostname}" resolved to blocked loopback address "${addr}".`,
      );
    }
    if (addrClass === "private") {
      if (policy.allowPrivateNetwork !== true && !inAllowedDomains) {
        throw new Error(
          `Download host "${hostname}" resolved to unapproved private address "${addr}"${hop > 0 ? " on redirect" : ""}.`,
        );
      }
    }
  }
}

export async function downloadUrlWithCookies(params: {
  readonly initialUrl: string;
  readonly referer?: string;
  readonly userAgent?: string;
  readonly tabId: string;
  readonly downloadDir: string;
  readonly explicitFilename?: string;
  readonly policy: BrowserPolicyConfig;
  readonly downloadConfig?: BrowserDownloadConfig;
  readonly timeoutMs?: number;
  readonly getCookiesForUrl: (url: string) => Promise<string>;
  readonly fetchImpl?: BrowserDownloadFetchLike;
  readonly lookupHostAddresses?: (hostname: string) => Promise<readonly string[]>;
  readonly signal?: AbortSignal;
}): Promise<BrowserDownloadResult> {
  const maxFileBytes =
    params.downloadConfig?.maxFileBytes ?? DEFAULT_BROWSER_DOWNLOAD_MAX_BYTES;
  const maxRedirects =
    params.downloadConfig?.maxRedirects ?? DEFAULT_BROWSER_DOWNLOAD_MAX_REDIRECTS;
  const timeoutMs = params.timeoutMs ?? DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS;
  const fetchImpl = params.fetchImpl ?? fetch;
  const lookupFn =
    params.lookupHostAddresses ??
    (params.fetchImpl
      ? undefined
      : async (hostname: string): Promise<readonly string[]> => {
          const records = await dnsLookup(hostname, { all: true });
          return records.map((r) => r.address);
        });

  if (params.explicitFilename) {
    const preSanitized = sanitizeDownloadFilename(params.explicitFilename);
    assertDownloadExtensionAllowed(preSanitized, params.downloadConfig?.blockedExtensions);
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const effectiveSignal = params.signal
    ? AbortSignal.any([params.signal, timeoutSignal])
    : timeoutSignal;

  let currentUrl = params.initialUrl;
  let response: Response | null = null;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const decision = evaluateBrowserUrlPolicy(currentUrl, params.policy);
    if (decision.decision === "deny") {
      throw new Error(`Download URL blocked by browser policy: ${decision.reason}`);
    }
    if (hop > 0 && decision.decision === "ask") {
      throw new Error(
        `Download redirect to "${currentUrl}" blocked because redirect targets requiring approval are disallowed (${decision.reason}).`,
      );
    }

    if (lookupFn) {
      await verifyResolvedHostAddresses(currentUrl, hop, params.policy, lookupFn, effectiveSignal);
    }

    const cookieHeader = await racePromiseWithSignal(
      params.getCookiesForUrl(currentUrl),
      effectiveSignal,
    );
    const headers: Record<string, string> = {};
    if (cookieHeader.trim().length > 0) {
      headers["Cookie"] = cookieHeader;
    }
    const safeReferer = isValidHttpReferer(params.referer, currentUrl);
    if (safeReferer) {
      headers["Referer"] = safeReferer;
    }
    if (params.userAgent && params.userAgent.trim().length > 0) {
      headers["User-Agent"] = params.userAgent.trim();
    }

    const res = await fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers,
      signal: effectiveSignal,
    });

    if (REDIRECT_STATUS_CODES.has(res.status)) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location || location.trim().length === 0) {
        throw new Error(`Download received HTTP ${res.status} without Location header.`);
      }
      if (hop === maxRedirects) {
        throw new Error(`Download exceeded maximum redirect hops (${maxRedirects}).`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    response = res;
    break;
  }

  if (!response) {
    throw new Error("Download did not produce a final HTTP response.");
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Download failed with HTTP ${response.status} ${response.statusText}.`);
  }

  let filename: string;
  let mimeType: string;
  try {
    mimeType = normalizeMimeType(response.headers.get("content-type"));
    const dispositionName = parseContentDispositionFilename(
      response.headers.get("content-disposition"),
    );
    filename = sanitizeDownloadFilename(
      params.explicitFilename || dispositionName,
      mimeType,
      currentUrl,
    );
    assertDownloadExtensionAllowed(filename, params.downloadConfig?.blockedExtensions);

    const rawContentLength = response.headers.get("content-length");
    if (rawContentLength !== null) {
      const parsedLen = Number(rawContentLength);
      if (Number.isFinite(parsedLen) && parsedLen > maxFileBytes) {
        throw new Error(
          `Download Content-Length (${parsedLen} bytes) exceeds maximum allowed size (${maxFileBytes} bytes).`,
        );
      }
    }
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }

  let stagedPath: string | null = null;
  let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
  const hash = createHash("sha256");
  let sizeBytes = 0;

  try {
    await mkdir(params.downloadDir, { recursive: true });
    stagedPath = path.join(params.downloadDir, `.part-${randomUUID()}`);
    fileHandle = await open(stagedPath, "wx");

    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          sizeBytes += value.byteLength;
          if (sizeBytes > maxFileBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(
              `Downloaded stream exceeds maximum allowed size (${maxFileBytes} bytes).`,
            );
          }
          hash.update(value);
          await fileHandle.write(value);
        }
      } finally {
        reader.releaseLock();
      }
    }

    await fileHandle.close();
    fileHandle = null;

    if (effectiveSignal.aborted) {
      throw effectiveSignal.reason instanceof Error
        ? effectiveSignal.reason
        : new DOMException("Aborted", "AbortError");
    }

    const committed = await commitStagedFileAtomically(
      stagedPath,
      params.downloadDir,
      filename,
    );
    return {
      tabId: params.tabId,
      url: currentUrl,
      path: committed.path,
      filename: committed.filename,
      sizeBytes,
      mimeType: mimeType || inferMimeTypeFromFilename(committed.filename),
      sha256: hash.digest("hex"),
    };
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    if (fileHandle) {
      await fileHandle.close().catch(() => undefined);
    }
    if (stagedPath) {
      await unlink(stagedPath).catch(() => undefined);
    }
    throw error;
  }
}

function buildEffectiveUploadPathPolicy(
  pathPolicy: PathPolicyConfig | undefined,
  profileDir: string | null | undefined,
): PathPolicyConfig {
  const amadeusHome = path.join(os.homedir(), ".amadeus");
  const extraDeny = new Set<string>([
    ...(pathPolicy?.extraDenyPaths ?? []),
    path.join(amadeusHome, "browser-profile"),
    path.join(amadeusHome, "secrets"),
    path.join(amadeusHome, "mcp-auth.json"),
  ]);
  if (profileDir && profileDir.trim().length > 0) {
    extraDeny.add(path.resolve(profileDir));
  }
  return {
    ...(pathPolicy?.allowedRoots ? { allowedRoots: pathPolicy.allowedRoots } : {}),
    ...(pathPolicy?.protectedWritePaths ? { protectedWritePaths: pathPolicy.protectedWritePaths } : {}),
    extraDenyPaths: [...extraDeny],
  };
}

function isDisallowedNetworkOrDevicePath(rawPath: string): boolean {
  if (rawPath.startsWith("\\\\") || rawPath.startsWith("//")) {
    return true;
  }
  const normalized = rawPath.replaceAll("/", "\\");
  if (/^\\\\[?.]\\/.test(normalized) || /^\\\\/.test(normalized)) {
    return true;
  }
  return false;
}

export function validateUploadPaths(params: {
  readonly paths: readonly string[];
  readonly pathPolicy?: PathPolicyConfig;
  readonly profileDir?: string | null;
  readonly uploadConfig?: BrowserUploadConfig;
}): readonly BrowserUploadedFileSummary[] {
  const maxFiles = params.uploadConfig?.maxFiles ?? DEFAULT_BROWSER_UPLOAD_MAX_FILES;
  const maxFileBytes =
    params.uploadConfig?.maxFileBytes ?? DEFAULT_BROWSER_UPLOAD_MAX_FILE_BYTES;
  const maxTotalBytes =
    params.uploadConfig?.maxTotalBytes ?? DEFAULT_BROWSER_UPLOAD_MAX_TOTAL_BYTES;

  if (params.paths.length === 0) {
    throw new Error('Argument "paths" must contain at least one file path.');
  }
  if (params.paths.length > maxFiles) {
    throw new Error(
      `Too many upload files (${params.paths.length}); maximum allowed per call is ${maxFiles}.`,
    );
  }

  const effectivePolicy = buildEffectiveUploadPathPolicy(params.pathPolicy, params.profileDir);
  const validated: BrowserUploadedFileSummary[] = [];
  let totalBytes = 0;

  for (const rawPath of params.paths) {
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      throw new Error("Every upload file path must be a non-empty string.");
    }
    const trimmed = rawPath.trim();
    if (isDisallowedNetworkOrDevicePath(trimmed)) {
      throw new Error(
        `Upload path "${trimmed}" blocked: network UNC and device namespace paths are not allowed.`,
      );
    }
    const resolvedInput = path.resolve(trimmed);
    if (isDisallowedNetworkOrDevicePath(resolvedInput)) {
      throw new Error(
        `Upload path "${trimmed}" blocked: resolved target is a network UNC or device path.`,
      );
    }
    const initialAccess = evaluatePathAccess(trimmed, "read", effectivePolicy);
    if (initialAccess.decision === "deny") {
      throw new Error(`Upload file blocked by path policy: ${initialAccess.reason}`);
    }

    let realPath: string;
    try {
      realPath = realpathSync(resolvedInput);
    } catch {
      throw new Error(`Upload file does not exist or cannot be accessed: "${trimmed}".`);
    }

    if (isDisallowedNetworkOrDevicePath(realPath)) {
      throw new Error(
        `Upload path "${trimmed}" blocked: realpath resolved to a network UNC or device path.`,
      );
    }

    const realAccess = evaluatePathAccess(realPath, "read", effectivePolicy);
    if (realAccess.decision === "deny") {
      throw new Error(`Upload file blocked by path policy: ${realAccess.reason}`);
    }

    const stat = statSync(realPath);
    if (!stat.isFile()) {
      throw new Error(`Upload target must be a regular file, got "${trimmed}".`);
    }
    if (stat.size > maxFileBytes) {
      throw new Error(
        `Upload file "${path.basename(realPath)}" (${stat.size} bytes) exceeds per-file limit (${maxFileBytes} bytes).`,
      );
    }
    totalBytes += stat.size;
    if (totalBytes > maxTotalBytes) {
      throw new Error(
        `Total upload size (${totalBytes} bytes) exceeds maximum allowed (${maxTotalBytes} bytes).`,
      );
    }

    validated.push({
      path: realPath,
      filename: path.basename(realPath),
      sizeBytes: stat.size,
    });
  }

  return validated;
}
