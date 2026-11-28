import type { ContextPressureConfig, PressureReliefResult } from "../context/compaction.ts";
import type { ToolTruncationConfig } from "../context/truncation.ts";
import type {
  AgentLoopEvent,
  ImageInput,
  JsonSchemaObject,
  LoopGuardConfig,
  ModelProvider,
  SystemBlock,
  ToolSchema,
} from "../core/types.ts";
import type { ModelProfileSummary } from "../providers/models-config.ts";
import type { ProviderProtocol, ReasoningEffort } from "../providers/types.ts";
import type {
  ApprovalResponse,
  AskRule,
  DenyRule,
  LifecycleHookMap,
  LifecycleHookName,
  PathPolicyConfig,
  PermissionMode,
  PermissionPolicyConfig,
  ToolDefinition,
  ToolRiskLevel,
} from "../runtime/types.ts";
import type {
  ReadSegmentsOptions,
  SessionEvent,
  SessionMetrics,
  SessionSegmentEvents,
} from "../session/types.ts";

export type HostLifecycleStatus =
  | "created"
  | "starting"
  | "ready"
  | "running"
  | "awaiting_approval"
  | "compacting"
  | "stopping"
  | "recovery_required"
  | "disposed";

export type PrefixRefreshUrgency = "next_turn" | "on_boundary";

export type SendDeliveryMode = "queue" | "interrupt";

export type TriggerDeliveryMode = "coalesce_or_wake" | "piggyback_only" | "wake_alone";

export type TriggerDeliveryDisposition =
  | "queued_wake"
  | "buffered_for_coalesce"
  | "coalesced_into_existing"
  | "dropped_queue_full";

export type TriggerSettlementStatus =
  | "committed"
  | "replaced"
  | "expired"
  | "dropped"
  | "failed"
  | "cancelled";

export interface TriggerDeliverySettlement {
  readonly deliveryId: string;
  readonly status: TriggerSettlementStatus;
  readonly turnId?: string;
  readonly reason?: string;
  readonly writeUncertain?: boolean;
}

export interface EnqueueTriggerInput {
  readonly deliveryId?: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly kind: "schedule" | "event_trigger";
  readonly prompt: string;
  readonly triggeredAt?: string;
  readonly eventContext?: string;
  readonly deliveryMode?: TriggerDeliveryMode;
  readonly coalesceKey?: string;
  readonly groupKey?: string;
  readonly ttlMs?: number;
  readonly disableFullAccess?: boolean;
  readonly turnPolicy?: TurnTightenPolicy;
  readonly correlationMeta?: JsonObject;
  readonly shouldCommit?: () => boolean;
  readonly onSettled?: (settlement: TriggerDeliverySettlement) => void;
}

export interface TriggerDeliveryReceipt {
  readonly deliveryId: string;
  readonly disposition: TriggerDeliveryDisposition;
  readonly turnId?: string;
}

export type TriggerCancelPredicate = (meta: {
  readonly deliveryId: string;
  readonly ruleId: string;
}) => boolean;

export interface PluginEventSchemaDefinition {
  readonly topic: string;
  readonly description: string;
  readonly payloadSchema?: JsonSchemaObject;
  readonly subscribable?: boolean;
}

export interface RegisteredPluginEventMeta {
  readonly source: string;
  readonly topic: string;
  readonly description: string;
  readonly payloadSchema?: JsonSchemaObject;
  readonly subscribable: boolean;
}

export type TurnOutcome = "completed" | "aborted" | "cancelled" | "failed";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export type UserAttachment =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "image_path"; readonly path: string }
  | { readonly kind: "image_data"; readonly image: ImageInput };

export interface TurnTightenPolicy {
  readonly deny?: readonly DenyRule[];
  readonly ask?: readonly AskRule[];
}

