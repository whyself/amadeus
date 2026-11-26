import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_MAX_IMAGE_BYTES, validateImageBytes } from "../../runtime/image-validation.ts";
import type { PathPolicyConfig } from "../../runtime/types.ts";
import {
  DEFAULT_AUTH_WAIT_TIMEOUT_MS,
  DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
  DEFAULT_BROWSER_MAX_SNAPSHOT_CHARS,
  DEFAULT_EXTRACT_CHUNK_LIMIT,
  filterExtractedItemsByRegex,
  isActiveElementPasswordInPage,
  MAX_EXTRACT_CHUNK_LIMIT,
  MAX_EXTRACT_ITEM_CHARS,
  MAX_EXTRACT_SCAN_NODES,
  MAX_EXTRACT_TABLE_CELLS_PER_ROW,
  MAX_EXTRACT_TOTAL_CHARS,
  MAX_REGEX_SAMPLE_CHARS,
  runBoundedDomExtractInPage,
} from "./dom-extract.ts";
import type { BoundedDomExtractParams, BoundedDomExtractRawResult } from "./dom-extract.ts";
import {
  assertDownloadExtensionAllowed,
  DEFAULT_BROWSER_DOWNLOAD_MAX_BYTES,
  DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS,
  downloadUrlWithCookies,
  finalizeStagedFileToDownloadDir,
  resolveDefaultDownloadDir,
  sanitizeDownloadFilename,
  validateUploadPaths,
} from "./file-transfer.ts";
import {
  detectAuthSuspectedExpired,
  evaluateBrowserUrlPolicy,
  extractUrlOrigin,
  validateSafeRegexPattern,
} from "./policy.ts";
import { DEFAULT_TAB_GROUP_COLOR, DEFAULT_TAB_GROUP_TITLE } from "./tab-group-bridge.ts";
import type {
  BrowserBackend,
  BrowserClickParams,
  BrowserClickResult,
  BrowserDownloadConfig,
  BrowserDownloadParams,
  BrowserDownloadResult,
  BrowserExtractMode,
  BrowserFillParams,
  BrowserFillResult,
  BrowserLaunchMode,
  BrowserNavigateParams,
  BrowserNavigateResult,
  BrowserNavigationAction,
  BrowserPolicyConfig,
  BrowserPressKeyParams,
  BrowserPressKeyResult,
  BrowserRequestAuthParams,
  BrowserRequestAuthResult,
  BrowserScreenshotParams,
  BrowserScreenshotResult,
  BrowserSnapshotResult,
  BrowserStatusView,
  BrowserTabSummary,
  BrowserUploadConfig,
  BrowserUploadParams,
  BrowserUploadResult,
  CdpSessionLike,
  DomExtractFilter,
  EmbeddedBrowserHostAdapter,
  EmbeddedBrowserTabAdapter,
  EmbeddedCdpConfig,
  FilteredExtractResult,
} from "./types.ts";

export interface CdpAxNodeLike {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: { readonly value?: unknown };
  readonly name?: { readonly value?: unknown };
  readonly backendDOMNodeId?: number;
  readonly childIds?: readonly string[];
}

export interface EmbeddedAxRefTarget {
  readonly ref: string;
  readonly snapshotGen: number;
  readonly role: string;
  readonly name?: string;
  readonly backendDOMNodeId: number;
  readonly label: string;
}

export interface FormattedAxSnapshot {
  readonly treeText: string;
  readonly refs: ReadonlyMap<string, EmbeddedAxRefTarget>;
  readonly truncated: boolean;
}

const INTERACTIVE_AX_ROLES = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

const CONTENT_AX_ROLES = new Set([
  "heading",
  "statictext",
  "paragraph",
  "listitem",
  "cell",
  "columnheader",
  "rowheader",
  "main",
  "navigation",
  "banner",
  "dialog",
  "alert",
  "status",
  "img",
  "table",
  "row",
  "form",
]);

const SPECIAL_KEY_CODES: Readonly<Record<string, { readonly code: string; readonly keyCode: number; readonly text?: string }>> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Space: { code: "Space", keyCode: 32, text: " " },
  " ": { code: "Space", keyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
};

interface ManagedEmbeddedTab {
  readonly tabId: string;
  readonly adapter: EmbeddedBrowserTabAdapter;
  cdp: CdpSessionLike | null;
  cdpInitPromise: Promise<CdpSessionLike> | null;
  onFetchPaused: ((payload: unknown) => void) | null;
  onFrameNavigated: ((payload: unknown) => void) | null;
  refMap: ReadonlyMap<string, EmbeddedAxRefTarget>;
  snapshotGen: number;
  authSuspectedExpired: boolean;
}

function readProp(obj: unknown, key: string): unknown {
  if (typeof obj !== "object" || obj === null) return undefined;
  return Reflect.get(obj, key);
}

function readString(obj: unknown, key: string): string | null {
  const val = readProp(obj, key);
  return typeof val === "string" ? val : null;
}

function readNumber(obj: unknown, key: string): number | null {
  const val = readProp(obj, key);
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
}

async function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = (): void => {
      finish(() => reject(new DOMException("Aborted", "AbortError")));
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`Timed out waiting for ${label} (${timeoutMs}ms).`)));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => finish(() => resolve(val)),
      (err) => finish(() => reject(err)),
    );
  });
}

export function formatAxTreeSnapshot(
  nodes: readonly CdpAxNodeLike[],
  maxChars = DEFAULT_BROWSER_MAX_SNAPSHOT_CHARS,
  snapshotGen = 1,
): FormattedAxSnapshot {
  if (nodes.length === 0) {
    return { treeText: "", refs: new Map(), truncated: false };
  }

  const byId = new Map<string, CdpAxNodeLike>();
  const childIdSet = new Set<string>();
  for (const node of nodes) {
    byId.set(node.nodeId, node);
    if (Array.isArray(node.childIds)) {
      for (const cid of node.childIds) {
        childIdSet.add(cid);
      }
    }
  }

  const roots = nodes.filter((n) => !childIdSet.has(n.nodeId));
  const startNodes = roots.length > 0 ? roots : [nodes[0]!];
  const visited = new Set<string>();
  const keptLines: string[] = [];
  const refs = new Map<string, EmbeddedAxRefTarget>();
  let seq = 0;
  let totalLen = 0;
  let truncated = false;

  const visit = (node: CdpAxNodeLike, depth: number): void => {
    if (truncated || visited.has(node.nodeId)) return;
    visited.add(node.nodeId);

    const rawRole = typeof node.role?.value === "string" ? node.role.value.trim() : "";
    const lowerRole = rawRole.toLowerCase();
    const rawName = typeof node.name?.value === "string" ? node.name.value.replace(/\s+/g, " ").trim() : "";
    const isInteractive =
      !node.ignored &&
      INTERACTIVE_AX_ROLES.has(lowerRole) &&
      typeof node.backendDOMNodeId === "number" &&
      Number.isInteger(node.backendDOMNodeId) &&
      node.backendDOMNodeId > 0;
    const isContent = !node.ignored && CONTENT_AX_ROLES.has(lowerRole) && rawName.length > 0;

    let nextDepth = depth;
    if (isInteractive || isContent) {
      const indent = "  ".repeat(Math.min(depth, 12));
      const namePart = rawName.length > 0 ? ` ${JSON.stringify(rawName.slice(0, 200))}` : "";
      let pendingTarget: EmbeddedAxRefTarget | null = null;
      let line = `${indent}- ${lowerRole}${namePart}`;

      if (isInteractive && typeof node.backendDOMNodeId === "number") {
        const ref = `g${snapshotGen}_e${++seq}`;
        const label = rawName.length > 0 ? `${lowerRole} "${rawName.slice(0, 80)}"` : lowerRole;
        pendingTarget = {
          ref,
          snapshotGen,
          role: lowerRole,
          ...(rawName.length > 0 ? { name: rawName } : {}),
          backendDOMNodeId: node.backendDOMNodeId,
          label,
        };
        line = `${line} [ref=${ref}]`;
      }

      const projectedLen = totalLen + (keptLines.length > 0 ? 1 : 0) + line.length;
      if (projectedLen > maxChars) {
        truncated = true;
        return;
      }

      keptLines.push(line);
      totalLen = projectedLen;
      if (pendingTarget) {
        refs.set(pendingTarget.ref, pendingTarget);
      }
      nextDepth = depth + 1;
    }

    if (Array.isArray(node.childIds)) {
      for (const cid of node.childIds) {
        if (truncated) break;
        const child = byId.get(cid);
        if (child) {
          visit(child, nextDepth);
        }
      }
    }
  };

  for (const root of startNodes) {
    visit(root, 0);
    if (truncated) break;
  }

  const joined = keptLines.join("\n");
  if (!truncated) {
    return { treeText: joined, refs, truncated: false };
  }
  return {
    treeText: `${joined}\n... [snapshot truncated at ${maxChars} chars; use browser_extract with cssSelector/xpath/regex for targeted reading]`,
    refs,
    truncated: true,
  };
}

