import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, CDPSession, Locator, Page } from "playwright-core";
import { DEFAULT_MAX_IMAGE_BYTES, validateImageBytes } from "../../runtime/image-validation.ts";
import {
  buildPersistentLaunchArgs,
  DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS,
  detectBrowserExecutablePath,
} from "./chrome-launcher.ts";
import {
  detectAuthSuspectedExpired,
  evaluateBrowserUrlPolicy,
  validateSafeRegexPattern,
} from "./policy.ts";
import {
  DEFAULT_TAB_GROUP_COLOR,
  DEFAULT_TAB_GROUP_TITLE,
  TabGroupBridge,
} from "./tab-group-bridge.ts";
import type { CdpSessionLike } from "./tab-group-bridge.ts";
import type {
  BrowserBackend,
  BrowserClickParams,
  BrowserClickResult,
  BrowserExtractedItem,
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
  ChromeCdpConfig,
  DomExtractFilter,
  FilteredExtractResult,
} from "./types.ts";

export const DEFAULT_BROWSER_ACTION_TIMEOUT_MS = 15_000;
export const DEFAULT_BROWSER_MAX_SNAPSHOT_CHARS = 24_000;
export const DEFAULT_EXTRACT_CHUNK_LIMIT = 40;
export const MAX_EXTRACT_CHUNK_LIMIT = 100;
export const DEFAULT_AUTH_WAIT_TIMEOUT_MS = 180_000;
export const MAX_EXTRACT_SCAN_NODES = 2_000;
export const MAX_EXTRACT_TABLE_CELLS_PER_ROW = 100;
export const MAX_EXTRACT_ITEM_CHARS = 1_000;
export const MAX_EXTRACT_TOTAL_CHARS = 128_000;
export const MAX_REGEX_SAMPLE_CHARS = 2_000;

export type InteractiveAriaRole =
  | "link"
  | "button"
  | "textbox"
  | "searchbox"
  | "combobox"
  | "listbox"
  | "option"
  | "checkbox"
  | "radio"
  | "switch"
  | "tab"
  | "menuitem"
  | "menuitemcheckbox"
  | "menuitemradio"
  | "slider"
  | "spinbutton"
  | "treeitem";

const INTERACTIVE_ROLE_LOOKUP: Readonly<Record<string, InteractiveAriaRole>> = {
  link: "link",
  button: "button",
  textbox: "textbox",
  searchbox: "searchbox",
  combobox: "combobox",
  listbox: "listbox",
  option: "option",
  checkbox: "checkbox",
  radio: "radio",
  switch: "switch",
  tab: "tab",
  menuitem: "menuitem",
  menuitemcheckbox: "menuitemcheckbox",
  menuitemradio: "menuitemradio",
  slider: "slider",
  spinbutton: "spinbutton",
  treeitem: "treeitem",
};

export interface AriaRefTarget {
  readonly ref: string;
  readonly snapshotGen: number;
  readonly role: InteractiveAriaRole;
  readonly name?: string;
  readonly nth: number;
  readonly label: string;
}

export interface AnnotatedAriaSnapshot {
  readonly treeText: string;
  readonly refs: ReadonlyMap<string, AriaRefTarget>;
  readonly truncated: boolean;
}

interface ManagedTabEntry {
  readonly tabId: string;
  readonly page: Page;
  refMap: ReadonlyMap<string, AriaRefTarget>;
  snapshotGen: number;
  authSuspectedExpired: boolean;
  cdpSession: CDPSession | null;
}

const ARIA_LINE_RE = /^(\s*-\s+)([a-z]+)(?:\s+"((?:\\.|[^"\\])*)")?(.*)$/;

function unescapeYamlDoubleQuoted(raw: string): string {
  try {
    const decoded: unknown = JSON.parse(`"${raw}"`);
    return typeof decoded === "string" ? decoded : raw;
  } catch {
    return raw.replace(/\\(.)/g, "$1");
  }
}