export interface SendMessageInput {
  readonly text: string;
  readonly attachments?: readonly UserAttachment[];
  readonly channel?: string;
  readonly correlationMeta?: JsonObject;
  readonly turnPolicy?: TurnTightenPolicy;
  readonly deliveryMode?: SendDeliveryMode;
}

export type PluginSendMessageInput = Omit<SendMessageInput, "channel">;

export interface SendMessageReceipt {
  readonly turnId: string;
  readonly queued: boolean;
  readonly interruptedTurnId?: string;
}

export interface RecentFileCandidate {
  readonly path: string;
  readonly source: "tool" | "attachment";
  readonly lastSeenSeq: number;
}

export interface ApprovalRequestView {
  readonly callId: string;
  readonly toolName: string;
  readonly argumentsJson: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly riskLevel: ToolRiskLevel;
  readonly concurrencySafe: boolean;
  readonly reasons: readonly string[];
  readonly forced: boolean;
  readonly targetToolName?: string;
  readonly targetDigest?: string;
  readonly sessionMemoryAllowed: boolean;
}

export interface PendingApprovalView {
  readonly approvalId: string;
  readonly turnId: string;
  readonly channel: string;
  readonly request: ApprovalRequestView;
  readonly createdAt: string;
}

export interface HostNotification {
  readonly level: "info" | "warning" | "action_required";
  readonly title: string;
  readonly body: string;
  readonly source: string;
  readonly metadata?: JsonObject;
}

export type SlashCommandMode = "control" | "inline_expand";

export interface CommandMeta {
  readonly name: string;
  readonly description: string;
  readonly usage?: string;
  readonly mode: SlashCommandMode;
  readonly source: string;
  readonly requiresTrustedChannel?: boolean;
}

export interface CommandResult {
  readonly ok: boolean;
  readonly output: string;
}

export interface RunCommandOptions {
  readonly channel?: string;
  readonly requestId?: string;
}

export type PluginRunCommandOptions = Omit<RunCommandOptions, "channel">;

export interface ActiveModelSnapshot {
  readonly profileId: string;
  readonly label: string;
  readonly modelId: string;
  readonly protocol?: ProviderProtocol;
  readonly endpointDigest?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly nativeWebSearch: boolean;
  readonly nativeWebFetch?: boolean;
}

export interface ResolvedModelTarget {
  readonly activeModel: ActiveModelSnapshot;
  readonly provider: ModelProvider;
  readonly providerWithoutNative?: ModelProvider;
  readonly contextPressure: ContextPressureConfig;
  readonly loopGuard?: LoopGuardConfig;
}

export interface ModelResolver {
  listProfiles(): readonly ModelProfileSummary[];
  resolve(
    profileId: string,
    effort?: ReasoningEffort,
  ): Promise<ResolvedModelTarget> | ResolvedModelTarget;
  reload?(): Promise<readonly ModelProfileSummary[]>;
}

export interface ModelSwitchOptions {
  readonly channel?: string;
}

export interface ModelSwitchResult {
  readonly prev: ActiveModelSnapshot;
  readonly next: ActiveModelSnapshot;
  readonly changed: boolean;
}

export interface ModelSwitchReconcileApi {
  listPlugins(): readonly PluginMeta[];
  replacePlugin(pluginName: string, plugin: HostPlugin): void;
  onCommit(fn: () => void): void;
}

export type ModelSwitchReconciler = (
  params: {
    readonly prev: ActiveModelSnapshot;
    readonly next: ActiveModelSnapshot;
    readonly target: ResolvedModelTarget;
  },
  api: ModelSwitchReconcileApi,
) => Promise<void> | void;

export interface ExpandCommandContext {
  readonly signal: AbortSignal;
  readonly channel: string;
  readonly trustedChannel: boolean;
  readonly getState: () => HostState;
  readonly getMetrics: () => Promise<SessionMetrics>;
  readonly listCommands: () => readonly CommandMeta[];
  readonly listPlugins: () => readonly PluginMeta[];
  readonly listModels: () => readonly ModelProfileSummary[];
}

