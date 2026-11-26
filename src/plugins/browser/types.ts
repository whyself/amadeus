import type { ImageInput } from "../../core/types.ts";
import type { HostPlugin } from "../../host/types.ts";
import type { PathPolicyConfig } from "../../runtime/types.ts";

export type BrowserLaunchMode = "headless" | "headed";

export type BrowserTabGroupColor =
  | "grey"
  | "blue"
  | "red"
  | "yellow"
  | "green"
  | "pink"
  | "purple"
  | "cyan"
  | "orange";

export type BrowserClickIntent = "navigate" | "toggle" | "submit" | "delete" | "other";

export type BrowserExtractMode = "text_lines" | "table_rows" | "links";

export type BrowserNavigationAction = "goto" | "back" | "forward" | "reload";

export type BrowserWaitUntil = "load" | "domcontentloaded" | "networkidle";

export type BrowserTabGroupStatus = "active" | "degraded" | "disabled";

export interface BrowserTabGroupConfig {
  readonly enabled?: boolean;
  readonly title?: string;
  readonly color?: BrowserTabGroupColor;
  readonly extensionDir?: string;
}

export interface BrowserPolicyConfig {
  readonly allowedDomains?: readonly string[];
  readonly extraDenyDomains?: readonly string[];
  readonly allowedLocalOrigins?: readonly string[];
  readonly allowPrivateNetwork?: boolean;
}

export interface BrowserDownloadConfig {
  readonly downloadDir?: string;
  readonly maxFileBytes?: number;
  readonly maxRedirects?: number;
  readonly blockedExtensions?: readonly string[];
}

export interface BrowserUploadConfig {
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
}

export interface ChromeCdpConfig {
  readonly executablePath?: string;
  readonly profileDir: string;
  readonly defaultMode?: BrowserLaunchMode;
  readonly launchTimeoutMs?: number;
  readonly actionTimeoutMs?: number;
  readonly maxImageBytes?: number;
  readonly maxSnapshotChars?: number;
  readonly tabGroup?: BrowserTabGroupConfig;
  readonly policy?: BrowserPolicyConfig;
  readonly download?: BrowserDownloadConfig;
  readonly upload?: BrowserUploadConfig;
  readonly pathPolicy?: PathPolicyConfig;
}

export interface BrowserTabSummary {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export interface BrowserSnapshotResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly treeText: string;
  readonly refCount: number;
  readonly truncated: boolean;
  readonly authSuspectedExpired: boolean;
  readonly authSignals: readonly string[];
}

export interface DomExtractFilter {
  readonly tabId?: string;
  readonly cssSelector?: string;
  readonly xpath?: string;
  readonly regex?: string;
  readonly mode?: BrowserExtractMode;
  readonly chunkOffset?: number;
  readonly chunkLimit?: number;
}

export type BrowserExtractedItem =
  | string
  | readonly string[]
  | { readonly text: string; readonly href: string };

export interface FilteredExtractResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly mode: BrowserExtractMode;
  readonly totalMatched: number;
  readonly chunkOffset: number;
  readonly chunkLimit: number;
  readonly hasMore: boolean;
  readonly truncatedByBudget?: boolean;
  readonly items: readonly BrowserExtractedItem[];
}

export interface BrowserNavigateParams {
  readonly action?: BrowserNavigationAction;
  readonly url?: string;
  readonly tabId?: string;
  readonly newTab?: boolean;
  readonly waitUntil?: BrowserWaitUntil;
  readonly timeoutMs?: number;
}

export interface BrowserNavigateResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly authSuspectedExpired: boolean;
}

export interface BrowserScreenshotParams {
  readonly tabId?: string;
  readonly ref?: string;
  readonly fullPage?: boolean;
  readonly mediaType?: "image/png" | "image/jpeg";
}

export interface BrowserScreenshotResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly image: ImageInput;
  readonly byteLength: number;
}

export interface BrowserClickParams {
  readonly ref: string;
  readonly tabId?: string;
  readonly action?: "click" | "hover";
  readonly intent?: BrowserClickIntent;
}

export interface BrowserDownloadParams {
  readonly url?: string;
  readonly ref?: string;
  readonly tabId?: string;
  readonly filename?: string;
  readonly timeoutMs?: number;
}

export interface BrowserDownloadResult {
  readonly tabId: string;
  readonly url: string;
  readonly path: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly sha256: string;
}

export interface BrowserUploadParams {
  readonly ref: string;
  readonly paths: readonly string[];
  readonly tabId?: string;
}

export interface BrowserUploadedFileSummary {
  readonly path: string;
  readonly filename: string;
  readonly sizeBytes: number;
}

export interface BrowserUploadResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly ref: string;
  readonly files: readonly BrowserUploadedFileSummary[];
}

export interface BrowserClickResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly ref: string;
  readonly action: "click" | "hover";
  readonly targetLabel: string;
  readonly download?: BrowserDownloadResult;
}

export interface BrowserFillParams {
  readonly ref: string;
  readonly value: string;
  readonly tabId?: string;
  readonly clear?: boolean;
  readonly pressEnter?: boolean;
  readonly selectOption?: boolean;
}

export interface BrowserFillResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly ref: string;
  readonly targetLabel: string;
}