export function annotateAriaSnapshot(
  rawYaml: string,
  maxChars = DEFAULT_BROWSER_MAX_SNAPSHOT_CHARS,
  snapshotGen = 1,
): AnnotatedAriaSnapshot {
  const lines = rawYaml.split(/\r?\n/);
  const roleNameCounters = new Map<string, number>();
  const keptLines: string[] = [];
  const refs = new Map<string, AriaRefTarget>();
  let seq = 0;
  let totalLen = 0;
  let truncated = false;

  for (const line of lines) {
    let nextLine = line;
    let pendingTarget: AriaRefTarget | null = null;
    const match = ARIA_LINE_RE.exec(line);
    if (match) {
      const prefix = match[1] ?? "";
      const rawRole = match[2] ?? "";
      const rawName = match[3];
      const rest = match[4] ?? "";
      const role = INTERACTIVE_ROLE_LOOKUP[rawRole];
      if (role) {
        const name = rawName !== undefined ? unescapeYamlDoubleQuoted(rawName) : undefined;
        const countKey = `${role}\0${name !== undefined ? `named:${name}` : "unnamed"}`;
        const nth = roleNameCounters.get(countKey) ?? 0;
        roleNameCounters.set(countKey, nth + 1);

        const ref = `g${snapshotGen}_e${++seq}`;
        const label = name !== undefined ? `${role} "${name}"` : role;
        pendingTarget = {
          ref,
          snapshotGen,
          role,
          ...(name !== undefined ? { name } : {}),
          nth,
          label,
        };

        const trimmedEnd = rest.trimEnd();
        const hasTrailingColon = trimmedEnd.endsWith(":");
        const bodyWithoutColon = hasTrailingColon ? trimmedEnd.slice(0, -1) : trimmedEnd;
        const namePart = rawName !== undefined ? ` "${rawName}"` : "";
        nextLine = `${prefix}${rawRole}${namePart}${bodyWithoutColon} [ref=${ref}]${hasTrailingColon ? ":" : ""}`;
      }
    }

    const projectedLen = totalLen + (keptLines.length > 0 ? 1 : 0) + nextLine.length;
    if (projectedLen > maxChars) {
      truncated = true;
      break;
    }

    keptLines.push(nextLine);
    totalLen = projectedLen;
    if (pendingTarget) {
      refs.set(pendingTarget.ref, pendingTarget);
    }
  }

  const joined = keptLines.join("\n");
  if (!truncated) {
    return { treeText: joined, refs, truncated: false };
  }

  const clipped = `${joined}\n... [snapshot truncated at ${maxChars} chars; use browser_extract with cssSelector/xpath/regex for targeted reading]`;
  return { treeText: clipped, refs, truncated: true };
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

function resolveRefLocator(page: Page, target: AriaRefTarget): Locator {
  if (target.name !== undefined) {
    return page.getByRole(target.role, { name: target.name, exact: true }).nth(target.nth);
  }
  return page.getByRole(target.role, { name: /^$/ }).nth(target.nth);
}

async function safePageTitle(page: Page): Promise<string> {
  try {
    return await page.title();
  } catch {
    return "";
  }
}

async function safePageTextSample(page: Page, maxChars = 2_000): Promise<string> {
  try {
    return await page.evaluate((limit: number) => {
      const text = document.body?.innerText ?? "";
      return text.slice(0, limit);
    }, maxChars);
  } catch {
    return "";
  }
}

function wrapPlaywrightBrowserCdp(browser: Browser): {
  newBrowserCDPSession(): Promise<CdpSessionLike>;
} {
  return {
    newBrowserCDPSession: async () => {
      const session = await browser.newBrowserCDPSession();
      const sendRaw = session.send.bind(session) as (
        method: string,
        params?: Record<string, unknown>,
      ) => Promise<unknown>;
      const onRaw = session.on.bind(session) as (
        event: string,
        listener: (payload: unknown) => void,
      ) => void;
      const offRaw = session.off.bind(session) as (
        event: string,
        listener: (payload: unknown) => void,
      ) => void;
      return {
        send: (method, params) => sendRaw(method, params),
        on: (event, listener) => onRaw(event, listener),
        off: (event, listener) => offRaw(event, listener),
        detach: () => session.detach(),
      };
    },
  };
}

export class PlaywrightCdpBackend implements BrowserBackend {
  readonly backendName = "playwright-cdp";

  private readonly profileDir: string;
  private readonly defaultMode: BrowserLaunchMode;
  private readonly launchTimeoutMs: number;
  private readonly actionTimeoutMs: number;
  private readonly maxImageBytes: number;
  private readonly maxSnapshotChars: number;
  private readonly policy: BrowserPolicyConfig;
  private readonly tabGroupBridge: TabGroupBridge;

  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private guardCdp: CDPSession | null = null;
  private currentLaunchMode: BrowserLaunchMode | null = null;
  private readonly tabs = new Map<string, ManagedTabEntry>();
  private readonly pageToTabId = new WeakMap<Page, string>();
  private activeTabId: string | null = null;
  private tabSeq = 0;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(private readonly config: ChromeCdpConfig) {
    this.profileDir = path.resolve(config.profileDir);
    this.defaultMode = config.defaultMode ?? "headless";
    this.launchTimeoutMs = config.launchTimeoutMs ?? DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS;
    this.actionTimeoutMs = config.actionTimeoutMs ?? DEFAULT_BROWSER_ACTION_TIMEOUT_MS;
    this.maxImageBytes = config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    this.maxSnapshotChars = config.maxSnapshotChars ?? DEFAULT_BROWSER_MAX_SNAPSHOT_CHARS;
    this.policy = config.policy ?? {};
    this.tabGroupBridge = new TabGroupBridge(config.tabGroup);
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const task = this.opQueue.then(work);
    this.opQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private isConnected(): boolean {
    if (!this.context) return false;
    if (this.browser && !this.browser.isConnected()) return false;
    return true;
  }

  private pruneClosedTabs(): void {
    for (const [id, entry] of [...this.tabs.entries()]) {
      if (entry.page.isClosed()) {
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

  private assertPageUrlNotDenied(page: Page): void {
    const currentUrl = page.url();
    if (!currentUrl || currentUrl === "about:blank") return;
    const decision = evaluateBrowserUrlPolicy(currentUrl, this.policy);
    if (decision.decision === "deny") {
      throw new Error(`Browser page URL blocked by policy: ${decision.reason}`);
    }
  }

  private async installBrowserFetchGuard(browser: Browser): Promise<CDPSession> {
    const cdp = await browser.newBrowserCDPSession();
    cdp.on("Fetch.requestPaused", (event) => {
      const requestId = event.requestId;
      const reqUrl = event.request.url;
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
    });
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
    });
    return cdp;
  }

  private registerPage(page: Page, makeActive: boolean): ManagedTabEntry {
    const existingId = this.pageToTabId.get(page);
    if (existingId) {
      const existing = this.tabs.get(existingId);
      if (existing) {
        if (makeActive) this.activeTabId = existingId;
        return existing;
      }
    }

    const tabId = `t${++this.tabSeq}`;
    const entry: ManagedTabEntry = {
      tabId,
      page,
      refMap: new Map(),
      snapshotGen: 0,
      authSuspectedExpired: false,
      cdpSession: null,
    };
    this.tabs.set(tabId, entry);
    this.pageToTabId.set(page, tabId);
    if (makeActive || this.activeTabId === null) {
      this.activeTabId = tabId;
    }

    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        entry.refMap = new Map();
        entry.snapshotGen++;
      }
    });

    page.on("close", () => {
      const cdp = entry.cdpSession;
      entry.cdpSession = null;
      if (cdp) {
        void cdp.detach().catch(() => undefined);
      }
      this.tabs.delete(tabId);
      if (this.activeTabId === tabId) {
        const next = this.tabs.keys().next();
        this.activeTabId = next.done ? null : next.value;
      }
    });

    return entry;
  }

  private async openManagedPage(makeActive: boolean): Promise<ManagedTabEntry> {
    if (!this.context) {
      throw new Error("Browser context is not initialized.");
    }
    const page = await this.context.newPage();
    return this.registerPage(page, makeActive);
  }

  private async syncManagedGroup(): Promise<void> {
    this.pruneClosedTabs();
    await this.tabGroupBridge.syncTabs();
  }

  private async disconnectInternal(stopProcess: boolean): Promise<void> {
    await this.tabGroupBridge.detach();
    const context = this.context;
    const guardCdp = this.guardCdp;
    this.guardCdp = null;

    if (guardCdp) {
      await guardCdp.detach().catch(() => undefined);
    }

    for (const entry of this.tabs.values()) {
      const cdp = entry.cdpSession;
      entry.cdpSession = null;
      if (cdp) {
        await cdp.detach().catch(() => undefined);
      }
    }

    this.context = null;
    this.browser = null;
    this.currentLaunchMode = null;
    this.tabs.clear();
    this.activeTabId = null;

    if (stopProcess && context) {
      try {
        await context.close();
      } catch {
        void 0;
      }
    }
  }

  private async connectFresh(mode: BrowserLaunchMode, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const executablePath = detectBrowserExecutablePath(this.config.executablePath);
    await mkdir(this.profileDir, { recursive: true });
    throwIfAborted(signal);

    const args = buildPersistentLaunchArgs({
      enableUnsafeExtensionDebugging: this.config.tabGroup?.enabled !== false,
    });

    let context: BrowserContext | null = null;
    try {
      context = await chromium.launchPersistentContext(this.profileDir, {
        executablePath,
        headless: mode === "headless",
        args: [...args],
        timeout: this.launchTimeoutMs,
      });
      throwIfAborted(signal);

      const activeContext = context;
      const browser = activeContext.browser();
      if (!browser) {
        throw new Error("Playwright persistent context did not expose a browser instance.");
      }

      const guardCdp = await this.installBrowserFetchGuard(browser);
      this.guardCdp = guardCdp;
      this.context = activeContext;
      this.browser = browser;
      this.currentLaunchMode = mode;

      activeContext.on("close", () => {
        if (this.context === activeContext) {
          this.context = null;
          this.browser = null;
          this.guardCdp = null;
          this.currentLaunchMode = null;
          this.tabs.clear();
          this.activeTabId = null;
        }
      });

      activeContext.on("page", (popupPage) => {
        if (popupPage.isClosed()) return;
        this.registerPage(popupPage, false);
      });

      for (const page of activeContext.pages()) {
        if (!page.isClosed()) {
          this.registerPage(page, false);
        }
      }
      if (this.tabs.size === 0) {
        await this.openManagedPage(true);
      }

      await this.tabGroupBridge.attach(wrapPlaywrightBrowserCdp(browser));
      await this.syncManagedGroup();
    } catch (error) {
      if (context) {
        try {
          await context.close();
        } catch {
          void 0;
        }
      }
      await this.disconnectInternal(false);
      throw error;
    }
  }

  private async ensureRunningInternal(
    mode: BrowserLaunchMode,
    signal?: AbortSignal,
  ): Promise<BrowserStatusView> {
    throwIfAborted(signal);

    if (this.isConnected()) {
      if (this.currentLaunchMode === mode) {
        return this.getStatus();
      }

      const urlsToRestore = [...this.tabs.values()]
        .map((entry) => entry.page.url())
        .filter((u) => {
          if (!u.startsWith("http://") && !u.startsWith("https://")) return false;
          return evaluateBrowserUrlPolicy(u, this.policy).decision !== "deny";
        });

      await this.disconnectInternal(true);
      await this.connectFresh(mode, signal);

      if (urlsToRestore.length > 0 && this.context) {
        const alreadyOpenUrls = new Set(
          [...this.tabs.values()].map((entry) => entry.page.url()),
        );
        let reusedBlank = false;
        for (const targetUrl of urlsToRestore) {
          throwIfAborted(signal);
          if (alreadyOpenUrls.has(targetUrl)) continue;
          const blankEntry = !reusedBlank
            ? [...this.tabs.values()].find((e) => e.page.url() === "about:blank")
            : undefined;
          const entry = blankEntry
            ? ((reusedBlank = true), blankEntry)
            : await this.openManagedPage(false);
          try {
            await entry.page.goto(targetUrl, {
              waitUntil: "domcontentloaded",
              timeout: this.actionTimeoutMs,
            });
            alreadyOpenUrls.add(targetUrl);
          } catch {
            void 0;
          }
        }
        await this.syncManagedGroup();
      }
      return this.getStatus();
    }

    await this.disconnectInternal(false);
    await this.connectFresh(mode, signal);
    return this.getStatus();
  }

  private async resolveTabInternal(
    tabId: string | undefined,
    updateActive: boolean,
    signal?: AbortSignal,
  ): Promise<ManagedTabEntry> {
    if (!this.isConnected()) {
      await this.ensureRunningInternal(this.defaultMode, signal);
    }
    this.pruneClosedTabs();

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
      return found;
    }

    if (this.activeTabId) {
      const active = this.tabs.get(this.activeTabId);
      if (active) return active;
    }

    const entry = await this.openManagedPage(true);
    await this.syncManagedGroup();
    return entry;
  }

  getTabUrl(tabId?: string): string | null {
    this.pruneClosedTabs();
    const key = tabId ?? this.activeTabId;
    if (!key) return null;
    const entry = this.tabs.get(key);
    return entry ? entry.page.url() : null;
  }

  async getNavigationTargetUrl(
    action: Exclude<BrowserNavigationAction, "goto">,
    tabId?: string,
  ): Promise<string | null> {
    this.pruneClosedTabs();
    const key = tabId ?? this.activeTabId;
    if (!key) return null;
    const entry = this.tabs.get(key);
    if (!entry || entry.page.isClosed()) return null;
    if (action === "reload") {
      return entry.page.url() || null;
    }
    if (!this.context) return null;
    try {
      const cdp = entry.cdpSession ?? (await this.context.newCDPSession(entry.page));
      entry.cdpSession = cdp;
      const history = await cdp.send("Page.getNavigationHistory");
      const delta = action === "back" ? -1 : 1;
      const targetIndex = history.currentIndex + delta;
      const target = history.entries[targetIndex];
      return target?.url ?? null;
    } catch {
      return null;
    }
  }

  getStatus(): BrowserStatusView {
    this.pruneClosedTabs();
    const groupState = this.tabGroupBridge.getState();
    const activeEntry = this.activeTabId ? (this.tabs.get(this.activeTabId) ?? null) : null;
    return {
      running: this.isConnected(),
      backendName: this.backendName,
      mode: this.isConnected() ? this.currentLaunchMode : null,
      profileDir: this.profileDir,
      tabGroupStatus: groupState.status,
      tabGroupTitle: groupState.title || DEFAULT_TAB_GROUP_TITLE,
      tabGroupColor: groupState.color || DEFAULT_TAB_GROUP_COLOR,
      ...(groupState.reason !== undefined ? { tabGroupReason: groupState.reason } : {}),
      tabCount: this.tabs.size,
      activeTab: activeEntry
        ? {
            tabId: activeEntry.tabId,
            url: activeEntry.page.url(),
            title: "",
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

      let entry: ManagedTabEntry;
      if (params.newTab) {
        if (!this.isConnected()) {
          await this.ensureRunningInternal(this.defaultMode, signal);
        }
        entry = await this.openManagedPage(true);
      } else {
        entry = await this.resolveTabInternal(params.tabId, true, signal);
      }

      switch (action) {
        case "goto": {
          if (!params.url) {
            throw new Error('Argument "url" is required for browser_navigate action "goto".');
          }
          const urlDecision = evaluateBrowserUrlPolicy(params.url, this.policy);
          if (urlDecision.decision === "deny") {
            throw new Error(`Navigation blocked by browser policy: ${urlDecision.reason}`);
          }
          await entry.page.goto(params.url, {
            waitUntil: params.waitUntil ?? "domcontentloaded",
            timeout,
          });
          break;
        }
        case "back":
          await entry.page.goBack({
            waitUntil: params.waitUntil ?? "domcontentloaded",
            timeout,
          });
          break;
        case "forward":
          await entry.page.goForward({
            waitUntil: params.waitUntil ?? "domcontentloaded",
            timeout,
          });
          break;
        case "reload":
          this.assertPageUrlNotDenied(entry.page);
          await entry.page.reload({
            waitUntil: params.waitUntil ?? "domcontentloaded",
            timeout,
          });
          break;
      }

      throwIfAborted(signal);
      entry.refMap = new Map();
      entry.snapshotGen++;
      await this.syncManagedGroup();
      this.assertPageUrlNotDenied(entry.page);

      const currentUrl = entry.page.url();
      const title = await safePageTitle(entry.page);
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
      this.assertPageUrlNotDenied(entry.page);

      const rawYaml = await entry.page.locator(":root").ariaSnapshot({
        timeout: this.actionTimeoutMs,
      });
      throwIfAborted(signal);
      this.assertPageUrlNotDenied(entry.page);

      const nextGen = entry.snapshotGen + 1;
      const annotated = annotateAriaSnapshot(rawYaml, this.maxSnapshotChars, nextGen);
      entry.snapshotGen = nextGen;
      entry.refMap = annotated.refs;

      const url = entry.page.url();
      const title = await safePageTitle(entry.page);
      const authCheck = detectAuthSuspectedExpired(url, title, annotated.treeText);
      entry.authSuspectedExpired = authCheck.suspected;

      return {
        tabId: entry.tabId,
        url,
        title,
        treeText: annotated.treeText,
        refCount: annotated.refs.size,
        truncated: annotated.truncated,
        authSuspectedExpired: authCheck.suspected,
        authSignals: authCheck.signals,
      };
    });
  }

  extractFiltered(filter: DomExtractFilter, signal?: AbortSignal): Promise<FilteredExtractResult> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(filter.tabId, false, signal);
      this.assertPageUrlNotDenied(entry.page);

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

      const querySpec = filter.xpath
        ? { kind: "xpath" as const, expr: filter.xpath }
        : {
            kind: "css" as const,
            expr:
              filter.cssSelector && filter.cssSelector.trim().length > 0
                ? filter.cssSelector.trim()
                : "body",
          };

      const extracted = await entry.page.evaluate(
        (params: {
          readonly query: { readonly kind: "css" | "xpath"; readonly expr: string };
          readonly mode: BrowserExtractMode;
          readonly maxNodes: number;
          readonly maxCellsPerRow: number;
          readonly maxItemChars: number;
          readonly maxTotalChars: number;
        }) => {
          let totalChars = 0;
          let budgetExceeded = false;
          const clip = (text: string): string =>
            text.length > params.maxItemChars ? `${text.slice(0, params.maxItemChars)}...` : text;
          const consumeBudget = (len: number): boolean => {
            if (totalChars + len > params.maxTotalChars) {
              budgetExceeded = true;
              return false;
            }
            totalChars += len;
            return true;
          };

          const rootElements: Element[] = [];
          if (params.query.kind === "xpath") {
            const iter = document.evaluate(
              params.query.expr,
              document,
              null,
              XPathResult.ORDERED_NODE_ITERATOR_TYPE,
              null,
            );
            let node = iter.iterateNext();
            while (node) {
              if (node instanceof Element) {
                if (rootElements.length >= params.maxNodes) {
                  budgetExceeded = true;
                  break;
                }
                rootElements.push(node);
              }
              node = iter.iterateNext();
            }
          } else {
            const matched = document.querySelectorAll(params.query.expr);
            const limit = Math.min(matched.length, params.maxNodes);
            if (matched.length > params.maxNodes) {
              budgetExceeded = true;
            }
            for (let i = 0; i < limit; i++) {
              const el = matched.item(i);
              if (el) rootElements.push(el);
            }
          }

          if (params.mode === "table_rows") {
            const rows: string[][] = [];
            let scannedRows = 0;
            const collectRow = (tr: Element): boolean => {
              if (++scannedRows > params.maxNodes) {
                budgetExceeded = true;
                return false;
              }
              const cellNodes = tr.querySelectorAll(":scope > th, :scope > td");
              const cellLimit = Math.min(cellNodes.length, params.maxCellsPerRow);
              if (cellNodes.length > params.maxCellsPerRow) {
                budgetExceeded = true;
              }
              const cells: string[] = [];
              let hasText = false;
              let rowCost = 0;
              for (let c = 0; c < cellLimit; c++) {
                const cell = cellNodes.item(c);
                const text = clip((cell?.textContent ?? "").replace(/\s+/g, " ").trim());
                if (text.length > 0) hasText = true;
                rowCost += text.length + 2;
                cells.push(text);
              }
              if (hasText) {
                if (!consumeBudget(rowCost)) return false;
                rows.push(cells);
              }
              return true;
            };
            for (const el of rootElements) {
              if (el.tagName.toLowerCase() === "tr") {
                if (!collectRow(el)) break;
              } else {
                const trs = el.querySelectorAll("tr");
                for (let i = 0; i < trs.length; i++) {
                  const tr = trs.item(i);
                  if (tr && !collectRow(tr)) break;
                }
                if (budgetExceeded) break;
              }
            }
            return { items: rows as BrowserExtractedItem[], budgetExceeded };
          }

          if (params.mode === "links") {
            const links: Array<{ readonly text: string; readonly href: string }> = [];
            const seen = new Set<string>();
            let scannedLinks = 0;
            const pushAnchor = (a: Element): boolean => {
              if (++scannedLinks > params.maxNodes) {
                budgetExceeded = true;
                return false;
              }
              const href = (a as HTMLAnchorElement).href ?? "";
              if (!href.startsWith("http://") && !href.startsWith("https://")) return true;
              const text = clip((a.textContent ?? "").replace(/\s+/g, " ").trim());
              const safeHref = clip(href);
              const key = `${text}\0${safeHref}`;
              if (seen.has(key)) return true;
              if (!consumeBudget(text.length + safeHref.length + 4)) return false;
              seen.add(key);
              links.push({ text, href: safeHref });
              return true;
            };
            for (const el of rootElements) {
              if (el.tagName.toLowerCase() === "a") {
                if (!pushAnchor(el)) break;
              } else {
                const anchors = el.querySelectorAll("a[href]");
                for (let i = 0; i < anchors.length; i++) {
                  const a = anchors.item(i);
                  if (a && !pushAnchor(a)) break;
                }
                if (budgetExceeded) break;
              }
            }
            return { items: links as BrowserExtractedItem[], budgetExceeded };
          }

          const lines: string[] = [];
          const maxRawPerNode = params.maxTotalChars * 2;
          for (const el of rootElements) {
            const fullText = el instanceof HTMLElement ? el.innerText : (el.textContent ?? "");
            const boundedText =
              fullText.length > maxRawPerNode
                ? ((budgetExceeded = true), fullText.slice(0, maxRawPerNode))
                : fullText;
            let start = 0;
            while (start < boundedText.length) {
              let nl = boundedText.indexOf("\n", start);
              if (nl === -1) nl = boundedText.length;
              const rawLine = boundedText.slice(start, nl);
              start = nl + 1;
              const cleaned = clip(rawLine.replace(/\s+/g, " ").trim());
              if (cleaned.length === 0) continue;
              if (!consumeBudget(cleaned.length + 1)) break;
              lines.push(cleaned);
            }
            if (budgetExceeded) break;
          }
          return { items: lines as BrowserExtractedItem[], budgetExceeded };
        },
        {
          query: querySpec,
          mode,
          maxNodes: MAX_EXTRACT_SCAN_NODES,
          maxCellsPerRow: MAX_EXTRACT_TABLE_CELLS_PER_ROW,
          maxItemChars: MAX_EXTRACT_ITEM_CHARS,
          maxTotalChars: MAX_EXTRACT_TOTAL_CHARS,
        },
      );

      throwIfAborted(signal);
      this.assertPageUrlNotDenied(entry.page);

      const matched = compiledRegex
        ? extracted.items.filter((item) => {
            compiledRegex.lastIndex = 0;
            let sample: string;
            if (typeof item === "string") {
              sample = item;
            } else if (Array.isArray(item)) {
              sample = item.join(" | ");
            } else {
              const link = item as { readonly text: string; readonly href: string };
              sample = `${link.text} ${link.href}`;
            }
            return compiledRegex.test(sample.slice(0, MAX_REGEX_SAMPLE_CHARS));
          })
        : extracted.items;

      const sliced = matched.slice(chunkOffset, chunkOffset + chunkLimit);
      const url = entry.page.url();
      const title = await safePageTitle(entry.page);

      return {
        tabId: entry.tabId,
        url,
        title,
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
      this.assertPageUrlNotDenied(entry.page);
      const mediaType = params.mediaType ?? "image/png";
      const imageType = mediaType === "image/jpeg" ? "jpeg" : "png";

      let buf: Buffer;
      if (params.ref) {
        const target = entry.refMap.get(params.ref);
        if (!target || target.snapshotGen !== entry.snapshotGen) {
          throw new Error(
            `Unknown or expired browser ref "${params.ref}". Call browser_snapshot first to refresh refs.`,
          );
        }
        const locator = resolveRefLocator(entry.page, target);
        buf = await locator.screenshot({
          type: imageType,
          timeout: this.actionTimeoutMs,
        });
      } else {
        buf = await entry.page.screenshot({
          type: imageType,
          fullPage: params.fullPage === true,
          timeout: this.actionTimeoutMs,
        });
      }

      throwIfAborted(signal);
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      validateImageBytes(bytes, mediaType, this.maxImageBytes, "browser_screenshot");

      return {
        tabId: entry.tabId,
        url: entry.page.url(),
        title: await safePageTitle(entry.page),
        image: {
          mediaType,
          dataBase64: buf.toString("base64"),
        },
        byteLength: buf.byteLength,
      };
    });
  }

  listTabs(signal?: AbortSignal): Promise<readonly BrowserTabSummary[]> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      if (!this.isConnected()) {
        return [];
      }
      this.pruneClosedTabs();
      const out: BrowserTabSummary[] = [];
      for (const entry of this.tabs.values()) {
        out.push({
          tabId: entry.tabId,
          url: entry.page.url(),
          title: await safePageTitle(entry.page),
          active: entry.tabId === this.activeTabId,
        });
      }
      return out;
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
      if (!this.isConnected()) {
        await this.ensureRunningInternal(this.defaultMode, signal);
      }
      const entry = await this.openManagedPage(true);
      if (url) {
        await entry.page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: this.actionTimeoutMs,
        });
      }
      await this.syncManagedGroup();
      this.assertPageUrlNotDenied(entry.page);
      return {
        tabId: entry.tabId,
        url: entry.page.url(),
        title: await safePageTitle(entry.page),
        active: true,
      };
    });
  }

  switchTab(tabId: string, signal?: AbortSignal): Promise<BrowserTabSummary> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(tabId, true, signal);
      await entry.page.bringToFront();
      await this.syncManagedGroup();
      return {
        tabId: entry.tabId,
        url: entry.page.url(),
        title: await safePageTitle(entry.page),
        active: true,
      };
    });
  }

  closeTab(tabId: string, signal?: AbortSignal): Promise<void> {
    return this.runSerialized(async () => {
      throwIfAborted(signal);
      const entry = await this.resolveTabInternal(tabId, false, signal);
      await entry.page.close();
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
      this.assertPageUrlNotDenied(entry.page);

      const target = entry.refMap.get(params.ref);
      if (!target || target.snapshotGen !== entry.snapshotGen) {
        throw new Error(
          `Unknown or expired browser ref "${params.ref}". Call browser_snapshot first to refresh refs.`,
        );
      }

      const locator = resolveRefLocator(entry.page, target);
      const handle = await locator.elementHandle({ timeout: this.actionTimeoutMs });
      if (!handle) {
        throw new Error(
          `Element for ref "${params.ref}" (${target.label}) is no longer attached. Call browser_snapshot again.`,
        );
      }

      const action = params.action ?? "click";
      try {
        throwIfAborted(signal);
        if (action === "hover") {
          await handle.hover({ timeout: this.actionTimeoutMs });
        } else {
          await handle.click({ timeout: this.actionTimeoutMs });
        }
      } finally {
        await handle.dispose().catch(() => undefined);
      }

      return {
        tabId: entry.tabId,
        url: entry.page.url(),
        title: await safePageTitle(entry.page),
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
      this.assertPageUrlNotDenied(entry.page);

      const target = entry.refMap.get(params.ref);
      if (!target || target.snapshotGen !== entry.snapshotGen) {
        throw new Error(
          `Unknown or expired browser ref "${params.ref}". Call browser_snapshot first to refresh refs.`,
        );
      }

      const locator = resolveRefLocator(entry.page, target);
      const handle = await locator.elementHandle({ timeout: this.actionTimeoutMs });
      if (!handle) {
        throw new Error(
          `Element for ref "${params.ref}" (${target.label}) is no longer attached. Call browser_snapshot again.`,
        );
      }

      try {
        const fieldMeta = await handle.evaluate((el) => ({
          connected: el.isConnected,
          tag: el.tagName.toLowerCase(),
          type: (el.getAttribute("type") ?? "").toLowerCase(),
          autocomplete: (el.getAttribute("autocomplete") ?? "").toLowerCase(),
        }));

        if (!fieldMeta.connected) {
          throw new Error(
            `Element for ref "${params.ref}" (${target.label}) was detached before filling. Call browser_snapshot again.`,
          );
        }

        if (
          (fieldMeta.tag === "input" && fieldMeta.type === "password") ||
          fieldMeta.autocomplete.includes("password")
        ) {
          throw new Error(
            `Refused to fill password field (${target.label}). Never pass passwords through agent tools; call browser_request_auth to let the user authenticate manually.`,
          );
        }

        throwIfAborted(signal);
        if (params.selectOption || fieldMeta.tag === "select") {
          await handle.selectOption(params.value, { timeout: this.actionTimeoutMs });
        } else {
          if (params.clear !== false) {
            await handle.fill(params.value, { timeout: this.actionTimeoutMs });
          } else {
            await handle.focus();
            await handle.type(params.value, { timeout: this.actionTimeoutMs });
          }
          if (params.pressEnter) {
            await handle.press("Enter", { timeout: this.actionTimeoutMs });
          }
        }
      } finally {
        await handle.dispose().catch(() => undefined);
      }

      return {
        tabId: entry.tabId,
        url: entry.page.url(),
        title: await safePageTitle(entry.page),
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
      this.assertPageUrlNotDenied(entry.page);

      const actions: string[] = [];

      if (params.key && params.key.trim().length > 0) {
        const activeIsPassword = await entry.page.evaluate(() => {
          let el: Element | null = document.activeElement;
          for (let depth = 0; depth < 8 && el; depth++) {
            if (el.shadowRoot && el.shadowRoot.activeElement) {
              el = el.shadowRoot.activeElement;
              continue;
            }
            if (el.tagName.toLowerCase() === "iframe") {
              try {
                const frameDoc = (el as HTMLIFrameElement).contentDocument;
                if (frameDoc?.activeElement) {
                  el = frameDoc.activeElement;
                  continue;
                }
              } catch {
                break;
              }
            }
            break;
          }
          if (!el) return false;
          const tag = el.tagName.toLowerCase();
          const type = (el.getAttribute("type") ?? "").toLowerCase();
          const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
          return (tag === "input" && type === "password") || autocomplete.includes("password");
        });
        if (activeIsPassword) {
          throw new Error(
            "Refused to send keyboard input while a password field is focused. Use browser_request_auth for manual sign-in.",
          );
        }
        await entry.page.keyboard.press(params.key.trim());
        actions.push(`key=${params.key.trim()}`);
      }
      if (params.deltaX !== undefined || params.deltaY !== undefined) {
        const dx = params.deltaX ?? 0;
        const dy = params.deltaY ?? 0;
        await entry.page.mouse.wheel(dx, dy);
        actions.push(`scroll=(${dx},${dy})`);
      }
      if (actions.length === 0) {
        throw new Error('browser_press_key requires at least one of "key", "deltaX", or "deltaY".');
      }

      return {
        tabId: entry.tabId,
        url: entry.page.url(),
        title: await safePageTitle(entry.page),
        summary: actions.join(", "),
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
      await entry.page.bringToFront();
      await entry.page.goto(params.loginUrl, {
        waitUntil: "domcontentloaded",
        timeout: this.actionTimeoutMs,
      });
      await this.syncManagedGroup();

      const successRegex =
        params.successUrlPattern !== undefined && params.successUrlPattern.length > 0
          ? validateSafeRegexPattern(params.successUrlPattern)
          : null;

      const initialNormalizedUrl = entry.page.url();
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
        if (entry.page.isClosed()) {
          return {
            authenticated: false,
            timedOut: false,
            tabId: entry.tabId,
            currentUrl: "",
            title: "",
          };
        }
        const currentUrl = entry.page.url();
        const title = await safePageTitle(entry.page);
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
            const textSample = await safePageTextSample(entry.page, 2_000);
            matched = !detectAuthSuspectedExpired(currentUrl, title, textSample).suspected;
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

      const finalUrl = entry.page.isClosed() ? "" : entry.page.url();
      const finalTitle = entry.page.isClosed() ? "" : await safePageTitle(entry.page);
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
    return this.runSerialized(() => this.disconnectInternal(true));
  }

  dispose(): Promise<void> {
    return this.runSerialized(() => this.disconnectInternal(true));
  }
}