export interface ControlCommandContext extends ExpandCommandContext {
  readonly setPermissionMode: (mode: PermissionMode) => void;
  readonly compact: () => Promise<PressureReliefResult>;
  readonly setPluginEnabled: (pluginName: string, enabled: boolean) => Promise<boolean>;
  readonly switchModel: (
    profileId: string,
    effort?: ReasoningEffort,
  ) => Promise<ModelSwitchResult>;
  readonly setReasoningEffort: (effort: ReasoningEffort) => Promise<ModelSwitchResult>;
  readonly reloadModels: () => Promise<readonly ModelProfileSummary[]>;
}

export interface ControlCommandOutcome {
  readonly kind: "reply";
  readonly ok: boolean;
  readonly output: string;
}

export interface ExpandCommandOutcome {
  readonly kind: "expand";
  readonly expandedText: string;
  readonly attachments?: readonly UserAttachment[];
}

export type SlashCommandDefinition =
  | {
      readonly name: string;
      readonly description: string;
      readonly usage?: string;
      readonly mode: "control";
      readonly requiresTrustedChannel?: boolean;
      readonly execute: (
        args: string,
        ctx: ControlCommandContext,
      ) => Promise<ControlCommandOutcome> | ControlCommandOutcome;
    }
  | {
      readonly name: string;
      readonly description: string;
      readonly usage?: string;
      readonly mode: "inline_expand";
      readonly requiresTrustedChannel?: boolean;
      readonly execute: (
        args: string,
        ctx: ExpandCommandContext,
      ) => Promise<ExpandCommandOutcome> | ExpandCommandOutcome;
    };

export type PrefixProvider = (
  signal: AbortSignal,
) => Promise<readonly SystemBlock[]> | readonly SystemBlock[];

export type TurnMetaProvider = (
  signal: AbortSignal,
) => Promise<readonly string[]> | readonly string[];

export type PluginChangeAction = "loaded" | "unloaded" | "enabled" | "disabled";

export interface PluginMeta {
  readonly name: string;
  readonly enabled: boolean;
  readonly active: boolean;
  readonly toolNames: readonly string[];
  readonly commandNames: readonly string[];
  readonly prefixProviderCount: number;
  readonly turnMetaProviderCount: number;
}

export interface PluginControlOptions {
  readonly channel?: string;
  readonly prefixRefresh?: PrefixRefreshUrgency;
}

export interface HostState {
  readonly sessionId: string;
  readonly activeSegment: number;
  readonly activeSegmentFile: string;
  readonly status: HostLifecycleStatus;
  readonly permissionMode: PermissionMode;
  readonly prefixHash: string | null;
  readonly pendingPrefixRefresh: PrefixRefreshUrgency | null;
  readonly queuedTurns: number;
  readonly modelId: string;
  readonly activeModel: ActiveModelSnapshot;
  readonly pendingApprovals: readonly PendingApprovalView[];
  readonly tools: readonly ToolSchema[];
  readonly commands: readonly CommandMeta[];
  readonly plugins: readonly PluginMeta[];
}

export type EffectivePressureReliefResult = Exclude<
  PressureReliefResult,
  { readonly action: "none" } | { readonly action: "skipped" }
>;

