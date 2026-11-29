import type { CliRenderer } from "@opentui/core";
import type { ImageInput } from "../../core/types.ts";
import type { PermissionMode } from "../../runtime/types.ts";
import type { TuiThemeId } from "../design/tokens.ts";

export interface MindOverviewSnapshot {
  readonly injectSoul: boolean;
  readonly injectMemory: boolean;
  readonly autoDaydream: boolean;
  readonly indexExternalSessions: boolean;
  readonly topicCount: number;
  readonly maxTopics: number;
  readonly totalDocuments: number;
  readonly sessionDocuments: number;
  readonly externalDocuments: number;
  readonly externalByAgent: Readonly<Record<string, number>>;
}

export interface MindSyncSummary {
  readonly processedBatches: number;
  readonly appliedOps: number;
  readonly skippedDuplicates: number;
  readonly externalIndexed?: number;
}

export type MindDocumentKindSnapshot = "soul" | "memory" | "topic";

export interface MindDocumentSummarySnapshot {
  readonly id: string;
  readonly kind: MindDocumentKindSnapshot;
  readonly title: string;
  readonly exists: boolean;
  readonly bytes: number;
  readonly lines: number;
  readonly chars: number;
  readonly summary: string;
  readonly version: string;
  readonly maxChars: number;
  readonly maxLines?: number;
}

export interface MindDocumentContentSnapshot extends MindDocumentSummarySnapshot {
  readonly content: string;
}

export interface MindDocumentSaveResultSnapshot {
  readonly document: MindDocumentContentSnapshot;
  readonly changed: boolean;
  readonly memoryIndexSynced: boolean;
}

export interface MindPort {
  getOverview(): Promise<MindOverviewSnapshot>;
  setToggle(
    key: "injectSoul" | "injectMemory" | "autoDaydream" | "indexExternalSessions",
    value: boolean,
  ): Promise<MindOverviewSnapshot>;
  syncNow(signal?: AbortSignal): Promise<MindSyncSummary>;
  listDocuments?(): Promise<readonly MindDocumentSummarySnapshot[]>;
  readDocument?(docId: string): Promise<MindDocumentContentSnapshot>;
  saveDocument?(input: {
    readonly docId: string;
    readonly content: string;
    readonly expectedVersion?: string;
  }): Promise<MindDocumentSaveResultSnapshot>;
}

export interface McpServerSummary {
  readonly id: string;
  readonly transport: string;
  readonly enabled: boolean;
  readonly status: "disabled" | "disconnected" | "connecting" | "auth_required" | "connected" | "error";
  readonly toolCount: number;
  readonly lastError?: string;
}

export interface McpAuthPromptView {
  readonly serverId: string;
  readonly verificationUrl: string;
  readonly userCode?: string;
  readonly expiresAtMs?: number;
}

export interface McpPort {
  listServers(): readonly McpServerSummary[];
  login(serverId: string, signal?: AbortSignal): Promise<McpServerSummary>;
  logout(serverId: string): Promise<McpServerSummary>;
  reconnect(serverId: string, signal?: AbortSignal): Promise<McpServerSummary>;
  setConnected(serverId: string, enabled: boolean, signal?: AbortSignal): Promise<McpServerSummary>;
}

export interface HerdrMachineSummary {
  readonly name: string;
  readonly connected: boolean;
  readonly isLocal?: boolean;
}

export interface HerdrSpaceTabSummary {
  readonly id: string;
  readonly name?: string;
  readonly terminalAddress?: string;
  readonly terminalAddresses: readonly string[];
}

export interface HerdrSpaceSummary {
  readonly id: string;
  readonly localId: string;
  readonly machine: string;
  readonly name?: string;
  readonly folder?: string;
  readonly tabs: readonly HerdrSpaceTabSummary[];
}

