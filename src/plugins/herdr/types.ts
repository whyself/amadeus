import type { AttachmentFileOpener } from "../../host/attachments.ts";
import type { PathPolicyConfig } from "../../runtime/types.ts";

export const HERDR_PLUGIN_NAME = "herdr";
export const HERDR_LIST_TOOL_NAME = "herdr_list";
export const HERDR_READ_AGENT_TOOL_NAME = "herdr_read_agent";
export const HERDR_WAIT_AGENT_TOOL_NAME = "herdr_wait_agent";
export const HERDR_SPAWN_AGENT_TOOL_NAME = "herdr_spawn_agent";
export const HERDR_SEND_AGENT_TOOL_NAME = "herdr_send_agent";
export const HERDR_PUT_FILE_TOOL_NAME = "herdr_put_file";
export const HERDR_RESPOND_BLOCKED_TOOL_NAME = "herdr_respond_blocked";
export const HERDR_INTERRUPT_AGENT_TOOL_NAME = "herdr_interrupt_agent";
export const HERDR_FOCUS_AGENT_TOOL_NAME = "herdr_focus_agent";
export const HERDR_CLOSE_AGENT_TOOL_NAME = "herdr_close_agent";

export const HERDR_CONNECTION_CHANGED_TOPIC = "herdr.connection_changed";
export const HERDR_AGENT_STATUS_CHANGED_TOPIC = "herdr.agent_status_changed";
export const HERDR_AGENT_EXITED_TOPIC = "herdr.agent_exited";
export const HERDR_TOPOLOGY_CHANGED_TOPIC = "herdr.topology_changed";

export const MAX_PUT_FILE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_RPC_MAX_FRAME_BYTES = 13 * 1024 * 1024;
export const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
export const MAX_WAIT_TIMEOUT_MS = 180_000;
export const DEFAULT_WAIT_START_GRACE_MS = 3_000;
export const DEFAULT_FAST_RPC_TIMEOUT_MS = 15_000;
export const DEFAULT_LONG_RPC_TIMEOUT_MS = 90_000;
export const DEFAULT_RECONNECT_BASE_MS = 2_000;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;

export type HerdrAgentStatus = "idle" | "working" | "done" | "blocked" | "error";
export type HerdrTerminalState = "live" | "finished";
export type HerdrExitReason = "exited" | "killed" | "lost" | "restarted" | "unknown";

export interface HerdrForegroundInfo {
  readonly program?: string;
  readonly pid?: number;
  readonly cwd?: string;
  readonly argv?: readonly string[];
}

export interface HerdrFirstMessageInfo {
  readonly sent?: boolean;
  readonly reason?: string;
}

export interface HerdrTerminalInfo {
  readonly address: string;
  readonly machine: string;
  readonly name?: string;
  readonly agent?: string;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly state: HerdrTerminalState;
  readonly status?: HerdrAgentStatus;
  readonly statusMessage?: string;
  readonly statusMs?: number;
  readonly turn: number;
  readonly title?: string;
  readonly createdMs: number;
  readonly finishedMs?: number;
  readonly exitCode?: number;
  readonly signal?: number;
  readonly keep?: boolean;
  readonly template?: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly foreground?: HerdrForegroundInfo;
  readonly firstMessage?: HerdrFirstMessageInfo;
}

export interface HerdrMachineInfo {
  readonly name: string;
  readonly state: string;
  readonly coreId?: string;
  readonly isLocal?: boolean;
}

export interface HerdrTemplateInfo {
  readonly name: string;
  readonly description?: string;
  readonly command?: string;
  readonly digest?: string;
}

export interface HerdrProgramEntry {
  readonly id: string;
  readonly displayName?: string;
  readonly run: readonly string[];
  readonly executable: string;
}

export interface HerdrProgramSummary {
  readonly id: string;
  readonly name?: string;
  readonly command: string;
  readonly executable: string;
  readonly args: readonly string[];
}

export interface HerdrInterruptResult {
  readonly ok: true;
  readonly interrupted: boolean;
  readonly alreadyIdle: boolean;
  readonly target: string;
  readonly status: HerdrAgentStatus;
}

export interface HerdrSpaceTabInfo {
  readonly id: string;
  readonly title?: string;
  readonly terminalAddress?: string;
  readonly terminalAddresses?: readonly string[];
}