export type HostEvent =
  | {
      readonly type: "state_changed";
      readonly prev: HostLifecycleStatus;
      readonly next: HostLifecycleStatus;
    }
  | {
      readonly type: "turn_started";
      readonly turnId: string;
      readonly channel: string;
      readonly origin?: "system_trigger";
      readonly deliveryIds?: readonly string[];
      readonly correlationMeta?: JsonObject;
    }
  | {
      readonly type: "turn_finished";
      readonly turnId: string;
      readonly channel: string;
      readonly origin?: "system_trigger";
      readonly deliveryIds?: readonly string[];
      readonly outcome: TurnOutcome;
      readonly error?: string;
      readonly correlationMeta?: JsonObject;
    }
  | {
      readonly type: "loop_event";
      readonly turnId: string;
      readonly channel: string;
      readonly event: AgentLoopEvent;
    }
  | {
      readonly type: "approval_requested";
      readonly approvalId: string;
      readonly turnId: string;
      readonly channel: string;
      readonly request: ApprovalRequestView;
    }
  | {
      readonly type: "approval_resolved";
      readonly approvalId: string;
      readonly turnId: string;
      readonly channel: string;
      readonly decision: "allow" | "deny";
      readonly reason?: string;
      readonly approverId?: string;
    }
  | {
      readonly type: "context_relieved";
      readonly result: EffectivePressureReliefResult;
    }
  | { readonly type: "prefix_refreshed"; readonly prefixHash: string }
  | {
      readonly type: "plugin_changed";
      readonly pluginName: string;
      readonly action: PluginChangeAction;
    }
  | {
      readonly type: "model_changed";
      readonly prev: ActiveModelSnapshot;
      readonly next: ActiveModelSnapshot;
    }
  | {
      readonly type: "models_reloaded";
      readonly profiles: readonly ModelProfileSummary[];
    }
  | {
      readonly type: "plugin_event";
      readonly source: string;
      readonly topic: string;
      readonly payload?: JsonObject;
    }
  | {
      readonly type: "command_result";
      readonly command: string;
      readonly channel: string;
      readonly requestId?: string;
      readonly result: CommandResult;
    }
  | { readonly type: "notification"; readonly notification: HostNotification }
  | {
      readonly type: "error";
      readonly turnId?: string;
      readonly channel?: string;
      readonly message: string;
      readonly code?: string;
    };

export type SubscribeOptions =
  | { readonly canApprove?: false }
  | { readonly canApprove: true; readonly approverId: string };

export interface HostSubscription {
  readonly unsubscribe: () => void;
  readonly resolveApproval?: (approvalId: string, response: ApprovalResponse) => boolean;
}

export interface PluginApproverHandle {
  readonly approverId: string;
  readonly resolveApproval: (approvalId: string, response: ApprovalResponse) => boolean;
  readonly listPendingApprovals: () => readonly PendingApprovalView[];
  readonly dispose: () => void;
}

export type Disposer = () => void | Promise<void>;

export interface HostExtensionApi {
  readonly pluginName: string;
  readonly startSignal: AbortSignal;
  readonly pluginChannel: string;
  registerTool(tool: ToolDefinition): void;
  addHook<K extends LifecycleHookName>(name: K, handler: LifecycleHookMap[K]): void;
  onDispose(cleanup: Disposer): void;
  registerCommand(command: SlashCommandDefinition): void;
  registerPrefixProvider(provider: PrefixProvider): void;
  registerTurnMetaProvider(provider: TurnMetaProvider): void;
  registerPluginEventSchema(schema: PluginEventSchemaDefinition): void;
  invalidatePrefix(urgency: PrefixRefreshUrgency): void;
  notify(notification: Omit<HostNotification, "source">): void;
  emitPluginEvent(topic: string, payload?: JsonObject): void;
  getHostStatus(): HostLifecycleStatus;
  listPlugins(): readonly PluginMeta[];
  listPluginEvents(): readonly RegisteredPluginEventMeta[];
  readEvents(): Promise<readonly SessionEvent[]>;
  readSegments(options?: ReadSegmentsOptions): Promise<readonly SessionSegmentEvents[]>;
  onHostEvent(listener: (event: HostEvent) => Promise<void> | void): void;
  sendMessage(input: PluginSendMessageInput): Promise<SendMessageReceipt>;
  runCommand(
    rawName: string,
    rawArgs?: string,
    options?: PluginRunCommandOptions,
  ): Promise<CommandResult>;
  abort(): void;
  registerApprover(): PluginApproverHandle;
  enqueueTrigger(input: EnqueueTriggerInput): Promise<TriggerDeliveryReceipt>;
  cancelPendingTriggers(predicate?: TriggerCancelPredicate, reason?: string): number;
}