function readAxNodes(raw: unknown): readonly CdpAxNodeLike[] {
  const rawNodes = readProp(raw, "nodes");
  if (!Array.isArray(rawNodes)) return [];
  const out: CdpAxNodeLike[] = [];
  for (const item of rawNodes) {
    const nodeId = readString(item, "nodeId");
    if (!nodeId) continue;
    const ignored = readProp(item, "ignored") === true;
    const roleObj = readProp(item, "role");
    const nameObj = readProp(item, "name");
    const backendDOMNodeId = readNumber(item, "backendDOMNodeId");
    const rawChildIds = readProp(item, "childIds");
    const childIds = Array.isArray(rawChildIds)
      ? rawChildIds.filter((c): c is string => typeof c === "string")
      : undefined;
    out.push({
      nodeId,
      ignored,
      ...(typeof roleObj === "object" && roleObj !== null ? { role: { value: readProp(roleObj, "value") } } : {}),
      ...(typeof nameObj === "object" && nameObj !== null ? { name: { value: readProp(nameObj, "value") } } : {}),
      ...(backendDOMNodeId !== null ? { backendDOMNodeId } : {}),
      ...(childIds !== undefined ? { childIds } : {}),
    });
  }
  return out;
}

function parseEvalValue(raw: unknown): unknown {
  const exceptionDetails = readProp(raw, "exceptionDetails");
  if (exceptionDetails) {
    const exceptionObj = readProp(exceptionDetails, "exception");
    const desc =
      readString(exceptionObj, "description") ??
      readString(exceptionDetails, "text") ??
      "CDP script evaluation threw an exception.";
    throw new Error(desc);
  }
  const resultObj = readProp(raw, "result");
  return readProp(resultObj, "value");
}