export interface HerdrSpaceInfo {
  readonly id: string;
  readonly localId: string;
  readonly machine: string;
  readonly name?: string;
  readonly folder?: string;
  readonly tabs: readonly HerdrSpaceTabInfo[];
}

export interface HerdrReadScreenResult {
  readonly address: string;
  readonly text: string;
  readonly screenFingerprint: string;
  readonly complete: boolean;
  readonly how?: string;
  readonly why?: string;
}

export interface HerdrRunParams {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly name?: string;
  readonly on?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly templateTask?: string;
}

export interface HerdrRunResult {
  readonly address: string;
  readonly terminal?: HerdrTerminalInfo;
  readonly firstMessage?: HerdrFirstMessageInfo;
}

export interface HerdrSendParams {
  readonly terminal: string;
  readonly text: string;
  readonly force: boolean;
  readonly waitMs?: number;
}

export interface HerdrSendResult {
  readonly sent: boolean;
  readonly reason?: string;
}

export interface HerdrPutParams {
  readonly terminal: string;
  readonly filename: string;
  readonly dataBase64: string;
}

export interface HerdrPutResult {
  readonly path: string;
  readonly bytes: number;
}

export interface HerdrDocResult {
  readonly name: string;
  readonly version: number;
  readonly machine: string;
  readonly data: unknown;
}

export interface HerdrCoreHelloInfo {
  readonly generation: number;
  readonly coreId: string;
  readonly coreName?: string;
  readonly version?: string;
  readonly framed: boolean;
  readonly methods: readonly string[];
}

export type HerdrCoreEvent =
  | {
      readonly type: "snapshot";
      readonly terminals: readonly HerdrTerminalInfo[];
      readonly machines?: readonly HerdrMachineInfo[];
    }
  | {
      readonly type: "missed";
      readonly terminals: readonly HerdrTerminalInfo[];
      readonly machines?: readonly HerdrMachineInfo[];
    }
  | {
      readonly type: "terminal_added";
      readonly terminal: HerdrTerminalInfo;
    }
  | {
      readonly type: "terminal_updated";
      readonly terminal: HerdrTerminalInfo;
    }
  | {
      readonly type: "terminal_status";
      readonly address: string;
      readonly status: HerdrAgentStatus | null;
      readonly message?: string;
      readonly app?: string;
    }
  | {
      readonly type: "terminal_turn";
      readonly address: string;
      readonly turn: number;
    }
  | {
      readonly type: "terminal_patched";
      readonly address: string;
      readonly title?: string;
      readonly labels?: Readonly<Record<string, string>>;
      readonly foreground?: HerdrForegroundInfo | null;
      readonly keep?: boolean;
    }
  | {
      readonly type: "terminal_exited";
      readonly address: string;
      readonly reason: HerdrExitReason;
      readonly exitCode?: number;
    }
  | {
      readonly type: "terminal_removed";
      readonly address: string;
    }
  | {
      readonly type: "doc_changed";
      readonly name: string;
      readonly version: number;
      readonly machine?: string;
    }
  | {
      readonly type: "machine_changed";
      readonly machines: readonly HerdrMachineInfo[];
    };

export interface HerdrRemoteTranscriptCandidate {
  readonly rootIndex: number;
  readonly relPath: string;
  readonly fileIdentity: string;
  readonly mtimeMs: number;
  readonly birthtimeMs: number;
  readonly size: number;
  readonly headLines: readonly string[];
  readonly firstLineTruncated?: boolean;
  readonly agySummary?: {
    readonly workspacePaths: readonly string[];
    readonly isSubagent: boolean;
    readonly hasNonSubagentEvidence?: boolean;
  };
}

export type HerdrRemoteTranscriptScanResult =
  | {
      readonly ok: true;
      readonly candidates: readonly HerdrRemoteTranscriptCandidate[];
      readonly truncated: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "unsupported_platform" | "missing_home" | "unavailable" | "read_error";
    };

export type HerdrRemoteTranscriptReadResult =
  | {
      readonly ok: true;
      readonly dataBase64: string;
      readonly bytesRead: number;
      readonly totalSize: number;
      readonly fileIdentity: string;
      readonly eof: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "identity_mismatch"
        | "too_large"
        | "unsupported_platform"
        | "missing_home"
        | "unavailable"
        | "read_error";
    };