export interface BrowserPressKeyParams {
  readonly tabId?: string;
  readonly key?: string;
  readonly deltaX?: number;
  readonly deltaY?: number;
}

export interface BrowserPressKeyResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly summary: string;
}

export interface BrowserRequestAuthParams {
  readonly loginUrl: string;
  readonly successUrlPattern?: string;
  readonly reason?: string;
  readonly timeoutMs?: number;
}

export interface BrowserRequestAuthResult {
  readonly authenticated: boolean;
  readonly timedOut: boolean;
  readonly tabId: string;
  readonly currentUrl: string;
  readonly title: string;
}

export interface BrowserStatusView {
  readonly running: boolean;
  readonly backendName: string;
  readonly mode: BrowserLaunchMode | null;
  readonly profileDir: string | null;
  readonly tabGroupStatus: BrowserTabGroupStatus;
  readonly tabGroupTitle: string;
  readonly tabGroupColor: BrowserTabGroupColor;
  readonly tabGroupReason?: string;
  readonly tabCount: number;
  readonly activeTab: BrowserTabSummary | null;
  readonly authSuspectedExpired: boolean;
}

export interface BrowserBackend {
  readonly backendName: string;
  getStatus(): BrowserStatusView;
  getTabUrl(tabId?: string): string | null;
  getNavigationTargetUrl(
    action: Exclude<BrowserNavigationAction, "goto">,
    tabId?: string,
  ): Promise<string | null>;
  ensureRunning(mode: BrowserLaunchMode, signal?: AbortSignal): Promise<BrowserStatusView>;
  navigate(params: BrowserNavigateParams, signal?: AbortSignal): Promise<BrowserNavigateResult>;
  snapshot(tabId?: string, signal?: AbortSignal): Promise<BrowserSnapshotResult>;
  extractFiltered(filter: DomExtractFilter, signal?: AbortSignal): Promise<FilteredExtractResult>;
  screenshot(params: BrowserScreenshotParams, signal?: AbortSignal): Promise<BrowserScreenshotResult>;
  listTabs(signal?: AbortSignal): Promise<readonly BrowserTabSummary[]>;
  newTab(url?: string, signal?: AbortSignal): Promise<BrowserTabSummary>;
  switchTab(tabId: string, signal?: AbortSignal): Promise<BrowserTabSummary>;
  closeTab(tabId: string, signal?: AbortSignal): Promise<void>;
  clickByRef(params: BrowserClickParams, signal?: AbortSignal): Promise<BrowserClickResult>;
  fillByRef(params: BrowserFillParams, signal?: AbortSignal): Promise<BrowserFillResult>;
  pressKeyOrScroll(params: BrowserPressKeyParams, signal?: AbortSignal): Promise<BrowserPressKeyResult>;
  download(params: BrowserDownloadParams, signal?: AbortSignal): Promise<BrowserDownloadResult>;
  uploadFiles(params: BrowserUploadParams, signal?: AbortSignal): Promise<BrowserUploadResult>;
  requestHumanAuth(
    params: BrowserRequestAuthParams,
    onPromptReady: (info: { readonly loginUrl: string; readonly reason?: string }) => void,
    signal?: AbortSignal,
  ): Promise<BrowserRequestAuthResult>;
  close(signal?: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}

export interface CdpSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on?(event: string, listener: (payload: unknown) => void): void;
  off?(event: string, listener: (payload: unknown) => void): void;
  detach(): Promise<void>;
}

export interface EmbeddedBrowserTabAdapter {
  readonly tabId: string;
  getUrl(): string;
  getTitle(): string;
  isClosed(): boolean;
  focus(): Promise<void>;
  close(): Promise<void>;
  getCdpSession(): Promise<CdpSessionLike>;
}

export interface EmbeddedBrowserHostAdapter {
  readonly name?: string;
  readonly profileDir?: string;
  listTabs(): readonly EmbeddedBrowserTabAdapter[];
  createTab(url?: string): Promise<EmbeddedBrowserTabAdapter>;
  setPanelVisible?(visible: boolean): Promise<void>;
  isPanelVisible?(): boolean;
  onTabCreated?(listener: (tab: EmbeddedBrowserTabAdapter) => void): () => void;
  onTabClosed?(listener: (tabId: string) => void): () => void;
  dispose?(): Promise<void>;
}

export interface EmbeddedCdpConfig {
  readonly hostAdapter: EmbeddedBrowserHostAdapter;
  readonly actionTimeoutMs?: number;
  readonly maxImageBytes?: number;
  readonly maxSnapshotChars?: number;
  readonly policy?: BrowserPolicyConfig;
  readonly download?: BrowserDownloadConfig;
  readonly upload?: BrowserUploadConfig;
  readonly pathPolicy?: PathPolicyConfig;
}

export interface BrowserPluginOptions {
  readonly cdp?: ChromeCdpConfig;
  readonly embedded?: EmbeddedCdpConfig;
  readonly backend?: BrowserBackend;
  readonly policy?: BrowserPolicyConfig;
  readonly download?: BrowserDownloadConfig;
  readonly upload?: BrowserUploadConfig;
  readonly pathPolicy?: PathPolicyConfig;
  readonly onError?: (source: string, error: unknown) => void;
}

export interface BrowserPluginHandle {
  readonly plugin: HostPlugin;
  readonly backend: BrowserBackend;
}