function parseKeyDescriptor(rawKey: string): {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly text?: string;
} {
  const special = SPECIAL_KEY_CODES[rawKey];
  if (special) {
    return {
      key: rawKey === "Space" ? " " : rawKey,
      code: special.code,
      windowsVirtualKeyCode: special.keyCode,
      ...(special.text !== undefined ? { text: special.text } : {}),
    };
  }
  if (rawKey.length === 1) {
    const upper = rawKey.toUpperCase();
    const charCode = upper.charCodeAt(0);
    const isLetter = charCode >= 65 && charCode <= 90;
    const isDigit = charCode >= 48 && charCode <= 57;
    return {
      key: rawKey,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${upper}` : rawKey,
      windowsVirtualKeyCode: charCode,
      text: rawKey,
    };
  }
  return {
    key: rawKey,
    code: rawKey,
    windowsVirtualKeyCode: 0,
  };
}

export class EmbeddedCdpBackend implements BrowserBackend {
  readonly backendName: string;

  private readonly hostAdapter: EmbeddedBrowserHostAdapter;
  private readonly actionTimeoutMs: number;
  private readonly maxImageBytes: number;
  private readonly maxSnapshotChars: number;
  private readonly policy: BrowserPolicyConfig;
  private readonly downloadConfig: BrowserDownloadConfig | undefined;
  private readonly downloadDir: string;
  private readonly uploadConfig: BrowserUploadConfig | undefined;
  private readonly pathPolicy: PathPolicyConfig | undefined;

  private running = false;
  private panelVisible = false;
  private readonly tabs = new Map<string, ManagedEmbeddedTab>();
  private activeTabId: string | null = null;
  private opQueue: Promise<void> = Promise.resolve();
  private unsubCreated: (() => void) | null = null;
  private unsubClosed: (() => void) | null = null;

  constructor(config: EmbeddedCdpConfig) {
    this.hostAdapter = config.hostAdapter;
    this.backendName = config.hostAdapter.name?.trim() || "embedded-cdp";
    this.actionTimeoutMs = config.actionTimeoutMs ?? DEFAULT_BROWSER_ACTION_TIMEOUT_MS;
    this.maxImageBytes = config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    this.maxSnapshotChars = config.maxSnapshotChars ?? DEFAULT_BROWSER_MAX_SNAPSHOT_CHARS;
    this.policy = config.policy ?? {};
    this.downloadConfig = config.download;
    this.downloadDir = resolveDefaultDownloadDir(config.download);
    this.uploadConfig = config.upload;
    this.pathPolicy = config.pathPolicy;
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const task = this.opQueue.then(work);
    this.opQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private subscribeHostEvents(): void {
    if (!this.unsubCreated && this.hostAdapter.onTabCreated) {
      this.unsubCreated = this.hostAdapter.onTabCreated((adapter) => {
        if (!this.running || adapter.isClosed()) return;
        const entry = this.registerAdapter(adapter, false);
        void this.ensureTabCdpReady(entry).catch(() => undefined);
      });
    }
    if (!this.unsubClosed && this.hostAdapter.onTabClosed) {
      this.unsubClosed = this.hostAdapter.onTabClosed((tabId) => {
        const entry = this.tabs.get(tabId);
        if (entry) {
          void this.detachTabCdp(entry);
          this.tabs.delete(tabId);
          if (this.activeTabId === tabId) {
            const next = this.tabs.keys().next();
            this.activeTabId = next.done ? null : next.value;
          }
        }
      });
    }
  }

  private unsubscribeHostEvents(): void {
    this.unsubCreated?.();
    this.unsubCreated = null;
    this.unsubClosed?.();
    this.unsubClosed = null;
  }

  private syncHostTabRegistry(): void {
    for (const adapter of this.hostAdapter.listTabs()) {
      if (!adapter.isClosed() && !this.tabs.has(adapter.tabId)) {
        this.registerAdapter(adapter, false);
      }
    }
    for (const [id, entry] of [...this.tabs.entries()]) {
      if (entry.adapter.isClosed()) {
        void this.detachTabCdp(entry);
        this.tabs.delete(id);
        if (this.activeTabId === id) {
          this.activeTabId = null;
        }
      }
    }
    if (this.activeTabId === null) {
      const first = this.tabs.keys().next();
      this.activeTabId = first.done ? null : first.value;
    }
  }

  private registerAdapter(adapter: EmbeddedBrowserTabAdapter, makeActive: boolean): ManagedEmbeddedTab {
    const existing = this.tabs.get(adapter.tabId);
    if (existing) {
      if (makeActive) this.activeTabId = existing.tabId;
      return existing;
    }
    const entry: ManagedEmbeddedTab = {
      tabId: adapter.tabId,
      adapter,
      cdp: null,
      cdpInitPromise: null,
      onFetchPaused: null,
      onFrameNavigated: null,
      refMap: new Map(),
      snapshotGen: 0,
      authSuspectedExpired: false,
    };
    this.tabs.set(adapter.tabId, entry);
    if (makeActive || this.activeTabId === null) {
      this.activeTabId = adapter.tabId;
    }
    return entry;
  }

  private async detachTabCdp(entry: ManagedEmbeddedTab): Promise<void> {
    const cdp = entry.cdp;
    const onFetchPaused = entry.onFetchPaused;
    const onFrameNavigated = entry.onFrameNavigated;
    entry.cdp = null;
    entry.cdpInitPromise = null;
    entry.onFetchPaused = null;
    entry.onFrameNavigated = null;
    if (!cdp) return;
    if (onFetchPaused) cdp.off?.("Fetch.requestPaused", onFetchPaused);
    if (onFrameNavigated) cdp.off?.("Page.frameNavigated", onFrameNavigated);
    try {
      await withTimeout(cdp.detach(), 2_000, "cdp.detach");
    } catch {
      void 0;
    }
  }

  private ensureTabCdpReady(entry: ManagedEmbeddedTab): Promise<CdpSessionLike> {
    if (entry.cdp) return Promise.resolve(entry.cdp);
    if (entry.cdpInitPromise) return entry.cdpInitPromise;
    if (entry.adapter.isClosed()) {
      return Promise.reject(new Error(`Embedded browser tab "${entry.tabId}" is already closed.`));
    }

    const init = (async (): Promise<CdpSessionLike> => {
      const cdp = await withTimeout(
        entry.adapter.getCdpSession(),
        this.actionTimeoutMs,
        "getCdpSession",
      );
      if (typeof cdp.on !== "function") {
        await withTimeout(cdp.detach(), 2_000, "cdp.detach").catch(() => undefined);
        throw new Error(
          `Embedded browser tab "${entry.tabId}" CDP session does not support event listeners required for Fetch navigation guard.`,
        );
      }

      const onFetchPaused = (payload: unknown): void => {
        const requestId = readString(payload, "requestId");
        if (!requestId) return;
        const reqObj = readProp(payload, "request");
        const reqUrl = readString(reqObj, "url") ?? "";
        if (reqUrl === "about:blank" || reqUrl.startsWith("chrome-extension://")) {
          void cdp.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
          return;
        }
        const decision = evaluateBrowserUrlPolicy(reqUrl, this.policy);
        if (decision.decision === "deny") {
          void cdp
            .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
            .catch(() => undefined);
          return;
        }
        void cdp.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
      };

      const onFrameNavigated = (payload: unknown): void => {
        const frame = readProp(payload, "frame");
        const parentId = readString(frame, "parentId");
        if (!parentId) {
          entry.refMap = new Map();
          entry.snapshotGen++;
        }
      };

      cdp.on("Fetch.requestPaused", onFetchPaused);
      cdp.on("Page.frameNavigated", onFrameNavigated);

      try {
        await withTimeout(cdp.send("Page.enable"), this.actionTimeoutMs, "Page.enable");
        await withTimeout(
          cdp.send("Fetch.enable", {
            patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
          }),
          this.actionTimeoutMs,
          "Fetch.enable",
        );
      } catch (error) {
        cdp.off?.("Fetch.requestPaused", onFetchPaused);
        cdp.off?.("Page.frameNavigated", onFrameNavigated);
        await withTimeout(cdp.detach(), 2_000, "cdp.detach").catch(() => undefined);
        throw error;
      }

      if (entry.adapter.isClosed() || !this.tabs.has(entry.tabId)) {
        cdp.off?.("Fetch.requestPaused", onFetchPaused);
        cdp.off?.("Page.frameNavigated", onFrameNavigated);
        await withTimeout(cdp.detach(), 2_000, "cdp.detach").catch(() => undefined);
        throw new Error(`Embedded browser tab "${entry.tabId}" closed during CDP initialization.`);
      }

      entry.onFetchPaused = onFetchPaused;
      entry.onFrameNavigated = onFrameNavigated;
      entry.cdp = cdp;
      return cdp;
    })();

    entry.cdpInitPromise = init;
    void init.then(
      () => {
        if (entry.cdpInitPromise === init) {
          entry.cdpInitPromise = null;
        }
      },
      () => {
        if (entry.cdpInitPromise === init) {
          entry.cdpInitPromise = null;
        }
      },
    );
    return init;
  }

  private assertEntryUrlNotDenied(entry: ManagedEmbeddedTab): void {
    const currentUrl = entry.adapter.getUrl();
    if (!currentUrl || currentUrl === "about:blank") return;
    const decision = evaluateBrowserUrlPolicy(currentUrl, this.policy);
    if (decision.decision === "deny") {
      throw new Error(`Browser page URL blocked by policy: ${decision.reason}`);
    }
  }

  private async evaluateInTab(
    cdp: CdpSessionLike,
    expression: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const raw = await withTimeout(
      cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }),
      timeoutMs,
      "Runtime.evaluate",
      signal,
    );
    return parseEvalValue(raw);
  }

  private async safeTabTextSample(
    cdp: CdpSessionLike,
    maxChars = 2_000,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const value = await this.evaluateInTab(
        cdp,
        `(() => (document.body?.innerText ?? "").slice(0, ${Math.max(0, Math.floor(maxChars))}))()`,
        Math.min(this.actionTimeoutMs, 3_000),
        signal,
      );
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }

  private createPageEventWaiter(
    cdp: CdpSessionLike,
    eventName: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): { readonly promise: Promise<void>; readonly cancel: () => void } {
    if (typeof cdp.on !== "function") {
      return { promise: Promise.resolve(), cancel: () => undefined };
    }
    let cancelFn: () => void = () => undefined;
    const promise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        cdp.off?.(eventName, onEvent);
      };
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onEvent = (): void => done(resolve);
      const onAbort = (): void => done(() => reject(new DOMException("Aborted", "AbortError")));
      const timer = setTimeout(
        () => done(() => reject(new Error(`Timed out waiting for ${eventName} (${timeoutMs}ms).`))),
        timeoutMs,
      );
      cancelFn = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      cdp.on?.(eventName, onEvent);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return { promise, cancel: cancelFn };
  }

  private async openManagedTabInternal(makeActive: boolean, signal?: AbortSignal): Promise<ManagedEmbeddedTab> {
    throwIfAborted(signal);
    const adapter = await this.hostAdapter.createTab();
    const entry = this.registerAdapter(adapter, makeActive);
    await this.ensureTabCdpReady(entry);
    return entry;
  }

  private async ensureRunningInternal(
    mode: BrowserLaunchMode,
    signal?: AbortSignal,
  ): Promise<BrowserStatusView> {
    throwIfAborted(signal);
    this.subscribeHostEvents();
    this.syncHostTabRegistry();

    const wantVisible = mode === "headed";
    if (this.hostAdapter.setPanelVisible) {
      await this.hostAdapter.setPanelVisible(wantVisible);
    }
    this.panelVisible = this.hostAdapter.isPanelVisible ? this.hostAdapter.isPanelVisible() : wantVisible;

    if (this.tabs.size === 0) {
      await this.openManagedTabInternal(true, signal);
    } else {
      for (const entry of this.tabs.values()) {
        await this.ensureTabCdpReady(entry);
      }
    }

    this.running = true;
    return this.getStatus();
  }

  private async resolveTabInternal(
    tabId: string | undefined,
    updateActive: boolean,
    signal?: AbortSignal,
  ): Promise<ManagedEmbeddedTab> {
    if (!this.running) {
      await this.ensureRunningInternal(this.panelVisible ? "headed" : "headless", signal);
    }
    this.syncHostTabRegistry();

    if (tabId) {
      const found = this.tabs.get(tabId);
      if (!found) {
        throw new Error(
          `Browser tab "${tabId}" does not exist. Use browser_tabs(action: "list") to inspect open tabs.`,
        );
      }
      if (updateActive) {
        this.activeTabId = found.tabId;
      }
      await this.ensureTabCdpReady(found);
      return found;
    }

    if (this.activeTabId) {
      const active = this.tabs.get(this.activeTabId);
      if (active) {
        await this.ensureTabCdpReady(active);
        return active;
      }
    }

    return this.openManagedTabInternal(true, signal);
  }

  private async resolveNodeObjectId(
    cdp: CdpSessionLike,
    target: EmbeddedAxRefTarget,
    signal?: AbortSignal,
  ): Promise<string> {
    const resolved = await withTimeout(
      cdp.send("DOM.resolveNode", { backendNodeId: target.backendDOMNodeId }),
      this.actionTimeoutMs,
      "DOM.resolveNode",
      signal,
    );
    const obj = readProp(resolved, "object");
    const objectId = readString(obj, "objectId");
    if (!objectId) {
      throw new Error(
        `Element for ref "${target.ref}" (${target.label}) is no longer attached. Call browser_snapshot again.`,
      );
    }
    return objectId;
  }

  private async releaseRemoteObject(cdp: CdpSessionLike, objectId: string): Promise<void> {
    try {
      await withTimeout(cdp.send("Runtime.releaseObject", { objectId }), 2_000, "Runtime.releaseObject");
    } catch {
      void 0;
    }
  }

  private async getElementCenter(
    cdp: CdpSessionLike,
    target: EmbeddedAxRefTarget,
    objectId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly x: number; readonly y: number }> {
    try {
      await withTimeout(
        cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: target.backendDOMNodeId }),
        this.actionTimeoutMs,
        "DOM.scrollIntoViewIfNeeded",
        signal,
      );
    } catch {
      void 0;
    }

    try {
      const box = await withTimeout(
        cdp.send("DOM.getBoxModel", { backendNodeId: target.backendDOMNodeId }),
        this.actionTimeoutMs,
        "DOM.getBoxModel",
        signal,
      );
      const model = readProp(box, "model");
      const content = readProp(model, "content");
      if (Array.isArray(content) && content.length >= 8) {
        const nums = content.filter((n): n is number => typeof n === "number");
        if (nums.length >= 8) {
          const x = (nums[0]! + nums[2]! + nums[4]! + nums[6]!) / 4;
          const y = (nums[1]! + nums[3]! + nums[5]! + nums[7]!) / 4;
          return { x, y };
        }
      }
    } catch {
      void 0;
    }

    const rectRaw = await withTimeout(
      cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration:
          "function() { if (!this.isConnected) return null; this.scrollIntoView({ block: 'center', inline: 'center' }); const r = this.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; }",
        returnByValue: true,
      }),
      this.actionTimeoutMs,
      "getBoundingClientRect",
      signal,
    );
    const rectVal = parseEvalValue(rectRaw);
    const x = readNumber(rectVal, "x");
    const y = readNumber(rectVal, "y");
    if (x === null || y === null) {
      throw new Error(
        `Element for ref "${target.ref}" (${target.label}) has no layout box. Call browser_snapshot again.`,
      );
    }
    return { x, y };
  }

  getTabUrl(tabId?: string): string | null {
    this.syncHostTabRegistry();
    const key = tabId ?? this.activeTabId;
    if (!key) return null;
    const entry = this.tabs.get(key);
    return entry ? entry.adapter.getUrl() || null : null;
  }

  async getNavigationTargetUrl(
    action: Exclude<BrowserNavigationAction, "goto">,
    tabId?: string,
  ): Promise<string | null> {
    this.syncHostTabRegistry();
    const key = tabId ?? this.activeTabId;
    if (!key) return null;
    const entry = this.tabs.get(key);
    if (!entry || entry.adapter.isClosed()) return null;
    if (action === "reload") {
      return entry.adapter.getUrl() || null;
    }
    try {
      const cdp = await this.ensureTabCdpReady(entry);
      const raw = await cdp.send("Page.getNavigationHistory");
      const currentIndex = readNumber(raw, "currentIndex");
      const entries = readProp(raw, "entries");
      if (currentIndex === null || !Array.isArray(entries)) return null;
      const targetIndex = currentIndex + (action === "back" ? -1 : 1);
      const target = entries[targetIndex];
      return readString(target, "url");
    } catch {
      return null;
    }
  }

  getStatus(): BrowserStatusView {
    this.syncHostTabRegistry();
    const activeEntry = this.activeTabId ? (this.tabs.get(this.activeTabId) ?? null) : null;
    const visible = this.hostAdapter.isPanelVisible
      ? this.hostAdapter.isPanelVisible()
      : this.panelVisible;
    return {
      running: this.running,
      backendName: this.backendName,
      mode: this.running ? (visible ? "headed" : "headless") : null,
      profileDir: this.hostAdapter.profileDir ?? null,
      tabGroupStatus: "disabled",
      tabGroupTitle: DEFAULT_TAB_GROUP_TITLE,
      tabGroupColor: DEFAULT_TAB_GROUP_COLOR,
      tabCount: this.tabs.size,
      activeTab: activeEntry
        ? {
            tabId: activeEntry.tabId,
            url: activeEntry.adapter.getUrl(),
            title: activeEntry.adapter.getTitle(),
            active: true,
          }
        : null,
      authSuspectedExpired: activeEntry ? activeEntry.authSuspectedExpired : false,
    };
  }

  ensureRunning(mode: BrowserLaunchMode, signal?: AbortSignal): Promise<BrowserStatusView> {
    return this.runSerialized(() => this.ensureRunningInternal(mode, signal));
  }

  navigate(params: BrowserNavigateParams, signal?: AbortSignal): Promise<BrowserNavigateResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const action = params.action ?? "goto";
      const timeout = params.timeoutMs ?? this.actionTimeoutMs;
      const waitEvent =
        params.waitUntil === "load" || params.waitUntil === "networkidle"
          ? "Page.loadEventFired"
          : "Page.domContentEventFired";

      let entry: ManagedEmbeddedTab;
      if (params.newTab) {
        if (!this.running) {
          await this.ensureRunningInternal(this.panelVisible ? "headed" : "headless", signal);
        }
        entry = await this.openManagedTabInternal(true, signal);
      } else {
        entry = await this.resolveTabInternal(params.tabId, true, signal);
      }

      const cdp = await this.ensureTabCdpReady(entry);

      switch (action) {
        case "goto": {
          if (!params.url) {
            throw new Error('Argument "url" is required for browser_navigate action "goto".');
          }
          const decision = evaluateBrowserUrlPolicy(params.url, this.policy);
          if (decision.decision === "deny") {
            throw new Error(`Navigation blocked by browser policy: ${decision.reason}`);
          }
          const waiter = this.createPageEventWaiter(cdp, waitEvent, timeout, signal);
          try {
            const navRaw = await withTimeout(
              cdp.send("Page.navigate", { url: params.url }),
              timeout,
              "Page.navigate",
              signal,
            );
            const errorText = readString(navRaw, "errorText");
            if (errorText) {
              throw new Error(`Navigation failed: ${errorText}`);
            }
            await waiter.promise;
          } finally {
            waiter.cancel();
          }
          break;
        }
        case "back":
        case "forward": {
          const histRaw = await withTimeout(
            cdp.send("Page.getNavigationHistory"),
            timeout,
            "Page.getNavigationHistory",
            signal,
          );
          const currentIndex = readNumber(histRaw, "currentIndex");
          const entries = readProp(histRaw, "entries");
          const targetIdx = currentIndex !== null ? currentIndex + (action === "back" ? -1 : 1) : -1;
          const targetEntry = Array.isArray(entries) ? entries[targetIdx] : undefined;
          const entryId = readNumber(targetEntry, "id");
          const targetUrl = readString(targetEntry, "url");
          if (entryId === null) {
            break;
          }
          if (targetUrl && targetUrl !== "about:blank") {
            const decision = evaluateBrowserUrlPolicy(targetUrl, this.policy);
            if (decision.decision === "deny") {
              throw new Error(`Navigation blocked by browser policy: ${decision.reason}`);
            }
          }
          const waiter = this.createPageEventWaiter(cdp, waitEvent, timeout, signal);
          try {
            await withTimeout(
              cdp.send("Page.navigateToHistoryEntry", { entryId }),
              timeout,
              "Page.navigateToHistoryEntry",
              signal,
            );
            await waiter.promise;
          } finally {
            waiter.cancel();
          }
          break;
        }
        case "reload": {
          this.assertEntryUrlNotDenied(entry);
          const waiter = this.createPageEventWaiter(cdp, waitEvent, timeout, signal);
          try {
            await withTimeout(cdp.send("Page.reload"), timeout, "Page.reload", signal);
            await waiter.promise;
          } finally {
            waiter.cancel();
          }
          break;
        }
      }

      throwIfAborted(signal);
      entry.refMap = new Map();
      entry.snapshotGen++;
      this.assertEntryUrlNotDenied(entry);

      const currentUrl = entry.adapter.getUrl();
      const title = entry.adapter.getTitle();
      const authCheck = detectAuthSuspectedExpired(currentUrl, title, "");
      entry.authSuspectedExpired = authCheck.suspected;

      return {
        tabId: entry.tabId,
        url: currentUrl,
        title,
        authSuspectedExpired: authCheck.suspected,
      };
    });
  }

  snapshot(tabId?: string, signal?: AbortSignal): Promise<BrowserSnapshotResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(tabId, false, signal);
      this.assertEntryUrlNotDenied(entry);
      const cdp = await this.ensureTabCdpReady(entry);

      const axRaw = await withTimeout(
        cdp.send("Accessibility.getFullAXTree"),
        this.actionTimeoutMs,
        "Accessibility.getFullAXTree",
        signal,
      );
      throwIfAborted(signal);
      this.assertEntryUrlNotDenied(entry);

      const nextGen = entry.snapshotGen + 1;
      const formatted = formatAxTreeSnapshot(readAxNodes(axRaw), this.maxSnapshotChars, nextGen);
      entry.snapshotGen = nextGen;
      entry.refMap = formatted.refs;

      const url = entry.adapter.getUrl();
      const title = entry.adapter.getTitle();
      const authCheck = detectAuthSuspectedExpired(url, title, formatted.treeText);
      entry.authSuspectedExpired = authCheck.suspected;

      return {
        tabId: entry.tabId,
        url,
        title,
        treeText: formatted.treeText,
        refCount: formatted.refs.size,
        truncated: formatted.truncated,
        authSuspectedExpired: authCheck.suspected,
        authSignals: authCheck.signals,
      };
    });
  }

  extractFiltered(filter: DomExtractFilter, signal?: AbortSignal): Promise<FilteredExtractResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(filter.tabId, false, signal);
      this.assertEntryUrlNotDenied(entry);
      const cdp = await this.ensureTabCdpReady(entry);

      const mode: BrowserExtractMode = filter.mode ?? "text_lines";
      const chunkOffset = Math.max(0, filter.chunkOffset ?? 0);
      const chunkLimit = Math.min(
        MAX_EXTRACT_CHUNK_LIMIT,
        Math.max(1, filter.chunkLimit ?? DEFAULT_EXTRACT_CHUNK_LIMIT),
      );
      const compiledRegex =
        filter.regex !== undefined && filter.regex.length > 0
          ? validateSafeRegexPattern(filter.regex)
          : null;

      const extractParams: BoundedDomExtractParams = {
        query: filter.xpath
          ? { kind: "xpath", expr: filter.xpath }
          : {
              kind: "css",
              expr:
                filter.cssSelector && filter.cssSelector.trim().length > 0
                  ? filter.cssSelector.trim()
                  : "body",
            },
        mode,
        maxNodes: MAX_EXTRACT_SCAN_NODES,
        maxCellsPerRow: MAX_EXTRACT_TABLE_CELLS_PER_ROW,
        maxItemChars: MAX_EXTRACT_ITEM_CHARS,
        maxTotalChars: MAX_EXTRACT_TOTAL_CHARS,
      };

      const expr = `(${runBoundedDomExtractInPage.toString()})(${JSON.stringify(extractParams)})`;
      const rawVal = await this.evaluateInTab(cdp, expr, this.actionTimeoutMs, signal);
      throwIfAborted(signal);
      this.assertEntryUrlNotDenied(entry);

      const rawItems = readProp(rawVal, "items");
      const budgetExceeded = readProp(rawVal, "budgetExceeded") === true;
      const extracted: BoundedDomExtractRawResult = {
        items: Array.isArray(rawItems) ? (rawItems as BoundedDomExtractRawResult["items"]) : [],
        budgetExceeded,
      };

      const matched = filterExtractedItemsByRegex(extracted.items, compiledRegex);
      const sliced = matched.slice(chunkOffset, chunkOffset + chunkLimit);

      return {
        tabId: entry.tabId,
        url: entry.adapter.getUrl(),
        title: entry.adapter.getTitle(),
        mode,
        totalMatched: matched.length,
        chunkOffset,
        chunkLimit,
        hasMore: chunkOffset + sliced.length < matched.length,
        ...(extracted.budgetExceeded ? { truncatedByBudget: true } : {}),
        items: sliced,
      };
    });
  }

  screenshot(
    params: BrowserScreenshotParams,
    signal?: AbortSignal,
  ): Promise<BrowserScreenshotResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(params.tabId, false, signal);
      this.assertEntryUrlNotDenied(entry);
      const cdp = await this.ensureTabCdpReady(entry);

      const mediaType = params.mediaType ?? "image/png";
      const format = mediaType === "image/jpeg" ? "jpeg" : "png";
      const captureParams: Record<string, unknown> = { format };

      if (params.ref) {
        const target = entry.refMap.get(params.ref);
        if (!target || target.snapshotGen !== entry.snapshotGen) {
          throw new Error(
            `Unknown or expired browser ref "${params.ref}". Call browser_snapshot first to refresh refs.`,
          );
        }
        const objectId = await this.resolveNodeObjectId(cdp, target, signal);
        try {
          const rectRaw = await withTimeout(
            cdp.send("Runtime.callFunctionOn", {
              objectId,
              functionDeclaration:
                "function() { if (!this.isConnected) return null; this.scrollIntoView({ block: 'center', inline: 'center' }); const r = this.getBoundingClientRect(); return { x: Math.max(0, r.left + window.scrollX), y: Math.max(0, r.top + window.scrollY), width: Math.max(1, r.width), height: Math.max(1, r.height) }; }",
              returnByValue: true,
            }),
            this.actionTimeoutMs,
            "elementScreenshotClip",
            signal,
          );
          const rectVal = parseEvalValue(rectRaw);
          const x = readNumber(rectVal, "x");
          const y = readNumber(rectVal, "y");
          const width = readNumber(rectVal, "width");
          const height = readNumber(rectVal, "height");
          if (x === null || y === null || width === null || height === null) {
            throw new Error(
              `Element for ref "${params.ref}" (${target.label}) is not visible. Call browser_snapshot again.`,
            );
          }
          captureParams["clip"] = { x, y, width, height, scale: 1 };
        } finally {
          await this.releaseRemoteObject(cdp, objectId);
        }
      } else if (params.fullPage === true) {
        captureParams["captureBeyondViewport"] = true;
      }

      const shotRaw = await withTimeout(
        cdp.send("Page.captureScreenshot", captureParams),
        this.actionTimeoutMs,
        "Page.captureScreenshot",
        signal,
      );
      throwIfAborted(signal);

      const dataBase64 = readString(shotRaw, "data");
      if (!dataBase64) {
        throw new Error("CDP Page.captureScreenshot returned empty image data.");
      }
      const buf = Buffer.from(dataBase64, "base64");
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      validateImageBytes(bytes, mediaType, this.maxImageBytes, "browser_screenshot");

      return {
        tabId: entry.tabId,
        url: entry.adapter.getUrl(),
        title: entry.adapter.getTitle(),
        image: { mediaType, dataBase64 },
        byteLength: buf.byteLength,
      };
    });
  }

  listTabs(signal?: AbortSignal): Promise<readonly BrowserTabSummary[]> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      if (!this.running) return [];
      this.syncHostTabRegistry();
      return [...this.tabs.values()].map((entry) => ({
        tabId: entry.tabId,
        url: entry.adapter.getUrl(),
        title: entry.adapter.getTitle(),
        active: entry.tabId === this.activeTabId,
      }));
    });
  }

  newTab(url?: string, signal?: AbortSignal): Promise<BrowserTabSummary> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      if (url) {
        const decision = evaluateBrowserUrlPolicy(url, this.policy);
        if (decision.decision === "deny") {
          throw new Error(`Tab URL blocked by browser policy: ${decision.reason}`);
        }
      }
      if (!this.running) {
        await this.ensureRunningInternal(this.panelVisible ? "headed" : "headless", signal);
      }
      const entry = await this.openManagedTabInternal(true, signal);
      if (url) {
        const cdp = await this.ensureTabCdpReady(entry);
        const waiter = this.createPageEventWaiter(
          cdp,
          "Page.domContentEventFired",
          this.actionTimeoutMs,
          signal,
        );
        try {
          const navRaw = await withTimeout(
            cdp.send("Page.navigate", { url }),
            this.actionTimeoutMs,
            "Page.navigate",
            signal,
          );
          const errorText = readString(navRaw, "errorText");
          if (errorText) {
            throw new Error(`Navigation failed: ${errorText}`);
          }
          await waiter.promise;
        } finally {
          waiter.cancel();
        }
      }
      this.assertEntryUrlNotDenied(entry);
      return {
        tabId: entry.tabId,
        url: entry.adapter.getUrl(),
        title: entry.adapter.getTitle(),
        active: true,
      };
    });
  }

  switchTab(tabId: string, signal?: AbortSignal): Promise<BrowserTabSummary> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(tabId, true, signal);
      await entry.adapter.focus();
      return {
        tabId: entry.tabId,
        url: entry.adapter.getUrl(),
        title: entry.adapter.getTitle(),
        active: true,
      };
    });
  }

  closeTab(tabId: string, signal?: AbortSignal): Promise<void> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(tabId, false, signal);
      await this.detachTabCdp(entry);
      await entry.adapter.close();
      this.tabs.delete(tabId);
      if (this.activeTabId === tabId) {
        const next = this.tabs.keys().next();
        this.activeTabId = next.done ? null : next.value;
      }
    });
  }

  clickByRef(params: BrowserClickParams, signal?: AbortSignal): Promise<BrowserClickResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(params.tabId, true, signal);
      this.assertEntryUrlNotDenied(entry);
      const cdp = await this.ensureTabCdpReady(entry);

      const target = entry.refMap.get(params.ref);
      if (!target || target.snapshotGen !== entry.snapshotGen) {
        throw new Error(
          `Unknown or expired browser ref "${params.ref}". Call browser_snapshot first to refresh refs.`,
        );
      }

      const objectId = await this.resolveNodeObjectId(cdp, target, signal);
      const action = params.action ?? "click";
      try {
        const { x, y } = await this.getElementCenter(cdp, target, objectId, signal);
        throwIfAborted(signal);
        await withTimeout(
          cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }),
          this.actionTimeoutMs,
          "mouseMoved",
          signal,
        );
        if (action === "click") {
          await withTimeout(
            cdp.send("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x,
              y,
              button: "left",
              clickCount: 1,
            }),
            this.actionTimeoutMs,
            "mousePressed",
            signal,
          );
          await withTimeout(
            cdp.send("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x,
              y,
              button: "left",
              clickCount: 1,
            }),
            this.actionTimeoutMs,
            "mouseReleased",
            signal,
          );
        }
      } finally {
        await this.releaseRemoteObject(cdp, objectId);
      }

      return {
        tabId: entry.tabId,
        url: entry.adapter.getUrl(),
        title: entry.adapter.getTitle(),
        ref: params.ref,
        action,
        targetLabel: target.label,
      };
    });
  }

  fillByRef(params: BrowserFillParams, signal?: AbortSignal): Promise<BrowserFillResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(params.tabId, true, signal);
      this.assertEntryUrlNotDenied(entry);
      const cdp = await this.ensureTabCdpReady(entry);

      const target = entry.refMap.get(params.ref);
      if (!target || target.snapshotGen !== entry.snapshotGen) {
        throw new Error(
          `Unknown or expired browser ref "${params.ref}". Call browser_snapshot first to refresh refs.`,
        );
      }

      const objectId = await this.resolveNodeObjectId(cdp, target, signal);
      try {
        const metaRaw = await withTimeout(
          cdp.send("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: `function(selectOpt, clearFirst, val) {
              if (!this.isConnected) return { ok: false, reason: "detached" };
              const tag = this.tagName.toLowerCase();
              const type = (this.getAttribute("type") || "").toLowerCase();
              const ac = (this.getAttribute("autocomplete") || "").toLowerCase();
              if ((tag === "input" && type === "password") || ac.includes("password")) {
                return { ok: false, reason: "password" };
              }
              this.scrollIntoView({ block: "center", inline: "center" });
              this.focus();
              if (selectOpt || tag === "select") {
                const selectEl = this;
                let matched = false;
                for (const opt of Array.from(selectEl.options || [])) {
                  if (opt.value === val || opt.textContent?.trim() === val) {
                    selectEl.value = opt.value;
                    matched = true;
                    break;
                  }
                }
                if (!matched) return { ok: false, reason: "option_not_found" };
                selectEl.dispatchEvent(new Event("input", { bubbles: true }));
                selectEl.dispatchEvent(new Event("change", { bubbles: true }));
                return { ok: true, mode: "select" };
              }
              if (clearFirst) {
                if ("value" in this) {
                  this.value = "";
                  this.dispatchEvent(new Event("input", { bubbles: true }));
                } else if (this.isContentEditable) {
                  this.textContent = "";
                }
              }
              return { ok: true, mode: "text" };
            }`,
            arguments: [
              { value: params.selectOption === true },
              { value: params.clear !== false },
              { value: params.value },
            ],
            returnByValue: true,
          }),
          this.actionTimeoutMs,
          "fillInspect",
          signal,
        );
        const metaVal = parseEvalValue(metaRaw);
        const ok = readProp(metaVal, "ok") === true;
        if (!ok) {
          const reason = readString(metaVal, "reason");
          if (reason === "password") {
            throw new Error(
              `Refused to fill password field (${target.label}). Never pass passwords through agent tools; call browser_request_auth to let the user authenticate manually.`,
            );
          }
          if (reason === "option_not_found") {
            throw new Error(`Option "${params.value}" was not found in select (${target.label}).`);
          }
          throw new Error(
            `Element for ref "${params.ref}" (${target.label}) was detached before filling. Call browser_snapshot again.`,
          );
        }

        const fillMode = readString(metaVal, "mode");
        if (fillMode === "text") {
          throwIfAborted(signal);
          if (params.value.length > 0) {
            await withTimeout(
              cdp.send("Input.insertText", { text: params.value }),
              this.actionTimeoutMs,
              "Input.insertText",
              signal,
            );
          }
          if (params.pressEnter) {
            const enter = parseKeyDescriptor("Enter");
            await cdp.send("Input.dispatchKeyEvent", {
              type: "keyDown",
              key: enter.key,
              code: enter.code,
              windowsVirtualKeyCode: enter.windowsVirtualKeyCode,
              text: enter.text,
            });
            await cdp.send("Input.dispatchKeyEvent", {
              type: "keyUp",
              key: enter.key,
              code: enter.code,
              windowsVirtualKeyCode: enter.windowsVirtualKeyCode,
            });
          }
        }
      } finally {
        await this.releaseRemoteObject(cdp, objectId);
      }

      return {
        tabId: entry.tabId,
        url: entry.adapter.getUrl(),
        title: entry.adapter.getTitle(),
        ref: params.ref,
        targetLabel: target.label,
      };
    });
  }

  pressKeyOrScroll(
    params: BrowserPressKeyParams,
    signal?: AbortSignal,
  ): Promise<BrowserPressKeyResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(params.tabId, true, signal);
      this.assertEntryUrlNotDenied(entry);
      const cdp = await this.ensureTabCdpReady(entry);

      const actions: string[] = [];

      if (params.key && params.key.trim().length > 0) {
        const activeIsPassword = await this.evaluateInTab(
          cdp,
          `(${isActiveElementPasswordInPage.toString()})()`,
          this.actionTimeoutMs,
          signal,
        );
        if (activeIsPassword === true) {
          throw new Error(
            "Refused to send keyboard input while a password field is focused. Use browser_request_auth for manual sign-in.",
          );
        }
        const desc = parseKeyDescriptor(params.key.trim());
        await withTimeout(
          cdp.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: desc.key,
            code: desc.code,
            windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
            ...(desc.text !== undefined ? { text: desc.text } : {}),
          }),
          this.actionTimeoutMs,
          "keyDown",
          signal,
        );
        await withTimeout(
          cdp.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: desc.key,
            code: desc.code,
            windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
          }),
          this.actionTimeoutMs,
          "keyUp",
          signal,
        );
        actions.push(`key=${params.key.trim()}`);
      }

      if (params.deltaX !== undefined || params.deltaY !== undefined) {
        const dx = params.deltaX ?? 0;
        const dy = params.deltaY ?? 0;
        await withTimeout(
          cdp.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: 100,
            y: 100,
            deltaX: dx,
            deltaY: dy,
          }),
          this.actionTimeoutMs,
          "mouseWheel",
          signal,
        );
        actions.push(`scroll=(${dx},${dy})`);
      }

      if (actions.length === 0) {
        throw new Error('browser_press_key requires at least one of "key", "deltaX", or "deltaY".');
      }

      return {
        tabId: entry.tabId,
        url: entry.adapter.getUrl(),
        title: entry.adapter.getTitle(),
        summary: actions.join(", "),
      };
    });
  }

  private async collectTabFrameIds(cdp: CdpSessionLike, signal?: AbortSignal): Promise<ReadonlySet<string> | null> {
    try {
      const raw = await withTimeout(
        cdp.send("Page.getFrameTree"),
        Math.min(this.actionTimeoutMs, 2_000),
        "Page.getFrameTree",
        signal,
      );
      const ids = new Set<string>();
      const walk = (node: unknown): void => {
        const frame = readProp(node, "frame");
        const id = readString(frame, "id");
        if (id) ids.add(id);
        const children = readProp(node, "childFrames");
        if (Array.isArray(children)) {
          for (const child of children) walk(child);
        }
      };
      walk(readProp(raw, "frameTree"));
      return ids.size > 0 ? ids : null;
    } catch {
      return null;
    }
  }

  private async enableCdpDownloadStaging(
    cdp: CdpSessionLike,
    stagingDir: string,
  ): Promise<"Browser" | "Page" | null> {
    await mkdir(stagingDir, { recursive: true });
    try {
      await withTimeout(
        cdp.send("Browser.setDownloadBehavior", {
          behavior: "allowAndName",
          downloadPath: stagingDir,
          eventsEnabled: true,
        }),
        this.actionTimeoutMs,
        "Browser.setDownloadBehavior",
      );
      return "Browser";
    } catch {
      try {
        await withTimeout(
          cdp.send("Page.setDownloadBehavior", {
            behavior: "allow",
            downloadPath: stagingDir,
          }),
          this.actionTimeoutMs,
          "Page.setDownloadBehavior",
        );
        return "Page";
      } catch {
        return null;
      }
    }
  }

  private async runCdpClickAndCaptureDownload(params: {
    readonly entry: ManagedEmbeddedTab;
    readonly cdp: CdpSessionLike;
    readonly target: EmbeddedAxRefTarget;
    readonly explicitFilename?: string;
    readonly timeoutMs: number;
    readonly requireDownload: boolean;
    readonly signal?: AbortSignal;
  }): Promise<BrowserDownloadResult | undefined> {
    const tabFrameIds = await this.collectTabFrameIds(params.cdp, params.signal);
    const stagingDir = path.join(this.downloadDir, `.stage-${randomUUID()}`);
    const domain = await this.enableCdpDownloadStaging(params.cdp, stagingDir);
    if (!domain) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      if (params.requireDownload) {
        throw new Error(
          'Embedded CDP host does not support Browser/Page.setDownloadBehavior for ref-triggered downloads. Extract the file link and call browser_download with "url" instead.',
        );
      }
      return undefined;
    }

    const maxFileBytes =
      this.downloadConfig?.maxFileBytes ?? DEFAULT_BROWSER_DOWNLOAD_MAX_BYTES;
    let activeGuid: string | null = null;
    let begunUrl = "";
    let begunFilename = "";
    let settled = false;

    let resolveDone!: () => void;
    let rejectDone!: (error: Error) => void;
    const donePromise = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };

    const onWillBegin = (payload: unknown): void => {
      if (activeGuid !== null) return;
      const frameId = readString(payload, "frameId");
      if (tabFrameIds && frameId && !tabFrameIds.has(frameId)) {
        return;
      }
      const guid = readString(payload, "guid");
      if (!guid) return;
      activeGuid = guid;
      begunUrl = readString(payload, "url") ?? "";
      begunFilename = readString(payload, "suggestedFilename") ?? "";

      if (begunUrl.startsWith("http://") || begunUrl.startsWith("https://")) {
        const decision = evaluateBrowserUrlPolicy(begunUrl, this.policy);
        if (decision.decision === "deny") {
          void params.cdp.send("Browser.cancelDownload", { guid }).catch(() => undefined);
          settle(() =>
            rejectDone(new Error(`Download URL blocked by browser policy: ${decision.reason}`)),
          );
          return;
        }
        if (decision.decision === "ask") {
          const pageOrigin = extractUrlOrigin(params.entry.adapter.getUrl());
          const dlOrigin = extractUrlOrigin(begunUrl);
          if (!pageOrigin || pageOrigin !== dlOrigin) {
            void params.cdp.send("Browser.cancelDownload", { guid }).catch(() => undefined);
            settle(() =>
              rejectDone(
                new Error(
                  `Download URL "${begunUrl}" blocked because cross-origin download to an unapproved private address is disallowed (${decision.reason}).`,
                ),
              ),
            );
            return;
          }
        }
      } else if (
        begunUrl.length > 0 &&
        !begunUrl.startsWith("blob:") &&
        !begunUrl.startsWith("data:")
      ) {
        void params.cdp.send("Browser.cancelDownload", { guid }).catch(() => undefined);
        settle(() =>
          rejectDone(new Error(`Blocked download from unsupported URL scheme: "${begunUrl}".`)),
        );
        return;
      }

      const previewName = sanitizeDownloadFilename(
        params.explicitFilename || begunFilename,
        undefined,
        begunUrl,
      );
      try {
        assertDownloadExtensionAllowed(previewName, this.downloadConfig?.blockedExtensions);
      } catch (error) {
        void params.cdp.send("Browser.cancelDownload", { guid }).catch(() => undefined);
        settle(() => rejectDone(error instanceof Error ? error : new Error(String(error))));
      }
    };

    const onProgress = (payload: unknown): void => {
      const guid = readString(payload, "guid");
      if (!guid || guid !== activeGuid) return;
      const totalBytes = readNumber(payload, "totalBytes") ?? 0;
      const receivedBytes = readNumber(payload, "receivedBytes") ?? 0;
      if (totalBytes > maxFileBytes || receivedBytes > maxFileBytes) {
        void params.cdp.send("Browser.cancelDownload", { guid }).catch(() => undefined);
        settle(() =>
          rejectDone(
            new Error(`Downloaded file exceeds maximum allowed size (${maxFileBytes} bytes).`),
          ),
        );
        return;
      }
      const state = readString(payload, "state");
      if (state === "completed") {
        settle(() => resolveDone());
      } else if (state === "canceled") {
        settle(() => rejectDone(new Error("Embedded browser download was canceled.")));
      }
    };

    params.cdp.on?.("Browser.downloadWillBegin", onWillBegin);
    params.cdp.on?.("Page.downloadWillBegin", onWillBegin);
    params.cdp.on?.("Browser.downloadProgress", onProgress);
    params.cdp.on?.("Page.downloadProgress", onProgress);

    let objectId: string | null = null;
    let waitingForDownload = false;
    try {
      objectId = await this.resolveNodeObjectId(params.cdp, params.target, params.signal);
      const { x, y } = await this.getElementCenter(
        params.cdp,
        params.target,
        objectId,
        params.signal,
      );
      throwIfAborted(params.signal);
      await withTimeout(
        params.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }),
        this.actionTimeoutMs,
        "mouseMoved",
        params.signal,
      );
      await withTimeout(
        params.cdp.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          clickCount: 1,
        }),
        this.actionTimeoutMs,
        "mousePressed",
        params.signal,
      );
      await withTimeout(
        params.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: "left",
          clickCount: 1,
        }),
        this.actionTimeoutMs,
        "mouseReleased",
        params.signal,
      );

      if (!params.requireDownload) {
        if (!activeGuid) {
          await waitWithAbort(200, params.signal).catch(() => undefined);
        }
        if (!activeGuid) {
          return undefined;
        }
      }

      waitingForDownload = true;
      await withTimeout(donePromise, params.timeoutMs, "embedded download", params.signal);

      if (!activeGuid) {
        throw new Error(
          `Clicking ref "${params.target.ref}" (${params.target.label}) did not trigger a download.`,
        );
      }

      let stagedPath = path.join(stagingDir, activeGuid);
      if (!existsSync(stagedPath)) {
        const entries = (await readdir(stagingDir)).filter(
          (name) => !name.endsWith(".crdownload") && !name.endsWith(".tmp"),
        );
        if (entries.length !== 1 || !entries[0]) {
          throw new Error(
            `Unable to locate completed download file in staging directory for "${begunFilename || activeGuid}".`,
          );
        }
        stagedPath = path.join(stagingDir, entries[0]);
      }
      return await finalizeStagedFileToDownloadDir({
        stagedPath,
        downloadDir: this.downloadDir,
        rawFilename: params.explicitFilename || begunFilename,
        url: begunUrl || params.entry.adapter.getUrl(),
        tabId: params.entry.tabId,
        ...(this.downloadConfig ? { downloadConfig: this.downloadConfig } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });
    } catch (error) {
      if (activeGuid && !settled) {
        await withTimeout(
          params.cdp.send("Browser.cancelDownload", { guid: activeGuid }),
          2_000,
          "Browser.cancelDownload",
        ).catch(() => undefined);
      }
      if (
        waitingForDownload &&
        params.requireDownload &&
        !activeGuid &&
        !(error instanceof DOMException && error.name === "AbortError")
      ) {
        throw new Error(
          `Clicking ref "${params.target.ref}" (${params.target.label}) did not trigger a native download within ${params.timeoutMs}ms. If the link opens inline, extract its href and call browser_download with "url" instead.`,
        );
      }
      throw error;
    } finally {
      params.cdp.off?.("Browser.downloadWillBegin", onWillBegin);
      params.cdp.off?.("Page.downloadWillBegin", onWillBegin);
      params.cdp.off?.("Browser.downloadProgress", onProgress);
      params.cdp.off?.("Page.downloadProgress", onProgress);
      if (objectId) {
        await this.releaseRemoteObject(params.cdp, objectId);
      }
      await withTimeout(
        params.cdp.send(
          domain === "Browser" ? "Browser.setDownloadBehavior" : "Page.setDownloadBehavior",
          { behavior: "default" },
        ),
        2_000,
        "restore download behavior",
      ).catch(() => undefined);
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  download(params: BrowserDownloadParams, signal?: AbortSignal): Promise<BrowserDownloadResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const hasUrl = typeof params.url === "string" && params.url.trim().length > 0;
      const hasRef = typeof params.ref === "string" && params.ref.trim().length > 0;
      if (hasUrl === hasRef) {
        throw new Error('browser_download requires exactly one of "url" or "ref".');
      }

      const timeoutMs = params.timeoutMs ?? DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS;
      const entry = await this.resolveTabInternal(params.tabId, false, signal);
      const cdp = await this.ensureTabCdpReady(entry);

      if (hasUrl) {
        const targetUrl = params.url!.trim();
        const uaVal = await this.evaluateInTab(
          cdp,
          "navigator.userAgent",
          Math.min(this.actionTimeoutMs, 2_000),
          signal,
        ).catch(() => undefined);
        const userAgent = typeof uaVal === "string" ? uaVal : undefined;
        return downloadUrlWithCookies({
          initialUrl: targetUrl,
          referer: entry.adapter.getUrl(),
          ...(userAgent ? { userAgent } : {}),
          tabId: entry.tabId,
          downloadDir: this.downloadDir,
          ...(params.filename ? { explicitFilename: params.filename } : {}),
          policy: this.policy,
          ...(this.downloadConfig ? { downloadConfig: this.downloadConfig } : {}),
          timeoutMs,
          getCookiesForUrl: async (url) => {
            try {
              const raw = await withTimeout(
                cdp.send("Network.getCookies", { urls: [url] }),
                Math.min(this.actionTimeoutMs, 5_000),
                "Network.getCookies",
                signal,
              );
              const list = readProp(raw, "cookies");
              if (!Array.isArray(list)) return "";
              const pairs: string[] = [];
              for (const item of list) {
                const name = readString(item, "name");
                const value = readString(item, "value");
                if (name !== null && value !== null) {
                  pairs.push(`${name}=${value}`);
                }
              }
              return pairs.join("; ");
            } catch {
              return "";
            }
          },
          ...(signal ? { signal } : {}),
        });
      }

      this.assertEntryUrlNotDenied(entry);
      const ref = params.ref!.trim();
      const target = entry.refMap.get(ref);
      if (!target || target.snapshotGen !== entry.snapshotGen) {
        throw new Error(
          `Unknown or expired browser ref "${ref}". Call browser_snapshot first to refresh refs.`,
        );
      }

      const result = await this.runCdpClickAndCaptureDownload({
        entry,
        cdp,
        target,
        ...(params.filename ? { explicitFilename: params.filename } : {}),
        timeoutMs,
        requireDownload: true,
        ...(signal ? { signal } : {}),
      });
      if (!result) {
        throw new Error(`Download for ref "${ref}" did not complete.`);
      }
      return result;
    });
  }

  uploadFiles(params: BrowserUploadParams, signal?: AbortSignal): Promise<BrowserUploadResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(params.tabId, true, signal);
      this.assertEntryUrlNotDenied(entry);
      const cdp = await this.ensureTabCdpReady(entry);

      const validated = validateUploadPaths({
        paths: params.paths,
        ...(this.pathPolicy ? { pathPolicy: this.pathPolicy } : {}),
        profileDir: this.hostAdapter.profileDir ?? null,
        ...(this.uploadConfig ? { uploadConfig: this.uploadConfig } : {}),
      });
      const resolvedPaths = validated.map((f) => f.path);

      const target = entry.refMap.get(params.ref);
      if (!target || target.snapshotGen !== entry.snapshotGen) {
        throw new Error(
          `Unknown or expired browser ref "${params.ref}". Call browser_snapshot first to refresh refs.`,
        );
      }

      const objectId = await this.resolveNodeObjectId(cdp, target, signal);
      try {
        const metaRaw = await withTimeout(
          cdp.send("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: `function() {
              if (!this.isConnected) return { connected: false, isFileInput: false };
              const tag = this.tagName.toLowerCase();
              const type = (this.getAttribute("type") || "").toLowerCase();
              return { connected: true, isFileInput: tag === "input" && type === "file" };
            }`,
            returnByValue: true,
          }),
          this.actionTimeoutMs,
          "uploadInspect",
          signal,
        );
        const metaVal = parseEvalValue(metaRaw);
        if (readProp(metaVal, "connected") !== true) {
          throw new Error(
            `Element for ref "${params.ref}" (${target.label}) was detached before uploading. Call browser_snapshot again.`,
          );
        }

        throwIfAborted(signal);
        if (readProp(metaVal, "isFileInput") === true) {
          await withTimeout(
            cdp.send("DOM.setFileInputFiles", {
              backendNodeId: target.backendDOMNodeId,
              files: resolvedPaths,
            }),
            this.actionTimeoutMs,
            "DOM.setFileInputFiles",
            signal,
          );
        } else {
          let resolveChooser!: (backendNodeId: number) => void;
          let rejectChooser!: (err: Error) => void;
          const chooserPromise = new Promise<number>((resolve, reject) => {
            resolveChooser = resolve;
            rejectChooser = reject;
          });
          const onChooserOpened = (payload: unknown): void => {
            const backendNodeId = readNumber(payload, "backendNodeId");
            if (backendNodeId !== null && backendNodeId > 0) {
              resolveChooser(backendNodeId);
            } else {
              rejectChooser(
                new Error("File chooser opened without a valid backendNodeId in CDP event."),
              );
            }
          };

          await withTimeout(
            cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }),
            this.actionTimeoutMs,
            "Page.setInterceptFileChooserDialog",
            signal,
          );
          cdp.on?.("Page.fileChooserOpened", onChooserOpened);
          try {
            const { x, y } = await this.getElementCenter(cdp, target, objectId, signal);
            await withTimeout(
              cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }),
              this.actionTimeoutMs,
              "mouseMoved",
              signal,
            );
            await withTimeout(
              cdp.send("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x,
                y,
                button: "left",
                clickCount: 1,
              }),
              this.actionTimeoutMs,
              "mousePressed",
              signal,
            );
            await withTimeout(
              cdp.send("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x,
                y,
                button: "left",
                clickCount: 1,
              }),
              this.actionTimeoutMs,
              "mouseReleased",
              signal,
            );
            const chosenNodeId = await withTimeout(
              chooserPromise,
              this.actionTimeoutMs,
              "Page.fileChooserOpened",
              signal,
            );
            await withTimeout(
              cdp.send("DOM.setFileInputFiles", {
                backendNodeId: chosenNodeId,
                files: resolvedPaths,
              }),
              this.actionTimeoutMs,
              "DOM.setFileInputFiles",
              signal,
            );
          } finally {
            cdp.off?.("Page.fileChooserOpened", onChooserOpened);
            await cdp
              .send("Page.setInterceptFileChooserDialog", { enabled: false })
              .catch(() => undefined);
          }
        }
      } finally {
        await this.releaseRemoteObject(cdp, objectId);
      }

      return {
        tabId: entry.tabId,
        url: entry.adapter.getUrl(),
        title: entry.adapter.getTitle(),
        ref: params.ref,
        files: validated,
      };
    });
  }

  requestHumanAuth(
    params: BrowserRequestAuthParams,
    onPromptReady: (info: { readonly loginUrl: string; readonly reason?: string }) => void,
    signal?: AbortSignal,
  ): Promise<BrowserRequestAuthResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const urlDecision = evaluateBrowserUrlPolicy(params.loginUrl, this.policy);
      if (urlDecision.decision === "deny") {
        throw new Error(`Login URL blocked by browser policy: ${urlDecision.reason}`);
      }

      await this.ensureRunningInternal("headed", signal);
      const entry = await this.resolveTabInternal(undefined, true, signal);
      const cdp = await this.ensureTabCdpReady(entry);
      await entry.adapter.focus();

      const waiter = this.createPageEventWaiter(
        cdp,
        "Page.domContentEventFired",
        this.actionTimeoutMs,
        signal,
      );
      try {
        const navRaw = await withTimeout(
          cdp.send("Page.navigate", { url: params.loginUrl }),
          this.actionTimeoutMs,
          "Page.navigate",
          signal,
        );
        const errorText = readString(navRaw, "errorText");
        if (errorText) {
          throw new Error(`Navigation failed: ${errorText}`);
        }
        await waiter.promise;
      } finally {
        waiter.cancel();
      }

      const successRegex =
        params.successUrlPattern !== undefined && params.successUrlPattern.length > 0
          ? validateSafeRegexPattern(params.successUrlPattern)
          : null;

      const initialNormalizedUrl = entry.adapter.getUrl();
      onPromptReady({
        loginUrl: params.loginUrl,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
      });

      const timeoutMs = params.timeoutMs ?? DEFAULT_AUTH_WAIT_TIMEOUT_MS;
      const deadline = Date.now() + timeoutMs;
      let stableMatchCount = 0;
      let lastMatchedUrl = "";

      await waitWithAbort(800, signal);

      while (Date.now() < deadline) {
        throwIfAborted(signal);
        if (entry.adapter.isClosed()) {
          return {
            authenticated: false,
            timedOut: false,
            tabId: entry.tabId,
            currentUrl: "",
            title: "",
          };
        }

        const currentUrl = entry.adapter.getUrl();
        const title = entry.adapter.getTitle();
        let matched = false;
        if (successRegex) {
          successRegex.lastIndex = 0;
          matched =
            currentUrl !== initialNormalizedUrl &&
            successRegex.test(currentUrl.slice(0, MAX_REGEX_SAMPLE_CHARS));
        } else {
          const leftLoginUrl =
            currentUrl !== params.loginUrl &&
            currentUrl !== initialNormalizedUrl &&
            currentUrl !== "about:blank";
          if (leftLoginUrl) {
            const textSample = await this.safeTabTextSample(cdp, 2_000, signal);
            if (textSample !== null) {
              matched = !detectAuthSuspectedExpired(currentUrl, title, textSample).suspected;
            }
          }
        }

        if (matched) {
          if (currentUrl === lastMatchedUrl) {
            stableMatchCount++;
          } else {
            lastMatchedUrl = currentUrl;
            stableMatchCount = 1;
          }
          if (stableMatchCount >= 2) {
            entry.authSuspectedExpired = false;
            return {
              authenticated: true,
              timedOut: false,
              tabId: entry.tabId,
              currentUrl,
              title,
            };
          }
        } else {
          stableMatchCount = 0;
          lastMatchedUrl = "";
        }
        await waitWithAbort(600, signal);
      }

      const finalUrl = entry.adapter.isClosed() ? "" : entry.adapter.getUrl();
      const finalTitle = entry.adapter.isClosed() ? "" : entry.adapter.getTitle();
      entry.authSuspectedExpired = true;
      return {
        authenticated: false,
        timedOut: true,
        tabId: entry.tabId,
        currentUrl: finalUrl,
        title: finalTitle,
      };
    });
  }

  close(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    return this.runSerialized(async () => {
      this.unsubscribeHostEvents();
      for (const entry of [...this.tabs.values()]) {
        await this.detachTabCdp(entry);
        if (!entry.adapter.isClosed()) {
          try {
            await entry.adapter.close();
          } catch {
            void 0;
          }
        }
      }
      this.tabs.clear();
      this.activeTabId = null;
      this.running = false;
      this.panelVisible = false;
      if (this.hostAdapter.setPanelVisible) {
        try {
          await this.hostAdapter.setPanelVisible(false);
        } catch {
          void 0;
        }
      }
    });
  }

  dispose(): Promise<void> {
    return this.runSerialized(async () => {
      this.unsubscribeHostEvents();
      for (const entry of [...this.tabs.values()]) {
        await this.detachTabCdp(entry);
      }
      this.tabs.clear();
      this.activeTabId = null;
      this.running = false;
      this.panelVisible = false;
      if (this.hostAdapter.dispose) {
        try {
          await this.hostAdapter.dispose();
        } catch {
          void 0;
        }
      }
    });
  }
}