export interface HerdrCoreBackend {
  connect(signal?: AbortSignal): Promise<HerdrCoreHelloInfo | null>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  getHelloInfo(): HerdrCoreHelloInfo | null;
  listTerminals(options?: { readonly all?: boolean }, signal?: AbortSignal): Promise<{
    readonly terminals: readonly HerdrTerminalInfo[];
    readonly machines: readonly HerdrMachineInfo[];
  }>;
  getTerminal(terminal: string, signal?: AbortSignal): Promise<HerdrTerminalInfo | null>;
  listTemplates(signal?: AbortSignal): Promise<readonly HerdrTemplateInfo[]>;
  getDoc(name: string, options?: { readonly on?: string }, signal?: AbortSignal): Promise<HerdrDocResult | null>;
  readScreen(terminal: string, signal?: AbortSignal): Promise<HerdrReadScreenResult>;
  runTerminal(params: HerdrRunParams, signal?: AbortSignal): Promise<HerdrRunResult>;
  labelTerminal(
    terminal: string,
    labels: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<void>;
  sendTerminal(params: HerdrSendParams, signal?: AbortSignal): Promise<HerdrSendResult>;
  keysTerminal(terminal: string, keys: readonly string[], signal?: AbortSignal): Promise<void>;
  interruptTerminal(terminal: string, signal?: AbortSignal): Promise<void>;
  putFile(params: HerdrPutParams, signal?: AbortSignal): Promise<HerdrPutResult>;
  killTerminal(terminal: string, signal?: AbortSignal): Promise<void>;
  rmTerminal(terminal: string, signal?: AbortSignal): Promise<void>;
  scanRemoteTranscripts?(
    params: {
      readonly machine: string;
      readonly agent: "claude-code" | "codex" | "antigravity";
    },
    signal?: AbortSignal,
  ): Promise<HerdrRemoteTranscriptScanResult>;
  readRemoteTranscriptChunk?(
    params: {
      readonly machine: string;
      readonly agent: "claude-code" | "codex" | "antigravity";
      readonly rootIndex: number;
      readonly relPath: string;
      readonly expectedFileIdentity: string;
      readonly offset: number;
      readonly maxBytes: number;
    },
    signal?: AbortSignal,
  ): Promise<HerdrRemoteTranscriptReadResult>;
  subscribeEvents(listener: (event: HerdrCoreEvent) => void): () => void;
  onDisconnected(listener: (reason: string) => void): () => void;
}

export interface HerdrAppSpaceNewParams {
  readonly name?: string;
  readonly cwd?: string;
  readonly argv: readonly string[];
  readonly on?: string;
  readonly focus?: boolean;
  readonly task?: string;
}

export interface HerdrAppSpaceNewResult {
  readonly space: string;
  readonly tab?: string;
  readonly terminal: string;
}

export interface HerdrAppBridge {
  isAvailable(expectedCoreId: string | undefined, signal?: AbortSignal): Promise<{
    readonly available: boolean;
    readonly reason?: string;
  }>;
  spaceNew(
    params: HerdrAppSpaceNewParams,
    expectedCoreId: string | undefined,
    signal?: AbortSignal,
  ): Promise<HerdrAppSpaceNewResult>;
  focusAgent(
    terminal: string,
    expectedCoreId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ readonly focused: boolean; readonly reason?: string }>;
  attachTerminal?(
    terminal: string,
    expectedCoreId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ readonly attached: boolean; readonly reason?: string }>;
}

export interface HerdrChatToolCall {
  readonly id?: string;
  readonly name: string;
  readonly summary?: string;
  readonly resultSummary?: string;
  readonly isError?: boolean;
}

export interface HerdrChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly attachmentLabels?: readonly string[];
  readonly thinking?: string;
  readonly toolCalls?: readonly HerdrChatToolCall[];
  readonly timestampMs: number;
}

export interface HerdrChatView {
  readonly address: string;
  readonly terminalInstanceId: string;
  readonly available: boolean;
  readonly reason?: "remote_terminal" | "unsupported_agent" | "not_found" | "ambiguous" | "read_error";
  readonly sourceAgent?: "claude-code" | "codex" | "antigravity";
  readonly transcriptPath?: string;
  readonly sessionId?: string;
  readonly fileGeneration?: string;
  readonly generationChanged?: boolean;
  readonly messages: readonly HerdrChatMessage[];
  readonly hasMore: boolean;
  readonly startIndex?: number;
  readonly fetchedAtMs: number;
}