export interface HerdrTerminalItem {
  readonly address: string;
  readonly terminalInstanceId?: string;
  readonly machine: string;
  readonly spaceId?: string;
  readonly spaceName?: string;
  readonly tabName?: string;
  readonly inActiveSpace?: boolean;
  readonly name: string;
  readonly agent?: string;
  readonly status: string;
  readonly state: string;
  readonly turn: number;
  readonly managedByCurrentSession: boolean;
  readonly chatTranscriptSupported: boolean;
}

export interface HerdrOverviewSnapshot {
  readonly connected: boolean;
  readonly localMachineName?: string;
  readonly machines: readonly HerdrMachineSummary[];
  readonly spaces?: readonly HerdrSpaceSummary[];
  readonly terminals: readonly HerdrTerminalItem[];
}

export interface HerdrChatEntry {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly attachmentLabels?: readonly string[];
  readonly thinking?: string;
  readonly toolCalls: readonly {
    readonly name: string;
    readonly summary?: string;
    readonly resultSummary?: string;
    readonly isError?: boolean;
  }[];
}

export interface HerdrChatPage {
  readonly address: string;
  readonly terminalInstanceId?: string;
  readonly sessionId?: string;
  readonly fileGeneration?: string;
  readonly generationChanged?: boolean;
  readonly available: boolean;
  readonly reason?: string;
  readonly messages: readonly HerdrChatEntry[];
  readonly hasMore: boolean;
  readonly startIndex?: number;
}

export interface HerdrBlockedPromptSnapshot {
  readonly address: string;
  readonly terminalInstanceId: string;
  readonly turn: number;
  readonly foregroundPid?: number;
  readonly foregroundProgram?: string;
  readonly blocked: boolean;
  readonly text: string;
  readonly screenFingerprint: string;
  readonly complete: boolean;
}

export type HerdrPutAttachmentInput =
  | {
      readonly kind: "path";
      readonly localPath: string;
      readonly expectedTerminalInstanceId?: string;
    }
  | {
      readonly kind: "bytes";
      readonly filename: string;
      readonly dataBase64: string;
      readonly expectedTerminalInstanceId?: string;
    };