export interface HostPlugin {
  readonly name: string;
  setup(api: HostExtensionApi): void | Promise<void>;
}

export type HostErrorHandler = (source: string, error: unknown) => void;

export interface SessionHostConfig {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly workspaceDir: string;
  readonly provider: ModelProvider;
  readonly initialModel?: ActiveModelSnapshot;
  readonly modelResolver?: ModelResolver;
  readonly onReconcileModelSwitch?: ModelSwitchReconciler;
  readonly prefixProvider: PrefixProvider;
  readonly permissionPolicy: PermissionPolicyConfig;
  readonly pathPolicy?: PathPolicyConfig;
  readonly trustedChannels?: readonly string[];
  readonly untrustedChannelPolicy?: TurnTightenPolicy;
  readonly contextPressure: ContextPressureConfig;
  readonly loopGuard: LoopGuardConfig;
  readonly truncation?: Omit<ToolTruncationConfig, "offloadDir" | "onOffloaded">;
  readonly plugins?: readonly HostPlugin[];
  readonly disabledPlugins?: readonly string[];
  readonly turnMetaTimeoutMs?: number;
  readonly maxInlineAttachmentBytes?: number;
  readonly maxInlineAttachmentTokens?: number;
  readonly maxImageBytes?: number;
  readonly maxAttachmentsPerTurn?: number;
  readonly maxTotalInlineAttachmentBytes?: number;
  readonly maxTotalInlineAttachmentTokens?: number;
  readonly maxTotalImageBytes?: number;
  readonly onError?: HostErrorHandler;
  readonly now?: () => Date;
}

export interface SessionHost {
  start(): Promise<void>;
  stop(): Promise<void>;

  sendMessage(input: SendMessageInput): Promise<SendMessageReceipt>;
  enqueueTrigger(input: EnqueueTriggerInput): Promise<TriggerDeliveryReceipt>;
  cancelPendingTriggers(predicate?: TriggerCancelPredicate, reason?: string): number;
  abort(): void;
  compact(): Promise<PressureReliefResult>;

  listCommands(): readonly CommandMeta[];
  runCommand(
    rawName: string,
    rawArgs?: string,
    options?: RunCommandOptions,
  ): Promise<CommandResult>;

  listPlugins(): readonly PluginMeta[];
  listPluginEvents(): readonly RegisteredPluginEventMeta[];
  loadPlugin(plugin: HostPlugin, options?: PluginControlOptions): Promise<void>;
  unloadPlugin(pluginName: string, options?: PluginControlOptions): Promise<boolean>;
  setPluginEnabled(
    pluginName: string,
    enabled: boolean,
    options?: PluginControlOptions,
  ): Promise<boolean>;

  listModels(): readonly ModelProfileSummary[];
  switchModel(
    profileId: string,
    effort?: ReasoningEffort,
    options?: ModelSwitchOptions,
  ): Promise<ModelSwitchResult>;
  setReasoningEffort(
    effort: ReasoningEffort,
    options?: ModelSwitchOptions,
  ): Promise<ModelSwitchResult>;
  reloadModels(options?: ModelSwitchOptions): Promise<readonly ModelProfileSummary[]>;

  listRecentFiles(
    query?: string,
    limit?: number,
    channel?: string,
  ): Promise<readonly RecentFileCandidate[]>;

  getState(): HostState;
  getHistory(): Promise<readonly SessionEvent[]>;
  getFullHistory(): Promise<readonly SessionEvent[]>;
  getMetrics(): Promise<SessionMetrics>;
  setPermissionMode(mode: PermissionMode, channel?: string): void;

  subscribe(listener: (event: HostEvent) => void, options?: SubscribeOptions): HostSubscription;
}