export interface HerdrBlockedPromptView {
  readonly address: string;
  readonly terminalInstanceId: string;
  readonly turn: number;
  readonly foregroundPid?: number;
  readonly foregroundProgram?: string;
  readonly status: HerdrAgentStatus | "unknown";
  readonly blocked: boolean;
  readonly text: string;
  readonly screenFingerprint: string;
  readonly complete: boolean;
  readonly fetchedAtMs: number;
}

export interface HerdrSnapshotTerminalView {
  readonly address: string;
  readonly terminalInstanceId: string;
  readonly machine: string;
  readonly name?: string;
  readonly agent?: string;
  readonly cwd: string;
  readonly state: HerdrTerminalState;
  readonly status?: HerdrAgentStatus;
  readonly turn: number;
  readonly title?: string;
  readonly spaceId?: string;
  readonly spaceName?: string;
  readonly tabName?: string;
  readonly inActiveSpace?: boolean;
  readonly managedByAmadeus: boolean;
  readonly managedByCurrentSession: boolean;
  readonly chatTranscriptSupported: boolean;
}

export interface HerdrPluginSnapshot {
  readonly connected: boolean;
  readonly coreId?: string;
  readonly coreName?: string;
  readonly localMachineName?: string;
  readonly version?: string;
  readonly machines: readonly HerdrMachineInfo[];
  readonly spaces: readonly HerdrSpaceInfo[];
  readonly terminals: readonly HerdrSnapshotTerminalView[];
  readonly templates: readonly HerdrTemplateInfo[];
  readonly programs: readonly HerdrProgramEntry[];
  readonly updatedAtMs: number;
}

export interface HerdrPolicyConfig {
  readonly allowedAgents?: readonly string[];
  readonly allowedExtraFlagsByAgent?: Readonly<Record<string, readonly string[]>>;
  readonly extraOutboundDenyPaths?: readonly string[];
  readonly maxPutBytes?: number;
}

export interface HerdrTranscriptRootsConfig {
  readonly claudeCode?: readonly string[];
  readonly codex?: readonly string[];
  readonly antigravity?: readonly string[];
  readonly homeDir?: string;
}

export interface HerdrPluginOptions {
  readonly sessionId?: string;
  readonly hcExecutable?: string;
  readonly herdrSession?: string;
  readonly herdrAppExecutable?: string;
  readonly enableAppBridge?: boolean;
  readonly programsJsonPath?: string;
  readonly pathPolicy?: PathPolicyConfig;
  readonly policy?: HerdrPolicyConfig;
  readonly transcriptRoots?: HerdrTranscriptRootsConfig;
  readonly fileOpener?: AttachmentFileOpener;
  readonly backend?: HerdrCoreBackend;
  readonly appBridge?: HerdrAppBridge;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly fastTimeoutMs?: number;
  readonly longTimeoutMs?: number;
  readonly enterFallbackDelayMs?: number;
  readonly waitStartGraceMs?: number;
  readonly now?: () => Date;
  readonly onError?: (source: string, error: unknown) => void;
}

export type HerdrPutFileInput =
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

export interface HerdrPluginHandle {
  getSnapshot(): HerdrPluginSnapshot;
  readAgentChat(
    target: string,
    options?: {
      readonly limit?: number;
      readonly beforeIndex?: number;
      readonly expectedFileGeneration?: string;
      readonly explicitSessionId?: string;
    },
    signal?: AbortSignal,
  ): Promise<HerdrChatView>;
  readBlockedPrompt(target: string, signal?: AbortSignal): Promise<HerdrBlockedPromptView>;
  putFileToAgent(
    target: string,
    input: HerdrPutFileInput,
    signal?: AbortSignal,
  ): Promise<HerdrPutResult & { readonly address: string }>;
  sendToAgent(
    target: string,
    text: string,
    options?: { readonly waitMs?: number; readonly expectedTerminalInstanceId?: string },
    signal?: AbortSignal,
  ): Promise<HerdrSendResult>;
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
  interruptAgent(
    target: string,
    signal?: AbortSignal,
    options?: { readonly expectedTerminalInstanceId?: string; readonly expectedTurn?: number },
  ): Promise<void>;
  focusAgent(target: string, signal?: AbortSignal): Promise<{ readonly focused: boolean; readonly reason?: string }>;
  closeAgent(target: string, signal?: AbortSignal): Promise<{ readonly closed: boolean; readonly address: string }>;
  reconnect(signal?: AbortSignal): Promise<boolean>;
}