export interface HerdrPort {
  getOverview(): HerdrOverviewSnapshot;
  readChat(
    target: string,
    options?: {
      readonly limit?: number;
      readonly beforeIndex?: number;
      readonly expectedFileGeneration?: string;
    },
    signal?: AbortSignal,
  ): Promise<HerdrChatPage>;
  readBlockedPrompt(target: string, signal?: AbortSignal): Promise<HerdrBlockedPromptSnapshot>;
  putFile?(
    target: string,
    input: HerdrPutAttachmentInput,
    signal?: AbortSignal,
  ): Promise<{ readonly path: string; readonly bytes: number }>;
  respondBlocked(
    target: string,
    params: {
      readonly keys?: readonly string[];
      readonly text?: string;
      readonly expectedScreenFingerprint: string;
      readonly expectedTerminalInstanceId?: string;
      readonly expectedTurn?: number;
      readonly expectedForegroundPid?: number;
      readonly expectedForegroundProgram?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly responded: boolean; readonly screenFingerprint: string }>;
  sendMessage(
    target: string,
    text: string,
    signal?: AbortSignal,
    options?: { readonly expectedTerminalInstanceId?: string },
  ): Promise<{ readonly sent: boolean; readonly reason?: string } | void>;
  interrupt(
    target: string,
    signal?: AbortSignal,
    options?: { readonly expectedTerminalInstanceId?: string; readonly expectedTurn?: number },
  ): Promise<void>;
  focus(target: string, signal?: AbortSignal): Promise<{ readonly focused: boolean; readonly reason?: string }>;
  close(target: string, signal?: AbortSignal): Promise<void>;
  reconnect(signal?: AbortSignal): Promise<boolean>;
}

export interface SchedulerRuleSummary {
  readonly id: string;
  readonly name: string;
  readonly kind: "schedule" | "event_trigger";
  readonly enabled: boolean;
  readonly status: string;
  readonly sourceAvailable: boolean;
  readonly action: "wake_agent" | "notify_only";
  readonly deliveryMode: string;
  readonly prompt: string;
  readonly nextRunAt?: string;
  readonly lastRunStatus?: string;
  readonly lastError?: string;
  readonly runCount: number;
  readonly maxRuns?: number;
  readonly specSummary: string;
}

export interface SchedulerRunSummary {
  readonly ts: string;
  readonly ruleName: string;
  readonly status: string;
  readonly manual: boolean;
  readonly reason?: string;
}

export interface SchedulerPort {
  listRules(): Promise<readonly SchedulerRuleSummary[]>;
  getRule(ruleId: string): Promise<SchedulerRuleSummary | null>;
  listRunHistory(limit?: number): Promise<readonly SchedulerRunSummary[]>;
  setEnabled(ruleId: string, enabled: boolean): Promise<void>;
  triggerNow(ruleId: string): Promise<SchedulerRunSummary>;
  deleteRule(ruleId: string): Promise<boolean>;
  reloadFromDisk(): Promise<readonly SchedulerRuleSummary[]>;
}

export interface PluginControlPort {
  setPluginEnabled(pluginName: string, enabled: boolean): Promise<boolean>;
  reloadPlugins(): Promise<string>;
}

export interface TuiPortRegistry {
  getMind(): MindPort | null;
  getMcp(): McpPort | null;
  getHerdr(): HerdrPort | null;
  getScheduler(): SchedulerPort | null;
  getPluginControl(): PluginControlPort | null;
}

export interface ClipboardReadResult {
  readonly image?: ImageInput;
  readonly filePaths?: readonly string[];
  readonly error?: string;
}

export interface DesktopNotificationTestResult {
  readonly ok: boolean;
  readonly terminalBellSent: boolean;
  readonly summary: string;
  readonly detail: string;
  readonly reason?: string;
}

export interface TuiPlatform {
  openUrl(url: string): Promise<boolean>;
  listWindowsRecentFiles(query: string, limit: number): Promise<readonly string[]>;
  listPathCompletions(rawPrefix: string, limit: number): Promise<readonly string[]>;
  extractDroppedPaths(rawText: string): Promise<readonly string[]>;
  readClipboard(): Promise<ClipboardReadResult>;
  writeClipboardText(text: string): Promise<boolean>;
  syncTerminalThemeColors?(fgHex: string, bgHex: string): void;
  resetTerminalThemeColors?(): void;
  detectTerminalColorScheme?(renderer: CliRenderer): Promise<"dark" | "light" | null>;
  notifyTerminalAttention?(params: {
    readonly title: string;
    readonly body?: string;
  }): Promise<void> | void;
  testDesktopNotification?(params: {
    readonly title: string;
    readonly body?: string;
  }): Promise<DesktopNotificationTestResult>;
  dispose?(): void;
}

export interface TuiPreferences {
  readonly themeId: TuiThemeId;
  readonly hasSavedTheme?: boolean;
  readonly desktopNotifications?: boolean;
  readonly lastModelProfileId?: string;
  readonly lastReasoningEffort?: string;
  readonly permissionMode?: PermissionMode;
}

export interface TuiPreferencesPatch {
  readonly themeId?: TuiThemeId;
  readonly hasSavedTheme?: boolean;
  readonly desktopNotifications?: boolean;
  readonly lastModelProfileId?: string | null;
  readonly lastReasoningEffort?: string | null;
  readonly permissionMode?: PermissionMode;
}

export interface TuiPreferencesStore {
  load(): Promise<TuiPreferences>;
  save(prefs: TuiPreferences): Promise<void>;
  update?(patch: TuiPreferencesPatch): Promise<TuiPreferences>;
  flush?(): Promise<void>;
}

export interface TuiHistoryStore {
  load(): Promise<readonly string[]>;
  save(entries: readonly string[]): Promise<void>;
}

export interface TuiClock {
  now(): number;
  setInterval(fn: () => void, ms: number): () => void;
  setTimeout(fn: () => void, ms: number): () => void;
}
