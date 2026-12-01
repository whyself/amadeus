import path from "node:path";
import {
  CompactionWriteError,
  computePressureBudgets,
  planToolClearing,
  relieveContextPressure,
} from "../context/compaction.ts";
import type { ContextPressureConfig, PressureReliefResult } from "../context/compaction.ts";
import { createToolTruncationHook } from "../context/truncation.ts";
import {
  assemblePrompt,
  formatIsoDate,
  formatLocalDateTime,
  freezePrefix,
} from "../context/prefix.ts";
import type { FrozenPrefix } from "../context/prefix.ts";
import { estimateMessageTokens, estimateTokens } from "../context/tokens.ts";
import { runAgentLoop } from "../core/agent-loop.ts";
import { totalInputTokens } from "../core/types.ts";
import type {
  AgentLoopEvent,
  JsonSchemaObject,
  LlmMessage,
  LoopGuardConfig,
  ModelProvider,
  SystemBlock,
  ToolSchema,
  TurnRecord,
} from "../core/types.ts";
import type { ModelProfileSummary } from "../providers/models-config.ts";
import type { ProviderProtocol, ReasoningEffort } from "../providers/types.ts";
import { createRuntimeBridge } from "../runtime/bridge.ts";
import { createBuiltinTools } from "../runtime/builtin-tools.ts";
import type { BuiltinToolsOptions } from "../runtime/builtin-tools.ts";
import { HookRunner } from "../runtime/hooks.ts";
import { stripAllowedRootsPolicy } from "../runtime/path-policy.ts";
import { PermissionGate } from "../runtime/permission.ts";
import { ToolRegistry } from "../runtime/tool-registry.ts";
import type {
  ApprovalRequest,
  ApprovalResponse,
  AskRule,
  DenyRule,
  LifecycleHookMap,
  LifecycleHookName,
  PermissionMode,
  ToolDefinition,
  ToolExecutionContext,
  TurnPermissionOverride,
} from "../runtime/types.ts";
import {
  findLatestRequestHeader,
  projectSessionMetrics,
  projectToLlmMessagesWithImages,
  requestHeaderEquals,
} from "../session/projector.ts";
import { SegmentedSessionStore } from "../session/store.ts";
import type {
  ReadSegmentsOptions,
  RequestHeaderReason,
  RequestHeaderSnapshot,
  SessionEvent,
  SessionMetrics,
  SystemTriggerSignal,
} from "../session/types.ts";
import {
  createPlatformAttachmentOpener,
  extractRecentFilesFromSegments,
  normalizeAttachments,
} from "./attachments.ts";
import {
  CommandRegistry,
  createBuiltinHostCommands,
  expandInlineCommands,
} from "./commands.ts";
import type {
  ActiveModelSnapshot,
  ApprovalRequestView,
  CommandMeta,
  CommandResult,
  ControlCommandContext,
  Disposer,
  EnqueueTriggerInput,
  ExpandCommandContext,
  HostEvent,
  HostExtensionApi,
  HostLifecycleStatus,
  HostNotification,
  HostPlugin,
  HostState,
  HostSubscription,
  JsonObject,
  JsonValue,
  ModelSwitchOptions,
  ModelSwitchReconcileApi,
  ModelSwitchResult,
  PendingApprovalView,
  PluginApproverHandle,
  PluginControlOptions,
  PluginEventSchemaDefinition,
  PluginMeta,
  PluginRunCommandOptions,
  PluginSendMessageInput,
  PrefixProvider,
  PrefixRefreshUrgency,
  RecentFileCandidate,
  RegisteredPluginEventMeta,
  ResolvedModelTarget,
  RunCommandOptions,
  SendMessageInput,
  SendMessageReceipt,
  SessionHost,
  SessionHostConfig,
  SlashCommandDefinition,
  SubscribeOptions,
  TriggerCancelPredicate,
  TriggerDeliveryMode,
  TriggerDeliveryReceipt,
  TriggerDeliverySettlement,
  TriggerSettlementStatus,
  TurnMetaProvider,
  TurnOutcome,
  TurnTightenPolicy,
  UserAttachment,
} from "./types.ts";

interface SubscriberEntry {
  readonly id: string;
  readonly listener: (event: HostEvent) => void;
  readonly canApprove: boolean;
  readonly approverId: string | undefined;
  active: boolean;
}

interface PluginListenerEntry {
  readonly listener: (event: HostEvent) => Promise<void> | void;
  active: boolean;
}

interface PrefixProviderEntry {
  readonly source: string;
  readonly pluginOrder: number;
  readonly regIndex: number;
  readonly provider: PrefixProvider;
  active: boolean;
}

interface TurnMetaProviderEntry {
  readonly source: string;
  readonly pluginOrder: number;
  readonly regIndex: number;
  readonly provider: TurnMetaProvider;
  active: boolean;
}

interface CommandOrigin {
  readonly commandId: string;
  readonly isHost: boolean;
  readonly source: string;
  readonly activationSeq: number;
  readonly invokerPlugin?: string;
  readonly invokerActivationSeq?: number;
}

interface ActiveCommandRecord {
  readonly commandId: string;
  readonly isHost: boolean;
  readonly source: string;
  readonly activationSeq: number;
  readonly invokerPlugin?: string;
  readonly controller: AbortController;
  promise: Promise<CommandResult> | null;
}

interface ManagedPluginEntry {
  readonly name: string;
  readonly plugin: HostPlugin;
  readonly order: number;
  enabled: boolean;
  active: boolean;
  activationSeq: number;
  approverRegistrationClosed: boolean;
  slotDisposers: Disposer[];
  userDisposers: Disposer[];
  revokeWrites: (() => void) | null;
  closeDispose: (() => void) | null;
  toolNames: string[];
  commandNames: string[];
  prefixProviderCount: number;
  turnMetaProviderCount: number;
}

interface PendingApprovalEntry {
  readonly view: PendingApprovalView;
  settled: boolean;
  readonly resolve: (response: ApprovalResponse) => void;
}

interface PluginApproverEntry {
  readonly id: string;
  readonly pluginName: string;
  readonly activationSeq: number;
  readonly approverId: string;
  active: boolean;
}

interface TriggerOwner {
  readonly pluginName: string;
  readonly activationSeq: number;
}

interface BufferedTriggerEntry {
  readonly deliveryId: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly kind: "schedule" | "event_trigger";
  readonly prompt: string;
  readonly triggeredAt: string;
  readonly eventContext: string | undefined;
  readonly deliveryMode: TriggerDeliveryMode;
  readonly mergeKey: string | undefined;
  readonly expiresAtMs: number;
  readonly disableFullAccess: boolean;
  readonly turnPolicySnapshot: TurnTightenPolicy | undefined;
  readonly correlationMeta: JsonObject | undefined;
  readonly shouldCommit: (() => boolean) | undefined;
  readonly onSettled: ((settlement: TriggerDeliverySettlement) => void) | undefined;
  readonly ownerPlugin: string | undefined;
  readonly ownerActivationSeq: number | undefined;
  coalescedCount: number;
  settled: boolean;
}

interface QueuedTurnTask {
  readonly kind: "turn";
  readonly turnId: string;
  readonly text: string;
  readonly skipInlineExpand: boolean;
  readonly attachments: readonly UserAttachment[];
  readonly correlationMeta: JsonObject | undefined;
  readonly channel: string;
  readonly origin?: "system_trigger";
  readonly standaloneTriggers?: readonly BufferedTriggerEntry[];
  readonly turnPolicySnapshot: TurnTightenPolicy | undefined;
  finished: boolean;
}

interface QueuedCompactTask {
  readonly kind: "compact";
  readonly origin?: CommandOrigin;
  readonly resolve: (result: PressureReliefResult) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
}

type QueuedPluginTask =
  | {
      readonly kind: "plugin_load";
      readonly pluginName: string;
      readonly plugin: HostPlugin;
      readonly prefixRefresh: PrefixRefreshUrgency;
      readonly origin?: CommandOrigin;
      readonly resolve: () => void;
      readonly reject: (error: unknown) => void;
      settled: boolean;
    }
  | {
      readonly kind: "plugin_unload";
      readonly pluginName: string;
      readonly prefixRefresh: PrefixRefreshUrgency;
      readonly origin?: CommandOrigin;
      readonly resolve: (removed: boolean) => void;
      readonly reject: (error: unknown) => void;
      settled: boolean;
    }
  | {
      readonly kind: "plugin_set_enabled";
      readonly pluginName: string;
      readonly enabled: boolean;
      readonly prefixRefresh: PrefixRefreshUrgency;
      readonly origin?: CommandOrigin;
      readonly resolve: (changed: boolean) => void;
      readonly reject: (error: unknown) => void;
      settled: boolean;
    };

type QueuedModelTask =
  | {
      readonly kind: "model_switch";
      readonly mode: "profile";
      readonly profileId: string;
      readonly effort?: ReasoningEffort;
      readonly origin?: CommandOrigin;
      readonly resolve: (result: ModelSwitchResult) => void;
      readonly reject: (error: unknown) => void;
      settled: boolean;
    }
  | {
      readonly kind: "model_switch";
      readonly mode: "effort";
      readonly effort: ReasoningEffort;
      readonly origin?: CommandOrigin;
      readonly resolve: (result: ModelSwitchResult) => void;
      readonly reject: (error: unknown) => void;
      settled: boolean;
    }
  | {
      readonly kind: "model_reload";
      readonly origin?: CommandOrigin;
      readonly resolve: (profiles: readonly ModelProfileSummary[]) => void;
      readonly reject: (error: unknown) => void;
      settled: boolean;
    };

type ScheduledTask = QueuedTurnTask | QueuedCompactTask | QueuedPluginTask | QueuedModelTask;

type StagedHookEntry = {
  [K in LifecycleHookName]: {
    readonly name: K;
    readonly handler: LifecycleHookMap[K];
  };
}[LifecycleHookName];

type StagedPluginBroadcastEvent = Extract<
  HostEvent,
  { readonly type: "notification" | "plugin_event" }
>;

interface PluginEventGuard {
  readonly source: string;
  readonly activationSeq: number;
}

interface PendingEventItem {
  readonly event: HostEvent;
  readonly pluginGuard?: PluginEventGuard;
}

interface ActivationImpact {
  readonly touchedTools: boolean;
  readonly touchedPrefixProviders: boolean;
  readonly touchedTurnMeta: boolean;
  readonly activationSeq: number;
  readonly stagedEvents: readonly StagedPluginBroadcastEvent[];
  readonly markPublished: () => void;
}

interface DeactivationImpact {
  readonly touchedTools: boolean;
  readonly touchedPrefixProviders: boolean;
  readonly touchedTurnMeta: boolean;
}

const DEFAULT_TRUSTED_CHANNELS: readonly string[] = ["cli", "desktop", "web_local"];
const PLUGIN_CHANNEL_PREFIX = "plugin:";
const EMPTY_PLUGIN_META_LIST: readonly PluginMeta[] = Object.freeze([]);
const EMPTY_PLUGIN_EVENT_LIST: readonly RegisteredPluginEventMeta[] = Object.freeze([]);
const EMPTY_PENDING_APPROVAL_LIST: readonly PendingApprovalView[] = Object.freeze([]);
const DEFAULT_TURN_META_TIMEOUT_MS = 3_000;
const MAX_TURN_META_LINE_CHARS = 512;
const MAX_TURN_META_TOTAL_CHARS = 4_096;
const PLUGIN_EVENT_TOPIC_RE = /^[a-z][a-z0-9._:-]{0,127}$/;
const MAX_EVENT_DESCRIPTION_CHARS = 512;
const MAX_EVENT_SCHEMA_JSON_CHARS = 8_192;
const MAX_PENDING_TRIGGER_BUFFER = 16;
const MAX_QUEUED_WAKE_ALONE_TRIGGERS = 16;
const MAX_TRIGGER_PROMPT_CHARS = 4_096;
const MAX_TRIGGER_EVENT_CONTEXT_CHARS = 4_096;
const DEFAULT_TRIGGER_BUFFER_TTL_MS = 30 * 60 * 1_000;
const TRIGGER_WRITE_DENY_RULES: readonly DenyRule[] = Object.freeze([
  Object.freeze({
    tool: "scheduler_create_schedule",
    reason: "Creating schedules is forbidden inside trigger or attached-trigger turns.",
  }),
  Object.freeze({
    tool: "scheduler_create_trigger",
    reason: "Creating triggers is forbidden inside trigger or attached-trigger turns.",
  }),
  Object.freeze({
    tool: "scheduler_update",
    reason: "Updating scheduler rules is forbidden inside trigger or attached-trigger turns.",
  }),
  Object.freeze({
    tool: "scheduler_delete",
    reason: "Deleting scheduler rules is forbidden inside trigger or attached-trigger turns.",
  }),
]);

function pluginEventSchemaKey(source: string, topic: string): string {
  return `${source}\0${topic}`;
}

function formatPluginChannel(pluginName: string): string {
  return `${PLUGIN_CHANNEL_PREFIX}${pluginName}`;
}

function assertExternalChannelAllowed(channel: string, operation: string): void {
  if (channel.startsWith(PLUGIN_CHANNEL_PREFIX)) {
    throw new Error(
      `Channel "${channel}" uses reserved prefix "${PLUGIN_CHANNEL_PREFIX}" and cannot be supplied externally to ${operation}.`,
    );
  }
}

function sliceUtf8Bytes(raw: string, maxBytes: number): string {
  const buf = Buffer.from(raw, "utf8");
  if (buf.length <= maxBytes) return raw;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function truncateTriggerEventContext(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.replace(/\r\n/g, "\n").trim();
  if (cleaned.length === 0) return undefined;
  if (Buffer.byteLength(cleaned, "utf8") <= MAX_TRIGGER_EVENT_CONTEXT_CHARS) return cleaned;
  const preview = sliceUtf8Bytes(cleaned, Math.max(256, MAX_TRIGGER_EVENT_CONTEXT_CHARS - 96));
  return JSON.stringify({ truncated: true, preview });
}

function toSystemTriggerSignal(entry: BufferedTriggerEntry): SystemTriggerSignal {
  return {
    deliveryId: entry.deliveryId,
    ruleId: entry.ruleId,
    ruleName: entry.ruleName,
    kind: entry.kind,
    prompt: entry.prompt,
    triggeredAt: entry.triggeredAt,
    ...(entry.eventContext !== undefined ? { eventContext: entry.eventContext } : {}),
    ...(entry.coalescedCount > 1 ? { coalescedCount: entry.coalescedCount } : {}),
  };
}

function settleTriggerEntryOnce(
  entry: BufferedTriggerEntry,
  status: TriggerSettlementStatus,
  turnId?: string,
  reason?: string,
  writeUncertain?: boolean,
): void {
  if (entry.settled) return;
  entry.settled = true;
  if (!entry.onSettled) return;
  try {
    entry.onSettled({
      deliveryId: entry.deliveryId,
      status,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(writeUncertain === true ? { writeUncertain: true } : {}),
    });
  } catch {
  }
}

function validateAndFreezeEventSchema(
  source: string,
  schema: PluginEventSchemaDefinition,
): RegisteredPluginEventMeta {
  assertValidPluginEventTopic(schema.topic);
  if (typeof schema.description !== "string" || schema.description.trim().length === 0) {
    throw new Error(`Plugin "${source}" event "${schema.topic}" must provide a non-empty description.`);
  }
  const description = schema.description.trim();
  if (description.length > MAX_EVENT_DESCRIPTION_CHARS) {
    throw new Error(
      `Plugin "${source}" event "${schema.topic}" description exceeds ${MAX_EVENT_DESCRIPTION_CHARS} chars.`,
    );
  }
  let frozenPayloadSchema: JsonSchemaObject | undefined;
  if (schema.payloadSchema !== undefined) {
    const cloned = cloneAndFreezeJsonObject(
      schema.payloadSchema as JsonObject,
      `eventSchema(${schema.topic}).payloadSchema`,
    );
    const serialized = JSON.stringify(cloned);
    if (serialized.length > MAX_EVENT_SCHEMA_JSON_CHARS) {
      throw new Error(
        `Plugin "${source}" event "${schema.topic}" payloadSchema exceeds ${MAX_EVENT_SCHEMA_JSON_CHARS} chars.`,
      );
    }
    frozenPayloadSchema = cloned as JsonSchemaObject;
  }
  return Object.freeze({
    source,
    topic: schema.topic,
    description,
    ...(frozenPayloadSchema !== undefined ? { payloadSchema: frozenPayloadSchema } : {}),
    subscribable: schema.subscribable ?? true,
  });
}

function buildEffectiveTurnPermissionOverride(params: {
  readonly isStandaloneTrigger: boolean;
  readonly triggers: readonly BufferedTriggerEntry[];
  readonly untrustedBase: TurnTightenPolicy | undefined;
  readonly turnSnapshot: TurnTightenPolicy | undefined;
  readonly trusted: boolean;
}): TurnPermissionOverride | undefined {
  const hasTriggers = params.triggers.length > 0;
  if (!params.isStandaloneTrigger && !hasTriggers) {
    return mergeTurnPermissionOverride(params.untrustedBase, params.turnSnapshot, params.trusted);
  }

  const deny: DenyRule[] = [...TRIGGER_WRITE_DENY_RULES];
  const ask: AskRule[] = [];
  let disableFullAccess = false;
  let requireAskNonReadOnly = false;

  if (!params.isStandaloneTrigger && !params.trusted) {
    if (params.untrustedBase?.deny) deny.push(...params.untrustedBase.deny);
    if (params.untrustedBase?.ask) ask.push(...params.untrustedBase.ask);
    disableFullAccess = true;
  }

  if (params.turnSnapshot?.deny) deny.push(...params.turnSnapshot.deny);
  if (params.turnSnapshot?.ask) ask.push(...params.turnSnapshot.ask);

  for (const sig of params.triggers) {
    if (sig.turnPolicySnapshot?.deny) deny.push(...sig.turnPolicySnapshot.deny);
    if (sig.turnPolicySnapshot?.ask) ask.push(...sig.turnPolicySnapshot.ask);
    if (sig.disableFullAccess) {
      disableFullAccess = true;
      requireAskNonReadOnly = true;
    }
  }

  return {
    deny,
    ...(ask.length > 0 ? { ask } : {}),
    ...(disableFullAccess ? { disableFullAccess: true } : {}),
    ...(requireAskNonReadOnly ? { requireAskNonReadOnly: true } : {}),
  };
}

function assertValidPluginEventTopic(topic: string): void {
  if (typeof topic !== "string" || !PLUGIN_EVENT_TOPIC_RE.test(topic)) {
    throw new Error(
      `Invalid plugin event topic "${String(topic)}": expected match for ${PLUGIN_EVENT_TOPIC_RE.source}.`,
    );
  }
}

function assertValidPluginName(name: string, label = "Plugin name"): void {
  if (typeof name !== "string" || name.length === 0 || name !== name.trim()) {
    throw new Error(`${label} must be a non-empty string without leading or trailing whitespace.`);
  }
  if (name === "host") {
    throw new Error(`${label} "host" is reserved.`);
  }
}

function cloneRule<TRule extends DenyRule | AskRule>(rule: TRule, label: string): TRule {
  if (typeof rule !== "object" || rule === null) {
    throw new Error(`Invalid ${label}: expected rule object.`);
  }
  if (typeof rule.tool !== "string" || rule.tool.trim().length === 0) {
    throw new Error(`Invalid ${label}: "tool" must be a non-empty string.`);
  }
  if (typeof rule.reason !== "string") {
    throw new Error(`Invalid ${label}: "reason" must be a string.`);
  }
  if (rule.argPattern !== undefined && !(rule.argPattern instanceof RegExp)) {
    throw new Error(`Invalid ${label}: "argPattern" must be a RegExp when provided.`);
  }
  const cloned = {
    tool: rule.tool,
    reason: rule.reason,
    ...(rule.argPattern !== undefined
      ? { argPattern: new RegExp(rule.argPattern.source, rule.argPattern.flags) }
      : {}),
  };
  return Object.freeze(cloned) as TRule;
}

function cloneTurnPolicy(policy: TurnTightenPolicy | undefined): TurnTightenPolicy | undefined {
  if (!policy) return undefined;
  if (typeof policy !== "object" || policy === null) {
    throw new Error("Invalid turnPolicy: expected an object.");
  }
  let clonedDeny: readonly DenyRule[] | undefined;
  if (policy.deny !== undefined) {
    if (!Array.isArray(policy.deny)) {
      throw new Error('Invalid turnPolicy: "deny" must be an array.');
    }
    clonedDeny = Object.freeze(policy.deny.map((rule, idx) => cloneRule(rule, `deny[${idx}]`)));
  }
  let clonedAsk: readonly AskRule[] | undefined;
  if (policy.ask !== undefined) {
    if (!Array.isArray(policy.ask)) {
      throw new Error('Invalid turnPolicy: "ask" must be an array.');
    }
    clonedAsk = Object.freeze(policy.ask.map((rule, idx) => cloneRule(rule, `ask[${idx}]`)));
  }
  return Object.freeze({
    ...(clonedDeny ? { deny: clonedDeny } : {}),
    ...(clonedAsk ? { ask: clonedAsk } : {}),
  });
}

function mergeTurnPermissionOverride(
  untrustedBase: TurnTightenPolicy | undefined,
  turnSnapshot: TurnTightenPolicy | undefined,
  trusted: boolean,
): TurnPermissionOverride | undefined {
  if (trusted) {
    return turnSnapshot;
  }
  const deny: DenyRule[] = [
    ...(untrustedBase?.deny ?? []),
    ...(turnSnapshot?.deny ?? []),
  ];
  const ask: AskRule[] = [
    ...(untrustedBase?.ask ?? []),
    ...(turnSnapshot?.ask ?? []),
  ];
  return {
    ...(deny.length > 0 ? { deny } : {}),
    ...(ask.length > 0 ? { ask } : {}),
    disableFullAccess: true,
  };
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value) || Object.isFrozen(value)) {
    return value;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item, seen);
    }
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneAttachments(attachments: readonly UserAttachment[] | undefined): readonly UserAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments.map((att): UserAttachment => {
    switch (att.kind) {
      case "file":
        return { kind: "file", path: att.path };
      case "image_path":
        return { kind: "image_path", path: att.path };
      case "image_data":
        return {
          kind: "image_data",
          image: {
            mediaType: att.image.mediaType,
            dataBase64: att.image.dataBase64,
          },
        };
    }
  });
}

function cloneAndFreezeJsonValue(
  value: unknown,
  fieldPath: string,
  seen: Set<object>,
): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid JSON number at "${fieldPath}": non-finite numbers are not allowed.`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error(`Invalid JSON value at "${fieldPath}": circular reference detected.`);
    }
    seen.add(value);
    try {
      for (const ownKey of Reflect.ownKeys(value)) {
        if (ownKey === "length") continue;
        if (typeof ownKey === "symbol") {
          throw new Error(
            `Invalid JSON array at "${fieldPath}": symbol property "${String(ownKey)}" is not allowed.`,
          );
        }
        const idx = Number(ownKey);
        if (!Number.isInteger(idx) || idx < 0 || idx >= value.length || String(idx) !== ownKey) {
          throw new Error(
            `Invalid JSON array at "${fieldPath}": non-index own property "${ownKey}" is not allowed.`,
          );
        }
      }
      const cloned: JsonValue[] = [];
      for (let i = 0; i < value.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc) {
          throw new Error(`Invalid JSON array at "${fieldPath}[${i}]": sparse arrays are not allowed.`);
        }
        if (!("value" in desc) || !desc.enumerable) {
          throw new Error(
            `Invalid JSON array at "${fieldPath}[${i}]": accessor or non-enumerable properties are not allowed.`,
          );
        }
        cloned.push(cloneAndFreezeJsonValue(desc.value, `${fieldPath}[${i}]`, seen));
      }
      return Object.freeze(cloned);
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainJsonObject(value)) {
    if (seen.has(value)) {
      throw new Error(`Invalid JSON value at "${fieldPath}": circular reference detected.`);
    }
    seen.add(value);
    try {
      const out: Record<string, JsonValue> = {};
      for (const ownKey of Reflect.ownKeys(value)) {
        if (typeof ownKey === "symbol") {
          throw new Error(
            `Invalid JSON value at "${fieldPath}": symbol property "${String(ownKey)}" is not allowed.`,
          );
        }
        const desc = Object.getOwnPropertyDescriptor(value, ownKey);
        if (!desc) continue;
        if (!("value" in desc) || !desc.enumerable) {
          throw new Error(
            `Invalid JSON value at "${fieldPath}.${ownKey}": accessor or non-enumerable properties are not allowed.`,
          );
        }
        const clonedVal = cloneAndFreezeJsonValue(desc.value, `${fieldPath}.${ownKey}`, seen);
        Object.defineProperty(out, ownKey, {
          value: clonedVal,
          enumerable: true,
          writable: false,
          configurable: false,
        });
      }
      return Object.freeze(out);
    } finally {
      seen.delete(value);
    }
  }
  throw new Error(
    `Invalid JSON value at "${fieldPath}": only plain JSON objects, arrays, and finite primitives are allowed.`,
  );
}

function cloneAndFreezeJsonObject(value: unknown, fieldName: string): JsonObject {
  if (!isPlainJsonObject(value)) {
    throw new Error(`Invalid "${fieldName}": expected a plain JSON object.`);
  }
  return cloneAndFreezeJsonValue(value, fieldName, new Set<object>()) as JsonObject;
}

function toApprovalRequestView(request: ApprovalRequest): ApprovalRequestView {
  return deepFreeze<ApprovalRequestView>({
    callId: request.call.id,
    toolName: request.call.name,
    argumentsJson: request.call.argumentsJson,
    args: structuredClone(request.args),
    riskLevel: request.tool.riskLevel,
    concurrencySafe: request.tool.concurrencySafe,
    reasons: [...request.reasons],
    forced: request.forced === true,
    ...(request.targetToolName !== undefined ? { targetToolName: request.targetToolName } : {}),
    ...(request.targetDigest !== undefined ? { targetDigest: request.targetDigest } : {}),
    sessionMemoryAllowed: request.sessionMemoryAllowed !== false,
  });
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function isKnownProtocol(raw: string | undefined): raw is ProviderProtocol {
  return (
    raw === "anthropic-messages" ||
    raw === "openai-completions" ||
    raw === "openai-responses"
  );
}

function buildInitialActiveModel(config: SessionHostConfig): ActiveModelSnapshot {
  if (config.initialModel) {
    return deepFreeze({
      ...config.initialModel,
      supportedEfforts: [...config.initialModel.supportedEfforts],
    });
  }
  const protocol = isKnownProtocol(config.provider.protocol) ? config.provider.protocol : undefined;
  return deepFreeze({
    profileId: "default",
    label: config.provider.modelId,
    modelId: config.provider.modelId,
    ...(protocol ? { protocol } : {}),
    ...(config.provider.endpointDigest ? { endpointDigest: config.provider.endpointDigest } : {}),
    supportedEfforts: [],
    contextWindow: config.contextPressure.contextWindow,
    maxOutputTokens: config.contextPressure.maxOutputTokens ?? 4_096,
    nativeWebSearch: false,
  });
}

function activeModelEquals(a: ActiveModelSnapshot, b: ActiveModelSnapshot): boolean {
  return (
    a.profileId === b.profileId &&
    a.label === b.label &&
    a.modelId === b.modelId &&
    a.protocol === b.protocol &&
    a.endpointDigest === b.endpointDigest &&
    a.reasoningEffort === b.reasoningEffort &&
    a.contextWindow === b.contextWindow &&
    a.maxOutputTokens === b.maxOutputTokens &&
    a.nativeWebSearch === b.nativeWebSearch &&
    Boolean(a.nativeWebFetch) === Boolean(b.nativeWebFetch) &&
    stringArraysEqual(a.supportedEfforts, b.supportedEfforts)
  );
}

function estimateOutboundContextTokens(ctx: {
  readonly system: readonly SystemBlock[];
  readonly tools: readonly ToolSchema[];
  readonly messages: readonly LlmMessage[];
}): number {
  let total = 0;
  for (const block of ctx.system) {
    total += estimateTokens(block.text) + 4;
  }
  if (ctx.tools.length > 0) {
    total += estimateTokens(JSON.stringify(ctx.tools));
  }
  for (const msg of ctx.messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

function recoverColdContextState(
  events: readonly SessionEvent[],
  activeModel: ActiveModelSnapshot,
): { readonly lastActualInputTokens: number; readonly needsRecheck: boolean } {
  const hasConversationEvents = events.some(
    (ev) =>
      ev.type === "user_message" ||
      ev.type === "assistant_message" ||
      ev.type === "tool_result" ||
      ev.type === "segment_started",
  );
  let usageIndex = -1;
  let recoveredTokens = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === "segment_started" || ev.type === "tool_cleared_checkpoint") {
      return { lastActualInputTokens: 0, needsRecheck: hasConversationEvents };
    }
    if (ev.type === "usage_recorded") {
      if (ev.source === "compaction") continue;
      usageIndex = i;
      recoveredTokens = totalInputTokens(ev.usage);
      break;
    }
  }
  if (usageIndex === -1) {
    return { lastActualInputTokens: 0, needsRecheck: hasConversationEvents };
  }
  let matchingHeader: Extract<SessionEvent, { type: "request_header" }> | null = null;
  for (let i = usageIndex - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && ev.type === "request_header") {
      matchingHeader = ev;
      break;
    }
  }
  if (!matchingHeader) {
    return { lastActualInputTokens: recoveredTokens, needsRecheck: true };
  }
  const h = matchingHeader.header;
  const sameOrigin =
    h.model === activeModel.modelId &&
    h.profileId !== undefined &&
    h.profileId === activeModel.profileId &&
    h.protocol === activeModel.protocol &&
    h.endpointDigest === activeModel.endpointDigest;
  const prevBudget =
    h.contextWindow !== undefined && h.maxOutputTokens !== undefined
      ? h.contextWindow - h.maxOutputTokens
      : undefined;
  const currentBudget = activeModel.contextWindow - activeModel.maxOutputTokens;
  const budgetCompatible = prevBudget !== undefined && currentBudget >= prevBudget;
  return {
    lastActualInputTokens: recoveredTokens,
    needsRecheck: !sameOrigin || !budgetCompatible,
  };
}

function recoverLastDeliveredDate(events: readonly SessionEvent[], fallbackDate: string): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev || ev.type !== "assistant_message") continue;
    for (let j = i - 1; j >= 0; j--) {
      const prev = events[j];
      if (prev && prev.type === "user_message") {
        const parsed = new Date(prev.ts);
        if (!Number.isNaN(parsed.getTime())) {
          return formatIsoDate(parsed);
        }
        break;
      }
    }
    const fallbackParsed = new Date(ev.ts);
    return Number.isNaN(fallbackParsed.getTime()) ? fallbackDate : formatIsoDate(fallbackParsed);
  }
  return fallbackDate;
}

function recoverLastPluginTurnMeta(events: readonly SessionEvent[]): readonly string[] | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === "segment_started") {
      return null;
    }
    if (ev.carriedFrom !== undefined) continue;
    if (ev.type === "user_message") {
      if (ev.turnMetaLines && ev.turnMetaLines.length > 0) {
        const pluginLines = ev.turnMetaLines.filter(
          (line) => !line.startsWith("current_date:") && !line.startsWith("sent_at:"),
        );
        if (pluginLines.length > 0) {
          return pluginLines;
        }
      }
      if (ev.pluginTurnMetaCleared === true) {
        return [];
      }
    }
  }
  return null;
}

function stringArraysEqual(
  a: readonly string[] | null,
  b: readonly string[] | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isEffectiveRelief(
  result: PressureReliefResult,
): result is Exclude<PressureReliefResult, { action: "none" } | { action: "skipped" }> {
  return result.action === "tool_cleared" || result.action === "compacted";
}

function validateTurnMetaBatch(
  rawLines: unknown,
  source: string,
  remainingChars: number,
): readonly string[] {
  if (!Array.isArray(rawLines)) {
    throw new Error(`Plugin "${source}" turnMetaProvider must return an array of strings.`);
  }
  const validated: string[] = [];
  let batchChars = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (typeof raw !== "string") {
      throw new Error(`Plugin "${source}" turnMetaProvider line[${i}] must be a string.`);
    }
    if (raw.includes("\n") || raw.includes("\r")) {
      throw new Error(`Plugin "${source}" turnMetaProvider line[${i}] must not contain newlines.`);
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.length > MAX_TURN_META_LINE_CHARS) {
      throw new Error(
        `Plugin "${source}" turnMetaProvider line[${i}] exceeds max length (${MAX_TURN_META_LINE_CHARS} chars).`,
      );
    }
    const lower = trimmed.toLowerCase();
    if (lower.includes("<turn_meta") || lower.includes("</turn_meta")) {
      throw new Error(
        `Plugin "${source}" turnMetaProvider line[${i}] contains reserved <turn_meta> tag.`,
      );
    }
    if (trimmed.startsWith("current_date:") || trimmed.startsWith("sent_at:")) {
      const reservedPrefix = trimmed.startsWith("current_date:") ? "current_date:" : "sent_at:";
      throw new Error(
        `Plugin "${source}" turnMetaProvider line[${i}] uses reserved prefix "${reservedPrefix}".`,
      );
    }
    batchChars += trimmed.length;
    if (batchChars > remainingChars) {
      throw new Error(
        `Plugin "${source}" turnMetaProvider exceeds total turn_meta budget (${MAX_TURN_META_TOTAL_CHARS} chars).`,
      );
    }
    validated.push(trimmed);
  }
  return validated;
}

export class DefaultSessionHost implements SessionHost {
  private readonly sessionDir: string;
  private readonly blobDir: string;
  private readonly store: SegmentedSessionStore;
  private readonly tools = new ToolRegistry();
  private readonly hooks: HookRunner;
  private readonly permissions: PermissionGate;
  private readonly commands = new CommandRegistry();
  private readonly bridge: ReturnType<typeof createRuntimeBridge>;
  private readonly fileOpener = createPlatformAttachmentOpener();
  private readonly trustedChannels: ReadonlySet<string>;
  private readonly untrustedChannelPolicy: TurnTightenPolicy | undefined;
  private readonly turnMetaTimeoutMs: number;
  private readonly now: () => Date;

  private status: HostLifecycleStatus = "created";
  private frozenPrefix: FrozenPrefix | null = null;
  private pendingPrefixRefresh: PrefixRefreshUrgency | null = null;
  private boundaryPrefixRefreshPending = false;
  private prefixGeneration = 0;
  private toolRegistryVersion = 0;
  private frozenToolRegistryVersion = -1;
  private requestHeaderLogged = false;
  private lastActualInputTokens = 0;
  private lastDeliveredDate: string;
  private lastEmittedPluginTurnMeta: readonly string[] | null = null;

  private readonly subscribers = new Map<string, SubscriberEntry>();
  private readonly pluginApprovers = new Map<string, PluginApproverEntry>();
  private activePreAppendTriggers: BufferedTriggerEntry[] | null = null;
  private readonly pluginListeners = new Set<PluginListenerEntry>();
  private readonly prefixProviders = new Set<PrefixProviderEntry>();
  private readonly turnMetaProviders = new Set<TurnMetaProviderEntry>();
  private readonly pluginEventSchemas = new Map<string, RegisteredPluginEventMeta>();
  private readonly pendingTriggerBuffer: BufferedTriggerEntry[] = [];
  private suppressTriggerFlushAfterAbort = false;
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly taskQueue: ScheduledTask[] = [];
  private readonly hostDisposers: Disposer[] = [];
  private readonly managedPlugins = new Map<string, ManagedPluginEntry>();
  private nextPluginOrder = 0;
  private nextActivationSeq = 0;
  private activePluginActivationRevoker: (() => void) | null = null;

  private startController: AbortController | null = null;
  private activeProvider: ModelProvider;
  private activeModel: ActiveModelSnapshot;
  private activeContextPressure: ContextPressureConfig;
  private activeLoopGuard: LoopGuardConfig;
  private needsContextBudgetRecheck = false;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopRequested = false;
  private drainPromise: Promise<void> | null = null;
  private activeWorkController: AbortController | null = null;
  private activePluginController: AbortController | null = null;
  private activeTurnId: string | null = null;
  private activeTurnWriteFailed = false;
  private activeTurnWriteFailureMessage: string | null = null;
  private auditWriteQueue: Promise<void> = Promise.resolve();
  private readonly activeCommands = new Map<string, ActiveCommandRecord>();
  private readonly pendingEventQueue: PendingEventItem[] = [];
  private dispatchingEvents = false;
  private eventsClosed = false;

  constructor(private readonly config: SessionHostConfig) {
    this.activeProvider = config.provider;
    this.activeContextPressure = config.contextPressure;
    this.activeLoopGuard = config.loopGuard;
    this.activeModel = buildInitialActiveModel(config);
    this.sessionDir = path.resolve(config.sessionDir);
    this.blobDir = path.join(this.sessionDir, "blobs");
    this.now = config.now ?? (() => new Date());
    this.store = new SegmentedSessionStore(this.sessionDir, this.now);
    this.lastDeliveredDate = formatIsoDate(this.now());
    this.trustedChannels = new Set(config.trustedChannels ?? DEFAULT_TRUSTED_CHANNELS);
    this.untrustedChannelPolicy = cloneTurnPolicy(config.untrustedChannelPolicy);
    const configuredTimeout = config.turnMetaTimeoutMs ?? DEFAULT_TURN_META_TIMEOUT_MS;
    if (!Number.isFinite(configuredTimeout) || configuredTimeout < 1) {
      throw new Error(
        `Invalid turnMetaTimeoutMs: expected positive number, got ${configuredTimeout}.`,
      );
    }
    this.turnMetaTimeoutMs = configuredTimeout;
    this.hooks = new HookRunner((hookName, error) => {
      this.reportError(`hook:${hookName}`, error);
    });
    this.permissions = new PermissionGate(config.permissionPolicy);
    this.bridge = createRuntimeBridge({
      tools: this.tools,
      hooks: this.hooks,
      permissions: this.permissions,
      onBlocked: (record) => this.enqueueAuditWrite(record),
    });
  }

  private enqueueAuditWrite(record: {
    readonly hookName: string;
    readonly toolName: string;
    readonly reason: string;
  }): Promise<void> {
    const task = this.auditWriteQueue.then(async () => {
      if (
        this.activeTurnWriteFailed ||
        this.status === "recovery_required" ||
        this.status === "stopping" ||
        this.status === "disposed"
      ) {
        throw new Error(
          this.activeTurnWriteFailureMessage ??
            `Cannot append hook_blocked while SessionHost is "${this.status}".`,
        );
      }
      try {
        await this.store.append({
          type: "hook_blocked",
          hookName: record.hookName,
          toolName: record.toolName,
          reason: record.reason,
        });
      } catch (writeError) {
        this.activeTurnWriteFailed = true;
        const detail = writeError instanceof Error ? writeError.message : String(writeError);
        this.activeTurnWriteFailureMessage = `Failed to append hook_blocked: ${detail}`;
        this.enterRecoveryRequired(this.activeTurnWriteFailureMessage);
        this.activeWorkController?.abort();
        throw writeError;
      }
    });
    this.auditWriteQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private reportError(source: string, error: unknown): void {
    try {
      this.config.onError?.(source, error);
    } catch {
      void 0;
    }
  }

  private isTrustedChannel(channel: string): boolean {
    return this.trustedChannels.has(channel);
  }

  private setStatus(next: HostLifecycleStatus): void {
    if (this.status === next) return;
    const prev = this.status;
    this.status = next;
    this.emitEvent({ type: "state_changed", prev, next });
  }

  private isPluginGuardActive(guard: PluginEventGuard): boolean {
    if (this.stopRequested || this.eventsClosed) return false;
    const entry = this.managedPlugins.get(guard.source);
    return entry !== undefined && entry.active && entry.activationSeq === guard.activationSeq;
  }

  private emitEventsBatch(items: readonly PendingEventItem[]): void {
    if (this.eventsClosed || items.length === 0) return;
    for (const item of items) {
      this.pendingEventQueue.push({
        event: deepFreeze(item.event),
        ...(item.pluginGuard ? { pluginGuard: item.pluginGuard } : {}),
      });
    }
    if (this.dispatchingEvents) return;

    this.dispatchingEvents = true;
    try {
      while (this.pendingEventQueue.length > 0 && !this.eventsClosed) {
        const item = this.pendingEventQueue.shift();
        if (!item) continue;
        if (item.pluginGuard && !this.isPluginGuardActive(item.pluginGuard)) {
          continue;
        }
        const current = item.event;
        for (const sub of [...this.subscribers.values()]) {
          if (!sub.active) continue;
          try {
            sub.listener(current);
          } catch (error) {
            this.reportError(`subscriber:${sub.id}`, error);
          }
        }
        for (const entry of [...this.pluginListeners]) {
          if (!entry.active) continue;
          try {
            const result = entry.listener(current);
            if (result instanceof Promise) {
              result.catch((error) => {
                this.reportError("plugin:onHostEvent", error);
              });
            }
          } catch (error) {
            this.reportError("plugin:onHostEvent", error);
          }
        }
      }
    } finally {
      this.dispatchingEvents = false;
      if (this.eventsClosed) {
        this.pendingEventQueue.length = 0;
      }
    }
  }

  private emitEvent(event: HostEvent, pluginGuard?: PluginEventGuard): void {
    this.emitEventsBatch([{ event, ...(pluginGuard ? { pluginGuard } : {}) }]);
  }

  private hasActiveApprover(): boolean {
    for (const sub of this.subscribers.values()) {
      if (sub.active && sub.canApprove) return true;
    }
    for (const approver of this.pluginApprovers.values()) {
      if (approver.active) return true;
    }
    return false;
  }

  private hasActivePluginApprover(pluginName: string): boolean {
    for (const approver of this.pluginApprovers.values()) {
      if (approver.active && approver.pluginName === pluginName) return true;
    }
    return false;
  }

  private revokePluginApprovers(
    pluginName: string,
    reason: string,
    activationSeq?: number,
  ): void {
    let removedAny = false;
    for (const [id, approver] of [...this.pluginApprovers.entries()]) {
      if (approver.pluginName !== pluginName) continue;
      if (activationSeq !== undefined && approver.activationSeq !== activationSeq) continue;
      if (approver.active) {
        approver.active = false;
        removedAny = true;
      }
      this.pluginApprovers.delete(id);
    }
    if (removedAny && !this.hasActiveApprover()) {
      this.rejectAllPendingApprovals(reason);
    }
  }

  private revokeAllPluginApprovers(): void {
    for (const [id, approver] of [...this.pluginApprovers.entries()]) {
      approver.active = false;
      this.pluginApprovers.delete(id);
    }
  }

  private settleApproval(
    approvalId: string,
    response: ApprovalResponse,
    approverId?: string,
  ): boolean {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry || entry.settled) return false;
    entry.settled = true;
    this.pendingApprovals.delete(approvalId);

    if (
      this.pendingApprovals.size === 0 &&
      this.status === "awaiting_approval" &&
      !this.stopRequested
    ) {
      this.setStatus("running");
    }

    this.emitEvent({
      type: "approval_resolved",
      approvalId,
      turnId: entry.view.turnId,
      channel: entry.view.channel,
      decision: response.decision,
      ...(response.decision === "deny" && response.reason !== undefined
        ? { reason: response.reason }
        : {}),
      ...(approverId !== undefined ? { approverId } : {}),
    });

    entry.resolve(response);
    return true;
  }

  private rejectAllPendingApprovals(reason: string): void {
    for (const approvalId of [...this.pendingApprovals.keys()]) {
      this.settleApproval(approvalId, { decision: "deny", reason });
    }
  }

  private markPrefixDirty(urgency: PrefixRefreshUrgency): void {
    this.prefixGeneration++;
    if (urgency === "next_turn" || this.pendingPrefixRefresh === null) {
      this.pendingPrefixRefresh = urgency;
    }
  }

  private async refreshPrefix(signal: AbortSignal): Promise<void> {
    const startGen = this.prefixGeneration;
    let baseBlocks: readonly SystemBlock[];
    try {
      baseBlocks = await this.config.prefixProvider(signal);
    } catch (error) {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Host prefixProvider failed: ${detail}`, { cause: error });
    }
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const systemBlocks: SystemBlock[] = [...baseBlocks];
    const orderedPrefixProviders = [...this.prefixProviders].sort((a, b) =>
      a.pluginOrder !== b.pluginOrder ? a.pluginOrder - b.pluginOrder : a.regIndex - b.regIndex,
    );
    for (const entry of orderedPrefixProviders) {
      if (!entry.active) continue;
      let contributed: readonly SystemBlock[];
      try {
        contributed = await entry.provider(signal);
      } catch (error) {
        if (signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Plugin "${entry.source}" prefixProvider failed: ${detail}`, {
          cause: error,
        });
      }
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      for (const block of contributed) {
        if (block.text.trim().length === 0) continue;
        systemBlocks.push(block);
      }
    }
    const capturedToolVersion = this.toolRegistryVersion;
    const nextPrefix = freezePrefix({
      systemBlocks,
      tools: this.tools.getSchemas(),
    });
    this.frozenPrefix = nextPrefix;
    this.frozenToolRegistryVersion = capturedToolVersion;
    if (this.prefixGeneration === startGen) {
      this.pendingPrefixRefresh = null;
      this.boundaryPrefixRefreshPending = false;
    }
    this.emitEvent({ type: "prefix_refreshed", prefixHash: nextPrefix.prefixHash });
  }

  private async ensurePrefixFreshForModelCall(
    signal: AbortSignal,
    options?: { readonly includeNextTurn?: boolean },
  ): Promise<void> {
    const includeNextTurn = options?.includeNextTurn ?? true;
    const toolVersionMismatch =
      this.frozenPrefix === null || this.frozenToolRegistryVersion !== this.toolRegistryVersion;
    const needsRefresh =
      toolVersionMismatch ||
      (includeNextTurn &&
        (this.pendingPrefixRefresh === "next_turn" ||
          (this.boundaryPrefixRefreshPending && this.pendingPrefixRefresh !== null)));
    if (!needsRefresh) return;

    try {
      await this.refreshPrefix(signal);
    } catch (refreshError) {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      this.reportError("prefix:refresh", refreshError);
      if (
        this.frozenPrefix === null ||
        this.frozenToolRegistryVersion !== this.toolRegistryVersion
      ) {
        throw refreshError;
      }
    }
  }

  private async runDisposersLifo(disposers: Disposer[]): Promise<void> {
    while (disposers.length > 0) {
      const cleanup = disposers.pop();
      if (!cleanup) continue;
      try {
        await cleanup();
      } catch (error) {
        this.reportError("dispose", error);
      }
    }
  }

  private runSlotDisposersSync(disposers: Disposer[]): void {
    while (disposers.length > 0) {
      const cleanup = disposers.pop();
      if (!cleanup) continue;
      try {
        const res = cleanup();
        if (res instanceof Promise) {
          res.catch((error) => {
            this.reportError("dispose:slot", error);
          });
        }
      } catch (error) {
        this.reportError("dispose:slot", error);
      }
    }
  }

  private revokeAllPluginWriteApis(): void {
    this.activePluginActivationRevoker?.();
    for (const entry of this.managedPlugins.values()) {
      entry.approverRegistrationClosed = true;
      entry.revokeWrites?.();
    }
    this.revokeAllPluginApprovers();
  }

  private maybeReopenApproverRegistration(pluginName: string): void {
    if (this.stopRequested) return;
    const targetEntry = this.managedPlugins.get(pluginName);
    if (!targetEntry || !targetEntry.active) return;
    const stillPendingDisableOrUnload = this.taskQueue.some(
      (task) =>
        (task.kind === "plugin_unload" && task.pluginName === pluginName) ||
        (task.kind === "plugin_set_enabled" && task.pluginName === pluginName && !task.enabled),
    );
    if (!stillPendingDisableOrUnload) {
      targetEntry.approverRegistrationClosed = false;
    }
  }

  private isCommandOriginStillValid(origin: CommandOrigin): boolean {
    if (
      this.stopRequested ||
      this.status === "stopping" ||
      this.status === "disposed" ||
      this.status === "recovery_required"
    ) {
      return false;
    }
    const activeCmd = this.activeCommands.get(origin.commandId);
    if (!activeCmd || activeCmd.controller.signal.aborted) {
      return false;
    }
    if (origin.invokerPlugin !== undefined) {
      const invokerEntry = this.managedPlugins.get(origin.invokerPlugin);
      if (
        !invokerEntry ||
        !invokerEntry.active ||
        invokerEntry.activationSeq !== origin.invokerActivationSeq
      ) {
        return false;
      }
    }
    if (origin.isHost) {
      return true;
    }
    const pluginEntry = this.managedPlugins.get(origin.source);
    return (
      pluginEntry !== undefined &&
      pluginEntry.active &&
      pluginEntry.activationSeq === origin.activationSeq
    );
  }

  private rejectQueuedTasksByPluginSource(pluginName: string, reason: string): void {
    const affectedDisableTargets = new Set<string>();
    for (let i = this.taskQueue.length - 1; i >= 0; i--) {
      const task = this.taskQueue[i];
      if (!task || task.kind === "turn") continue;
      if (
        task.origin &&
        ((!task.origin.isHost && task.origin.source === pluginName) ||
          task.origin.invokerPlugin === pluginName)
      ) {
        if (task.kind === "plugin_set_enabled" && !task.enabled) {
          affectedDisableTargets.add(task.pluginName);
        }
        this.taskQueue.splice(i, 1);
        if (!task.settled) {
          task.settled = true;
          task.reject(new Error(reason));
        }
      }
    }
    for (const targetName of affectedDisableTargets) {
      this.maybeReopenApproverRegistration(targetName);
    }
  }

  private async deactivatePluginEntry(entry: ManagedPluginEntry): Promise<DeactivationImpact> {
    const touchedTools = entry.toolNames.length > 0;
    const touchedPrefixProviders = entry.prefixProviderCount > 0;
    const touchedTurnMeta = entry.turnMetaProviderCount > 0;
    const prevActivationSeq = entry.activationSeq;

    entry.approverRegistrationClosed = true;
    entry.revokeWrites?.();
    entry.closeDispose?.();
    entry.revokeWrites = null;
    entry.closeDispose = null;
    entry.active = false;
    entry.activationSeq = 0;

    this.revokePluginApprovers(
      entry.name,
      `Approving plugin "${entry.name}" was deactivated.`,
    );
    if (prevActivationSeq > 0) {
      this.cancelPendingTriggersInternal(
        undefined,
        `Plugin "${entry.name}" was deactivated.`,
        { pluginName: entry.name, activationSeq: prevActivationSeq },
      );
    }

    const slotDisposers = entry.slotDisposers;
    entry.slotDisposers = [];
    this.runSlotDisposersSync(slotDisposers);
    if (touchedTools) {
      this.toolRegistryVersion++;
    }

    entry.toolNames = [];
    entry.commandNames = [];
    entry.prefixProviderCount = 0;
    entry.turnMetaProviderCount = 0;

    this.rejectQueuedTasksByPluginSource(
      entry.name,
      `Plugin "${entry.name}" was deactivated before queued command task could execute.`,
    );

    const inflightPromises: Promise<unknown>[] = [];
    for (const cmd of this.activeCommands.values()) {
      if ((!cmd.isHost && cmd.source === entry.name) || cmd.invokerPlugin === entry.name) {
        cmd.controller.abort();
        if (cmd.promise) {
          inflightPromises.push(cmd.promise);
        }
      }
    }
    if (inflightPromises.length > 0) {
      await Promise.allSettled(inflightPromises);
    }

    const userDisposers = entry.userDisposers;
    entry.userDisposers = [];
    await this.runDisposersLifo(userDisposers);

    return { touchedTools, touchedPrefixProviders, touchedTurnMeta };
  }

  private async deactivateAllActivePluginsLifo(): Promise<void> {
    const activeEntries = [...this.managedPlugins.values()]
      .filter(
        (entry) =>
          entry.active || entry.slotDisposers.length > 0 || entry.userDisposers.length > 0,
      )
      .sort((a, b) => b.activationSeq - a.activationSeq);
    for (const entry of activeEntries) {
      await this.deactivatePluginEntry(entry);
    }
  }

  private async activatePluginEntry(
    entry: ManagedPluginEntry,
    signal: AbortSignal,
    bufferedEvents: PendingEventItem[],
    isStarted: () => boolean,
  ): Promise<ActivationImpact> {
    entry.slotDisposers = [];
    entry.userDisposers = [];
    entry.toolNames = [];
    entry.commandNames = [];
    entry.prefixProviderCount = 0;
    entry.turnMetaProviderCount = 0;
    entry.approverRegistrationClosed = false;
    const activationSeq = ++this.nextActivationSeq;
    entry.activationSeq = activationSeq;

    const pluginName = entry.name;
    let registrationOpen = true;
    let writeRevoked = false;
    let disposeClosed = false;
    let committed = false;
    let published = false;

    const stagedTools: Array<{ readonly name: string; readonly tool: ToolDefinition }> = [];
    const stagedToolNames = new Set<string>();
    const stagedHooks: StagedHookEntry[] = [];
    const stagedCommands: Array<{ readonly name: string; readonly command: SlashCommandDefinition }> = [];
    const stagedCommandNames = new Set<string>();
    const stagedPrefixProviders: PrefixProvider[] = [];
    const stagedTurnMetaProviders: TurnMetaProvider[] = [];
    const stagedEventSchemas: RegisteredPluginEventMeta[] = [];
    const stagedEventSchemaKeys = new Set<string>();
    const stagedListeners: Array<(event: HostEvent) => Promise<void> | void> = [];
    const stagedEvents: StagedPluginBroadcastEvent[] = [];
    const stagedInvalidations: PrefixRefreshUrgency[] = [];

    const assertRegistrationAllowed = (method: string): void => {
      if (writeRevoked || !registrationOpen) {
        throw new Error(`Plugin "${pluginName}" API "${method}" has been revoked.`);
      }
    };

    const isReadAllowed = (): boolean => !writeRevoked && entry.activationSeq === activationSeq;
    const pluginChannel = formatPluginChannel(pluginName);
    const triggerOwner: TriggerOwner = { pluginName, activationSeq };

    const assertRuntimeActionAllowed = (method: string): void => {
      if (writeRevoked || this.stopRequested || entry.activationSeq !== activationSeq) {
        throw new Error(`Plugin "${pluginName}" runtime API "${method}" has been revoked.`);
      }
      if (!committed || !isStarted() || !entry.active) {
        throw new Error(
          `Plugin "${pluginName}" cannot call "${method}" before setup() commits and SessionHost is ready.`,
        );
      }
    };

    const api: HostExtensionApi = {
      pluginName,
      startSignal: signal,
      pluginChannel,
      registerTool: (tool: ToolDefinition) => {
        assertRegistrationAllowed("registerTool");
        const toolName = tool.name;
        const trimmed = toolName.trim();
        if (trimmed.length === 0) {
          throw new Error("Tool name must be a non-empty string.");
        }
        if (this.tools.has(toolName) || stagedToolNames.has(toolName)) {
          throw new Error(`Tool "${toolName}" is already registered.`);
        }
        const frozenTool: ToolDefinition = Object.freeze({
          name: toolName,
          description: tool.description,
          inputSchema: tool.inputSchema,
          riskLevel: tool.riskLevel,
          concurrencySafe: tool.concurrencySafe,
          ...(tool.resolvePolicyTarget
            ? {
                resolvePolicyTarget: (
                  args: Readonly<Record<string, unknown>>,
                  targetSignal?: AbortSignal,
                ) => tool.resolvePolicyTarget!(args, targetSignal),
              }
            : {}),
          execute: (args: Record<string, unknown>, ctx: ToolExecutionContext) =>
            tool.execute(args, ctx),
        });
        stagedToolNames.add(toolName);
        stagedTools.push({ name: toolName, tool: frozenTool });
      },
      addHook: <K extends LifecycleHookName>(name: K, handler: LifecycleHookMap[K]) => {
        assertRegistrationAllowed("addHook");
        stagedHooks.push({ name, handler } as StagedHookEntry);
      },
      registerCommand: (command) => {
        assertRegistrationAllowed("registerCommand");
        const cmdName = command.name;
        this.commands.validateName(cmdName);
        if (this.commands.has(cmdName) || stagedCommandNames.has(cmdName)) {
          throw new Error(`Slash command "/${cmdName}" is already registered.`);
        }
        const frozenCommand: SlashCommandDefinition =
          command.mode === "control"
            ? Object.freeze({
                name: cmdName,
                description: command.description,
                ...(command.usage !== undefined ? { usage: command.usage } : {}),
                mode: "control" as const,
                ...(command.requiresTrustedChannel !== undefined
                  ? { requiresTrustedChannel: command.requiresTrustedChannel }
                  : {}),
                execute: (args: string, ctx: ControlCommandContext) => command.execute(args, ctx),
              })
            : Object.freeze({
                name: cmdName,
                description: command.description,
                ...(command.usage !== undefined ? { usage: command.usage } : {}),
                mode: "inline_expand" as const,
                ...(command.requiresTrustedChannel !== undefined
                  ? { requiresTrustedChannel: command.requiresTrustedChannel }
                  : {}),
                execute: (args: string, ctx: ExpandCommandContext) => command.execute(args, ctx),
              });
        stagedCommandNames.add(cmdName);
        stagedCommands.push({ name: cmdName, command: frozenCommand });
      },
      registerPrefixProvider: (provider) => {
        assertRegistrationAllowed("registerPrefixProvider");
        stagedPrefixProviders.push(provider);
      },
      registerTurnMetaProvider: (provider) => {
        assertRegistrationAllowed("registerTurnMetaProvider");
        stagedTurnMetaProviders.push(provider);
      },
      registerPluginEventSchema: (schema) => {
        assertRegistrationAllowed("registerPluginEventSchema");
        const meta = validateAndFreezeEventSchema(pluginName, schema);
        const key = pluginEventSchemaKey(pluginName, meta.topic);
        if (this.pluginEventSchemas.has(key) || stagedEventSchemaKeys.has(key)) {
          throw new Error(
            `Plugin "${pluginName}" event schema "${meta.topic}" is already registered.`,
          );
        }
        stagedEventSchemaKeys.add(key);
        stagedEventSchemas.push(meta);
      },
      invalidatePrefix: (urgency) => {
        if (writeRevoked) return;
        if (!committed) {
          stagedInvalidations.push(urgency);
          return;
        }
        this.markPrefixDirty(urgency);
      },
      notify: (notification) => {
        if (writeRevoked || this.stopRequested) return;
        const safeMetadata =
          notification.metadata !== undefined
            ? cloneAndFreezeJsonObject(notification.metadata, "notification.metadata")
            : undefined;
        if (writeRevoked || this.stopRequested) return;
        const full: HostNotification = {
          level: notification.level,
          title: notification.title,
          body: notification.body,
          source: pluginName,
          ...(safeMetadata !== undefined ? { metadata: safeMetadata } : {}),
        };
        const event: StagedPluginBroadcastEvent = { type: "notification", notification: full };
        if (!committed) {
          stagedEvents.push(event);
          return;
        }
        const guard: PluginEventGuard = { source: pluginName, activationSeq };
        if (!isStarted()) {
          bufferedEvents.push({ event, pluginGuard: guard });
          return;
        }
        if (!published) {
          stagedEvents.push(event);
          return;
        }
        this.emitEvent(event, guard);
      },
      emitPluginEvent: (topic, payload) => {
        if (writeRevoked || this.stopRequested) return;
        assertValidPluginEventTopic(topic);
        const safePayload =
          payload !== undefined
            ? cloneAndFreezeJsonObject(payload, "pluginEvent.payload")
            : undefined;
        if (writeRevoked || this.stopRequested) return;
        const event: StagedPluginBroadcastEvent = {
          type: "plugin_event",
          source: pluginName,
          topic,
          ...(safePayload !== undefined ? { payload: safePayload } : {}),
        };
        if (!committed) {
          stagedEvents.push(event);
          return;
        }
        const guard: PluginEventGuard = { source: pluginName, activationSeq };
        if (!isStarted()) {
          bufferedEvents.push({ event, pluginGuard: guard });
          return;
        }
        if (!published) {
          stagedEvents.push(event);
          return;
        }
        this.emitEvent(event, guard);
      },
      getHostStatus: () => {
        if (!isReadAllowed()) return "disposed";
        return this.status;
      },
      listPlugins: () => {
        if (!isReadAllowed()) return EMPTY_PLUGIN_META_LIST;
        return this.listPlugins();
      },
      listPluginEvents: () => {
        if (!isReadAllowed()) return EMPTY_PLUGIN_EVENT_LIST;
        return this.listPluginEvents();
      },
      readEvents: async () => {
        if (!isReadAllowed()) return [];
        const events = await this.store.loadAll();
        if (!isReadAllowed()) return [];
        return events;
      },
      readSegments: async (options?: ReadSegmentsOptions) => {
        if (!isReadAllowed()) return [];
        const segments = await this.store.loadAllSegments(options);
        if (!isReadAllowed()) return [];
        return segments;
      },
      onHostEvent: (listener) => {
        assertRegistrationAllowed("onHostEvent");
        stagedListeners.push(listener);
      },
      onDispose: (cleanup) => {
        if (disposeClosed) return;
        entry.userDisposers.push(cleanup);
      },
      sendMessage: (input: PluginSendMessageInput) => {
        try {
          assertRuntimeActionAllowed("sendMessage");
        } catch (error) {
          return Promise.reject(error);
        }
        return this.enqueueTurnMessage(
          {
            text: input.text,
            ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
            ...(input.correlationMeta !== undefined
              ? { correlationMeta: input.correlationMeta }
              : {}),
            ...(input.turnPolicy !== undefined ? { turnPolicy: input.turnPolicy } : {}),
            ...(input.deliveryMode !== undefined ? { deliveryMode: input.deliveryMode } : {}),
            channel: pluginChannel,
          },
          { skipInlineExpand: false, allowPluginChannel: true },
        );
      },
      runCommand: (
        rawName: string,
        rawArgs = "",
        options?: PluginRunCommandOptions,
      ) => {
        try {
          assertRuntimeActionAllowed("runCommand");
        } catch (error) {
          return Promise.reject(error);
        }
        return this.runCommandInternal(
          rawName,
          rawArgs,
          {
            channel: pluginChannel,
            ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
          },
          true,
          pluginName,
        );
      },
      abort: () => {
        if (
          writeRevoked ||
          this.stopRequested ||
          !committed ||
          !isStarted() ||
          !entry.active ||
          entry.activationSeq !== activationSeq
        ) {
          return;
        }
        this.abort();
      },
      registerApprover: (): PluginApproverHandle => {
        assertRuntimeActionAllowed("registerApprover");
        if (entry.approverRegistrationClosed) {
          throw new Error(
            `Plugin "${pluginName}" cannot register an approver while deactivation or unloading is pending.`,
          );
        }
        if (
          this.status === "created" ||
          this.status === "starting" ||
          this.status === "stopping" ||
          this.status === "recovery_required" ||
          this.status === "disposed"
        ) {
          throw new Error(
            `Cannot registerApprover while SessionHost is in status "${this.status}".`,
          );
        }
        const approverKey = crypto.randomUUID();
        const approverEntry: PluginApproverEntry = {
          id: approverKey,
          pluginName,
          activationSeq,
          approverId: pluginChannel,
          active: true,
        };
        this.pluginApprovers.set(approverKey, approverEntry);
        return Object.freeze({
          approverId: pluginChannel,
          resolveApproval: (approvalId: string, response: ApprovalResponse): boolean => {
            if (
              !approverEntry.active ||
              writeRevoked ||
              entry.activationSeq !== activationSeq
            ) {
              return false;
            }
            return this.settleApproval(approvalId, response, approverEntry.approverId);
          },
          listPendingApprovals: (): readonly PendingApprovalView[] => {
            if (!approverEntry.active || !isReadAllowed()) {
              return EMPTY_PENDING_APPROVAL_LIST;
            }
            return Object.freeze([...this.pendingApprovals.values()].map((item) => item.view));
          },
          dispose: (): void => {
            if (!approverEntry.active) return;
            approverEntry.active = false;
            this.pluginApprovers.delete(approverKey);
            if (!this.hasActiveApprover()) {
              this.rejectAllPendingApprovals("All interactive approval subscribers disconnected.");
            }
          },
        });
      },
      enqueueTrigger: (input: EnqueueTriggerInput) => {
        try {
          assertRuntimeActionAllowed("enqueueTrigger");
        } catch (error) {
          return Promise.reject(error);
        }
        return this.enqueueTriggerInternal(input, triggerOwner);
      },
      cancelPendingTriggers: (predicate?: TriggerCancelPredicate, reason?: string) => {
        if (
          writeRevoked ||
          !committed ||
          !isStarted() ||
          !entry.active ||
          entry.activationSeq !== activationSeq
        ) {
          return 0;
        }
        return this.cancelPendingTriggersInternal(
          predicate,
          reason ?? `Pending trigger cancelled by plugin "${pluginName}".`,
          triggerOwner,
        );
      },
    };

    const revokeWrites = (): void => {
      writeRevoked = true;
      registrationOpen = false;
    };
    const closeDispose = (): void => {
      disposeClosed = true;
    };

    entry.revokeWrites = revokeWrites;
    entry.closeDispose = closeDispose;
    this.activePluginActivationRevoker = revokeWrites;

    try {
      const setupResult = entry.plugin.setup(api);
      if (
        setupResult instanceof Promise ||
        (typeof setupResult === "object" &&
          setupResult !== null &&
          typeof Reflect.get(setupResult, "then") === "function")
      ) {
        await setupResult;
      }
      registrationOpen = false;

      if (this.stopRequested || signal.aborted || writeRevoked) {
        throw new DOMException("Aborted", "AbortError");
      }

      for (const staged of stagedTools) {
        if (this.tools.has(staged.name)) {
          throw new Error(`Tool "${staged.name}" is already registered.`);
        }
      }
      for (const staged of stagedCommands) {
        if (this.commands.has(staged.name)) {
          throw new Error(`Slash command "/${staged.name}" is already registered.`);
        }
      }
      for (const staged of stagedEventSchemas) {
        const key = pluginEventSchemaKey(pluginName, staged.topic);
        if (this.pluginEventSchemas.has(key)) {
          throw new Error(
            `Plugin "${pluginName}" event schema "${staged.topic}" is already registered.`,
          );
        }
      }

      for (const staged of stagedTools) {
        this.tools.register(staged.tool);
        const fixedToolName = staged.name;
        entry.toolNames.push(fixedToolName);
        entry.slotDisposers.push(() => {
          this.tools.unregister(fixedToolName);
        });
      }
      for (const hook of stagedHooks) {
        const remove = this.hooks.add(hook.name, hook.handler);
        entry.slotDisposers.push(remove);
      }
      for (const staged of stagedCommands) {
        const remove = this.commands.register(staged.command, pluginName);
        entry.commandNames.push(staged.name);
        entry.slotDisposers.push(remove);
      }
      let nextPrefixRegIndex = 0;
      for (const provider of stagedPrefixProviders) {
        const providerEntry: PrefixProviderEntry = {
          source: pluginName,
          pluginOrder: entry.order,
          regIndex: nextPrefixRegIndex++,
          provider,
          active: true,
        };
        this.prefixProviders.add(providerEntry);
        entry.prefixProviderCount++;
        entry.slotDisposers.push(() => {
          providerEntry.active = false;
          this.prefixProviders.delete(providerEntry);
        });
      }
      let nextTurnMetaRegIndex = 0;
      for (const provider of stagedTurnMetaProviders) {
        const providerEntry: TurnMetaProviderEntry = {
          source: pluginName,
          pluginOrder: entry.order,
          regIndex: nextTurnMetaRegIndex++,
          provider,
          active: true,
        };
        this.turnMetaProviders.add(providerEntry);
        entry.turnMetaProviderCount++;
        entry.slotDisposers.push(() => {
          providerEntry.active = false;
          this.turnMetaProviders.delete(providerEntry);
        });
      }
      for (const listener of stagedListeners) {
        const listenerEntry: PluginListenerEntry = { listener, active: true };
        this.pluginListeners.add(listenerEntry);
        entry.slotDisposers.push(() => {
          listenerEntry.active = false;
          this.pluginListeners.delete(listenerEntry);
        });
      }
      for (const schema of stagedEventSchemas) {
        const key = pluginEventSchemaKey(pluginName, schema.topic);
        this.pluginEventSchemas.set(key, schema);
        entry.slotDisposers.push(() => {
          if (this.pluginEventSchemas.get(key) === schema) {
            this.pluginEventSchemas.delete(key);
          }
        });
      }

      if (stagedTools.length > 0) {
        this.toolRegistryVersion++;
      }

      committed = true;
      entry.active = true;
      entry.enabled = true;

      for (const urgency of stagedInvalidations) {
        this.markPrefixDirty(urgency);
      }

      if (!isStarted()) {
        const guard: PluginEventGuard = { source: pluginName, activationSeq };
        for (const event of stagedEvents) {
          bufferedEvents.push({ event, pluginGuard: guard });
        }
        stagedEvents.length = 0;
      }

      return {
        touchedTools: stagedTools.length > 0,
        touchedPrefixProviders: stagedPrefixProviders.length > 0,
        touchedTurnMeta: stagedTurnMetaProviders.length > 0,
        activationSeq,
        stagedEvents: isStarted() ? stagedEvents : [],
        markPublished: () => {
          published = true;
        },
      };
    } catch (error) {
      registrationOpen = false;
      await this.deactivatePluginEntry(entry);
      entry.enabled = false;
      throw error;
    } finally {
      if (this.activePluginActivationRevoker === revokeWrites) {
        this.activePluginActivationRevoker = null;
      }
    }
  }

  start(): Promise<void> {
    if (this.status !== "created" || this.stopRequested || this.stopPromise !== null) {
      return Promise.reject(
        new Error(
          this.stopRequested || this.stopPromise !== null
            ? "Cannot start SessionHost because stop() has already been requested."
            : `Cannot start SessionHost from status "${this.status}".`,
        ),
      );
    }

    const startController = new AbortController();
    this.startController = startController;
    this.stopRequested = false;

    const bufferedEvents: PendingEventItem[] = [];
    const startupPublishMarkers: Array<() => void> = [];
    const loadedNames = new Set<string>();
    let started = false;

    const runStart = async (): Promise<void> => {
      try {
        if (this.stopRequested || startController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        const recovery = await this.store.openAndRecover();
        for (const warning of recovery.warnings) {
          this.reportError("session:recovery", new Error(warning));
        }

        if (this.stopRequested || startController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        for (const builtin of createBuiltinHostCommands()) {
          this.hostDisposers.push(this.commands.register(builtin, "host", true));
        }

        const disabledSet = new Set<string>();
        for (const rawName of this.config.disabledPlugins ?? []) {
          assertValidPluginName(rawName, "disabledPlugins entry");
          disabledSet.add(rawName);
        }

        const pendingEntries: ManagedPluginEntry[] = [];
        for (const plugin of this.config.plugins ?? []) {
          if (this.stopRequested || startController.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          const pluginName = plugin.name;
          assertValidPluginName(pluginName);
          if (loadedNames.has(pluginName)) {
            throw new Error(`Plugin "${pluginName}" is already loaded.`);
          }
          loadedNames.add(pluginName);

          const initiallyDisabled = disabledSet.has(pluginName);
          const entry: ManagedPluginEntry = {
            name: pluginName,
            plugin,
            order: ++this.nextPluginOrder,
            enabled: !initiallyDisabled,
            active: false,
            activationSeq: 0,
            approverRegistrationClosed: false,
            slotDisposers: [],
            userDisposers: [],
            revokeWrites: null,
            closeDispose: null,
            toolNames: [],
            commandNames: [],
            prefixProviderCount: 0,
            turnMetaProviderCount: 0,
          };
          this.managedPlugins.set(entry.name, entry);
          pendingEntries.push(entry);
        }

        for (const disabledName of disabledSet) {
          if (!loadedNames.has(disabledName)) {
            this.reportError(
              "plugins:config",
              new Error(`Unknown plugin "${disabledName}" listed in disabledPlugins.`),
            );
          }
        }

        for (const entry of pendingEntries) {
          if (this.stopRequested || startController.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          if (!entry.enabled) continue;
          const impact = await this.activatePluginEntry(
            entry,
            startController.signal,
            bufferedEvents,
            () => started,
          );
          startupPublishMarkers.push(impact.markPublished);
        }

        if (this.stopRequested || startController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        const loaded = await this.store.loadActive();
        this.requestHeaderLogged = false;
        if (loaded.events.length === 0 && this.store.getActiveSegment().segment === 1) {
          await this.store.append({
            type: "session_created",
            model: this.activeProvider.modelId,
            workspace: path.resolve(this.config.workspaceDir),
          });
          this.lastActualInputTokens = 0;
          this.needsContextBudgetRecheck = false;
          this.lastDeliveredDate = formatIsoDate(this.now());
          this.lastEmittedPluginTurnMeta = null;
        } else {
          const cold = recoverColdContextState(loaded.events, this.activeModel);
          this.lastActualInputTokens = cold.lastActualInputTokens;
          this.needsContextBudgetRecheck = cold.needsRecheck;
          this.lastDeliveredDate = recoverLastDeliveredDate(
            loaded.events,
            formatIsoDate(this.now()),
          );
          this.lastEmittedPluginTurnMeta = recoverLastPluginTurnMeta(loaded.events);
        }

        if (this.stopRequested || startController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        await this.refreshPrefix(startController.signal);

        if (this.stopRequested || startController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        started = true;
        for (const markPublished of startupPublishMarkers) {
          markPublished();
        }
        if (this.startController === startController) {
          this.startController = null;
        }
        if (this.startPromise === promise) {
          this.startPromise = null;
        }
        const prevStatus = this.status;
        this.status = "ready";
        this.emitEventsBatch([
          ...(prevStatus !== "ready"
            ? [{ event: { type: "state_changed" as const, prev: prevStatus, next: "ready" as const } }]
            : []),
          ...bufferedEvents,
        ]);
      } catch (error) {
        this.revokeAllPluginWriteApis();
        if (!startController.signal.aborted) {
          startController.abort();
        }
        await this.deactivateAllActivePluginsLifo();
        this.managedPlugins.clear();
        await this.runDisposersLifo(this.hostDisposers);
        this.frozenPrefix = null;
        this.frozenToolRegistryVersion = -1;
        this.pendingPrefixRefresh = null;
        this.boundaryPrefixRefreshPending = false;
        this.lastEmittedPluginTurnMeta = null;
        try {
          await this.store.releaseLock();
        } catch (lockError) {
          this.reportError("session:lock_release", lockError);
        }
        if (this.startController === startController) {
          this.startController = null;
        }
        if (this.startPromise === promise) {
          this.startPromise = null;
        }
        if (!this.stopRequested) {
          this.setStatus("created");
        }
        throw error;
      } finally {
        if (this.startController === startController) {
          this.startController = null;
        }
        if (this.startPromise === promise) {
          this.startPromise = null;
        }
      }
    };

    const promise = Promise.resolve().then(runStart);
    this.startPromise = promise;
    this.setStatus("starting");
    return promise;
  }

  stop(): Promise<void> {
    if (this.status === "disposed") {
      return Promise.resolve();
    }
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (this.status === "created") {
      this.stopRequested = true;
      const disposeCreated = Promise.resolve().then(async () => {
        try {
          await this.fileOpener.close?.();
        } catch (closeError) {
          this.reportError("attachments:close", closeError);
        }
        try {
          await this.store.releaseLock();
        } catch (lockError) {
          this.reportError("session:lock_release", lockError);
        }
        this.setStatus("disposed");
        this.eventsClosed = true;
        for (const sub of this.subscribers.values()) {
          sub.active = false;
        }
        this.subscribers.clear();
      });
      this.stopPromise = disposeCreated;
      return disposeCreated;
    }

    this.stopRequested = true;

    const runStop = async (): Promise<void> => {
      if (this.startPromise) {
        await this.startPromise.catch(() => {});
      }

      this.cancelAllQueuedTasks("cancelled", "SessionHost is stopping.");
      this.rejectAllPendingApprovals("SessionHost is stopping.");
      this.activeWorkController?.abort();
      this.activePluginController?.abort();
      for (const cmd of this.activeCommands.values()) {
        cmd.controller.abort();
      }

      if (this.drainPromise) {
        await this.drainPromise.catch(() => {});
      }

      if (this.activeCommands.size > 0) {
        const pendingCmds = [...this.activeCommands.values()]
          .map((c) => c.promise)
          .filter((p): p is Promise<CommandResult> => p !== null);
        if (pendingCmds.length > 0) {
          await Promise.allSettled(pendingCmds);
        }
      }

      await this.auditWriteQueue;

      this.revokeAllPluginWriteApis();

      for (const entry of this.pluginListeners) {
        entry.active = false;
      }
      this.pluginListeners.clear();
      for (const entry of this.prefixProviders) {
        entry.active = false;
      }
      this.prefixProviders.clear();
      for (const entry of this.turnMetaProviders) {
        entry.active = false;
      }
      this.turnMetaProviders.clear();
      this.lastEmittedPluginTurnMeta = null;

      await this.deactivateAllActivePluginsLifo();
      this.managedPlugins.clear();
      await this.runDisposersLifo(this.hostDisposers);
      try {
        await this.fileOpener.close?.();
      } catch (closeError) {
        this.reportError("attachments:close", closeError);
      }
      try {
        await this.store.releaseLock();
      } catch (lockError) {
        this.reportError("session:lock_release", lockError);
      }

      this.setStatus("disposed");
      this.eventsClosed = true;

      for (const sub of this.subscribers.values()) {
        sub.active = false;
      }
      this.subscribers.clear();
    };

    this.stopPromise = Promise.resolve().then(runStop);
    this.revokeAllPluginWriteApis();
    this.setStatus("stopping");
    if (this.startPromise) {
      this.startController?.abort();
    }
    this.cancelAllQueuedTasks("cancelled", "SessionHost is stopping.");
    this.rejectAllPendingApprovals("SessionHost is stopping.");
    this.activeWorkController?.abort();
    this.activePluginController?.abort();
    for (const cmd of this.activeCommands.values()) {
      cmd.controller.abort();
    }
    return this.stopPromise;
  }

  private settlePendingTriggerBuffer(status: TriggerSettlementStatus, reason: string): void {
    while (this.pendingTriggerBuffer.length > 0) {
      const entry = this.pendingTriggerBuffer.shift();
      if (!entry) continue;
      settleTriggerEntryOnce(entry, status, undefined, reason);
    }
  }

  private pruneExpiredBufferedTriggers(nowMs: number): void {
    for (let i = this.pendingTriggerBuffer.length - 1; i >= 0; i--) {
      const entry = this.pendingTriggerBuffer[i];
      if (entry && entry.expiresAtMs <= nowMs) {
        this.pendingTriggerBuffer.splice(i, 1);
        settleTriggerEntryOnce(entry, "expired", undefined, "Trigger buffer entry expired before delivery.");
      }
    }
  }

  private evaluateTriggerValidity(entry: BufferedTriggerEntry): boolean {
    if (entry.ownerPlugin !== undefined) {
      const managed = this.managedPlugins.get(entry.ownerPlugin);
      if (!managed || !managed.active || managed.activationSeq !== entry.ownerActivationSeq) {
        return false;
      }
    }
    if (!entry.shouldCommit) return true;
    try {
      return entry.shouldCommit();
    } catch {
      return false;
    }
  }

  private hasWakeableBufferedTrigger(): boolean {
    return this.pendingTriggerBuffer.some((entry) => entry.deliveryMode !== "piggyback_only");
  }

  private takeBufferedTriggers(
    nowMs: number,
    mode: "all" | "wake_eligible" = "all",
  ): BufferedTriggerEntry[] {
    this.pruneExpiredBufferedTriggers(nowMs);
    if (this.pendingTriggerBuffer.length === 0) return [];
    const selected: BufferedTriggerEntry[] = [];
    const remaining: BufferedTriggerEntry[] = [];
    for (const entry of this.pendingTriggerBuffer) {
      if (!this.evaluateTriggerValidity(entry)) {
        settleTriggerEntryOnce(entry, "cancelled", undefined, "Trigger rule or plugin was revoked before delivery.");
        continue;
      }
      if (mode === "wake_eligible" && entry.deliveryMode === "piggyback_only") {
        remaining.push(entry);
        continue;
      }
      selected.push(entry);
    }
    this.pendingTriggerBuffer.length = 0;
    this.pendingTriggerBuffer.push(...remaining);
    return selected;
  }

  private restoreBufferedTriggers(entries: readonly BufferedTriggerEntry[], nowMs: number): void {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry || entry.settled) continue;
      if (entry.expiresAtMs <= nowMs) {
        settleTriggerEntryOnce(entry, "expired", undefined, "Trigger expired before turn persisted.");
        continue;
      }
      if (!this.evaluateTriggerValidity(entry)) {
        settleTriggerEntryOnce(
          entry,
          "cancelled",
          undefined,
          "Trigger rule or plugin was revoked before turn persisted.",
        );
        continue;
      }
      if (this.pendingTriggerBuffer.length >= MAX_PENDING_TRIGGER_BUFFER) {
        settleTriggerEntryOnce(entry, "dropped", undefined, "Trigger buffer full while restoring.");
        continue;
      }
      this.pendingTriggerBuffer.unshift(entry);
    }
  }

  private shiftNextScheduledTask(): ScheduledTask | undefined {
    const maintenanceIdx = this.taskQueue.findIndex((t) => t.kind !== "turn");
    if (maintenanceIdx !== -1) {
      return this.taskQueue.splice(maintenanceIdx, 1)[0];
    }
    const humanIdx = this.taskQueue.findIndex(
      (t) => t.kind === "turn" && t.origin !== "system_trigger",
    );
    if (humanIdx !== -1) {
      return this.taskQueue.splice(humanIdx, 1)[0];
    }
    return this.taskQueue.shift();
  }

  private createStandaloneTriggerTask(entries: readonly BufferedTriggerEntry[]): QueuedTurnTask {
    const firstCorrelation = entries.find((e) => e.correlationMeta !== undefined)?.correlationMeta;
    return {
      kind: "turn",
      turnId: crypto.randomUUID(),
      text: "",
      skipInlineExpand: true,
      attachments: [],
      correlationMeta: firstCorrelation,
      channel: "scheduler",
      origin: "system_trigger",
      standaloneTriggers: entries,
      turnPolicySnapshot: undefined,
      finished: false,
    };
  }

  private cancelAllQueuedTasks(turnOutcome: TurnOutcome, reason: string): void {
    const triggerStatus: TriggerSettlementStatus =
      turnOutcome === "failed" ? "failed" : "cancelled";
    this.settlePendingTriggerBuffer(triggerStatus, reason);
    while (this.taskQueue.length > 0) {
      const task = this.taskQueue.shift();
      if (!task) continue;
      if (task.kind === "turn") {
        if (task.standaloneTriggers) {
          for (const entry of task.standaloneTriggers) {
            settleTriggerEntryOnce(entry, triggerStatus, task.turnId, reason);
          }
        }
        this.finishTurnOnce(task, turnOutcome, turnOutcome === "failed" ? reason : undefined);
      } else if (!task.settled) {
        task.settled = true;
        task.reject(new Error(reason));
      }
    }
  }

  private finishTurnOnce(
    task: QueuedTurnTask,
    outcome: TurnOutcome,
    error?: string,
    deliveryIds?: readonly string[],
  ): void {
    if (task.finished) return;
    task.finished = true;
    const effectiveDeliveryIds =
      deliveryIds && deliveryIds.length > 0
        ? deliveryIds
        : task.standaloneTriggers && task.standaloneTriggers.length > 0
          ? task.standaloneTriggers.map((t) => t.deliveryId)
          : undefined;
    this.emitEvent({
      type: "turn_finished",
      turnId: task.turnId,
      channel: task.channel,
      ...(task.origin !== undefined ? { origin: task.origin } : {}),
      ...(effectiveDeliveryIds !== undefined ? { deliveryIds: effectiveDeliveryIds } : {}),
      outcome,
      ...(error !== undefined ? { error } : {}),
      ...(task.correlationMeta !== undefined ? { correlationMeta: task.correlationMeta } : {}),
    });
  }

  private enterRecoveryRequired(reason: string): void {
    if (this.status === "stopping" || this.status === "disposed") return;
    this.setStatus("recovery_required");
    this.rejectAllPendingApprovals(reason);
    this.cancelAllQueuedTasks("failed", reason);
  }

  private ensureDrainScheduled(): void {
    if (this.drainPromise) return;
    this.drainPromise = Promise.resolve()
      .then(() => this.drainQueue())
      .finally(() => {
        this.drainPromise = null;
        if (
          this.status === "ready" &&
          !this.stopRequested &&
          (this.taskQueue.length > 0 ||
            (!this.suppressTriggerFlushAfterAbort && this.hasWakeableBufferedTrigger()))
        ) {
          this.ensureDrainScheduled();
        }
      });
  }

  private async drainQueue(): Promise<void> {
    while (true) {
      if (this.stopRequested || this.status === "recovery_required" || this.status === "disposed") {
        break;
      }
      let next = this.shiftNextScheduledTask();
      if (!next) {
        this.pruneExpiredBufferedTriggers(this.now().getTime());
        if (!this.suppressTriggerFlushAfterAbort && this.hasWakeableBufferedTrigger()) {
          const batch = this.takeBufferedTriggers(this.now().getTime(), "wake_eligible");
          if (batch.length > 0) {
            next = this.createStandaloneTriggerTask(batch);
          }
        }
      }
      if (!next) break;
      if (next.kind === "turn") {
        await this.executeTurnTask(next);
      } else {
        if (next.origin && !this.isCommandOriginStillValid(next.origin)) {
          if (next.kind === "plugin_set_enabled" && !next.enabled) {
            this.maybeReopenApproverRegistration(next.pluginName);
          }
          if (!next.settled) {
            next.settled = true;
            next.reject(
              new Error(`Command task from "${next.origin.source}" was cancelled before execution.`),
            );
          }
          continue;
        }
        if (next.kind === "compact") {
          await this.executeCompactTask(next);
        } else if (next.kind === "model_switch" || next.kind === "model_reload") {
          await this.executeModelTask(next);
        } else {
          await this.executePluginTask(next);
        }
      }
    }
  }

  private isHostStopping(): boolean {
    return this.stopRequested || this.status === "stopping" || this.status === "disposed";
  }

  private async executeModelTask(task: QueuedModelTask): Promise<void> {
    if (task.settled) return;
    const controller = new AbortController();
    this.activePluginController = controller;

    try {
      if (this.isHostStopping()) {
        throw new Error("Model task cancelled because SessionHost is stopping.");
      }
      if (this.status === "recovery_required") {
        throw new Error("Model task rejected because SessionHost is in recovery_required state.");
      }
      const resolver = this.config.modelResolver;
      if (!resolver) {
        throw new Error("Model hot-switching is unavailable because no modelResolver is configured.");
      }

      if (task.kind === "model_reload") {
        const profiles = resolver.reload ? await resolver.reload() : resolver.listProfiles();
        if (this.isHostStopping()) {
          throw new Error("Model reload cancelled because SessionHost is stopping.");
        }
        const frozenProfiles = deepFreeze([...profiles]);
        this.emitEvent({
          type: "models_reloaded",
          profiles: frozenProfiles,
        });
        if (!task.settled) {
          task.settled = true;
          task.resolve(frozenProfiles);
        }
        return;
      }

      const prevModel = this.activeModel;
      const targetProfileId = task.mode === "effort" ? prevModel.profileId : task.profileId;
      const requestedEffort = task.effort;
      const target: ResolvedModelTarget = await resolver.resolve(targetProfileId, requestedEffort);
      if (this.isHostStopping()) {
        throw new Error("Model switch cancelled because SessionHost is stopping.");
      }

      computePressureBudgets(target.contextPressure);
      const nextModel = deepFreeze({
        ...target.activeModel,
        supportedEfforts: [...target.activeModel.supportedEfforts],
      });

      const stagedReplacements: Array<{ readonly pluginName: string; readonly plugin: HostPlugin }> = [];
      const commitHooks: Array<() => void> = [];
      if (this.config.onReconcileModelSwitch) {
        const reconcileApi: ModelSwitchReconcileApi = {
          listPlugins: () => this.listPlugins(),
          replacePlugin: (pluginName, plugin) => {
            assertValidPluginName(pluginName);
            if (!this.managedPlugins.has(pluginName)) {
              throw new Error(`Cannot replace unregistered plugin "${pluginName}".`);
            }
            stagedReplacements.push({ pluginName, plugin });
          },
          onCommit: (fn) => {
            commitHooks.push(fn);
          },
        };
        await this.config.onReconcileModelSwitch(
          { prev: prevModel, next: nextModel, target },
          reconcileApi,
        );
      }

      if (this.isHostStopping()) {
        throw new Error("Model switch cancelled because SessionHost is stopping.");
      }

      const appliedReplacements: Array<{
        readonly oldEntry: ManagedPluginEntry;
        readonly wasActive: boolean;
        readonly newEntry: ManagedPluginEntry;
        impact: ActivationImpact | null;
      }> = [];

      const rollbackReplacements = async (): Promise<void> => {
        for (let i = appliedReplacements.length - 1; i >= 0; i--) {
          const rec = appliedReplacements[i];
          if (!rec) continue;
          if (rec.newEntry.active) {
            try {
              await this.deactivatePluginEntry(rec.newEntry);
            } catch (err) {
              this.reportError(`model_switch:rollback_deactivate:${rec.newEntry.name}`, err);
            }
          }
          this.managedPlugins.set(rec.oldEntry.name, rec.oldEntry);
          if (rec.wasActive && !this.stopRequested) {
            try {
              const restored = await this.activatePluginEntry(
                rec.oldEntry,
                new AbortController().signal,
                [],
                () => true,
              );
              restored.markPublished();
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              this.reportError(`model_switch:rollback_restore:${rec.oldEntry.name}`, err);
              this.enterRecoveryRequired(
                `Failed to restore plugin "${rec.oldEntry.name}" during model switch rollback: ${detail}`,
              );
            }
          }
        }
      };

      for (const req of stagedReplacements) {
        for (const cmd of this.activeCommands.values()) {
          if ((!cmd.isHost && cmd.source === req.pluginName) || cmd.invokerPlugin === req.pluginName) {
            throw new Error(
              `Cannot switch model while plugin "${req.pluginName}" is executing an in-flight command that requires replacing it.`,
            );
          }
        }
      }

      try {
        for (const req of stagedReplacements) {
          const oldEntry = this.managedPlugins.get(req.pluginName);
          if (!oldEntry) {
            throw new Error(`Plugin "${req.pluginName}" is no longer registered.`);
          }
          const wasActive = oldEntry.active;
          if (wasActive) {
            await this.deactivatePluginEntry(oldEntry);
          }
          const newEntry: ManagedPluginEntry = {
            name: oldEntry.name,
            plugin: req.plugin,
            order: oldEntry.order,
            enabled: oldEntry.enabled,
            active: false,
            activationSeq: oldEntry.activationSeq,
            approverRegistrationClosed: false,
            slotDisposers: [],
            userDisposers: [],
            revokeWrites: null,
            closeDispose: null,
            toolNames: [],
            commandNames: [],
            prefixProviderCount: 0,
            turnMetaProviderCount: 0,
          };
          this.managedPlugins.set(newEntry.name, newEntry);
          const appliedRecord: {
            readonly oldEntry: ManagedPluginEntry;
            readonly wasActive: boolean;
            readonly newEntry: ManagedPluginEntry;
            impact: ActivationImpact | null;
          } = { oldEntry, wasActive, newEntry, impact: null };
          appliedReplacements.push(appliedRecord);
          if (wasActive) {
            appliedRecord.impact = await this.activatePluginEntry(
              newEntry,
              controller.signal,
              [],
              () => true,
            );
          }
        }

        if (this.isHostStopping()) {
          throw new Error("Model switch cancelled because SessionHost is stopping.");
        }
      } catch (reconcileError) {
        await rollbackReplacements();
        throw reconcileError;
      }

      const changed = !activeModelEquals(prevModel, nextModel);
      const originChanged =
        prevModel.modelId !== nextModel.modelId ||
        prevModel.protocol !== nextModel.protocol ||
        prevModel.endpointDigest !== nextModel.endpointDigest ||
        prevModel.profileId !== nextModel.profileId;
      const windowShrank =
        nextModel.contextWindow - nextModel.maxOutputTokens <
        prevModel.contextWindow - prevModel.maxOutputTokens;

      this.activeProvider = target.provider;
      this.activeModel = nextModel;
      this.activeContextPressure = target.contextPressure;
      if (target.loopGuard) {
        this.activeLoopGuard = target.loopGuard;
      }
      if (originChanged || windowShrank) {
        this.needsContextBudgetRecheck = true;
      }

      for (const hook of commitHooks) {
        try {
          hook();
        } catch (err) {
          this.reportError("model_switch:commit_hook", err);
        }
      }

      const eventsToEmit: PendingEventItem[] = [];
      for (const rec of appliedReplacements) {
        if (rec.impact) {
          rec.impact.markPublished();
          if (rec.impact.touchedTools || rec.impact.touchedPrefixProviders) {
            this.markPrefixDirty("next_turn");
          }
          const guard: PluginEventGuard = {
            source: rec.newEntry.name,
            activationSeq: rec.impact.activationSeq,
          };
          eventsToEmit.push({
            event: {
              type: "plugin_changed",
              pluginName: rec.newEntry.name,
              action: "loaded",
            },
          });
          for (const stagedEv of rec.impact.stagedEvents) {
            eventsToEmit.push({ event: stagedEv, pluginGuard: guard });
          }
        }
      }
      if (appliedReplacements.length > 0) {
        this.markPrefixDirty("next_turn");
      }
      eventsToEmit.push({
        event: {
          type: "model_changed",
          prev: prevModel,
          next: nextModel,
        },
      });
      this.emitEventsBatch(eventsToEmit);

      if (!task.settled) {
        task.settled = true;
        task.resolve({
          prev: prevModel,
          next: nextModel,
          changed,
        });
      }
    } catch (error) {
      if (!task.settled) {
        task.settled = true;
        task.reject(error);
      }
    } finally {
      if (this.activePluginController === controller) {
        this.activePluginController = null;
      }
    }
  }

  private async executePluginTask(task: QueuedPluginTask): Promise<void> {
    if (task.settled) return;
    const controller = new AbortController();
    this.activePluginController = controller;

    try {
      if (task.kind === "plugin_load") {
        assertValidPluginName(task.pluginName);
        if (this.managedPlugins.has(task.pluginName)) {
          throw new Error(`Plugin "${task.pluginName}" is already registered.`);
        }
        const entry: ManagedPluginEntry = {
          name: task.pluginName,
          plugin: task.plugin,
          order: ++this.nextPluginOrder,
          enabled: true,
          active: false,
          activationSeq: 0,
          approverRegistrationClosed: false,
          slotDisposers: [],
          userDisposers: [],
          revokeWrites: null,
          closeDispose: null,
          toolNames: [],
          commandNames: [],
          prefixProviderCount: 0,
          turnMetaProviderCount: 0,
        };
        this.managedPlugins.set(entry.name, entry);
        let impact: ActivationImpact;
        try {
          impact = await this.activatePluginEntry(entry, controller.signal, [], () => true);
        } catch (error) {
          this.managedPlugins.delete(entry.name);
          throw error;
        }
        if (impact.touchedTools) {
          this.markPrefixDirty("next_turn");
        } else if (impact.touchedPrefixProviders) {
          this.markPrefixDirty(task.prefixRefresh);
        }
        impact.markPublished();
        const guard: PluginEventGuard = { source: entry.name, activationSeq: impact.activationSeq };
        this.emitEventsBatch([
          {
            event: {
              type: "plugin_changed",
              pluginName: entry.name,
              action: "loaded",
            },
          },
          ...impact.stagedEvents.map((event) => ({ event, pluginGuard: guard })),
        ]);
        if (!task.settled) {
          task.settled = true;
          task.resolve();
        }
        return;
      }

      if (task.kind === "plugin_unload") {
        assertValidPluginName(task.pluginName);
        const entry = this.managedPlugins.get(task.pluginName);
        if (!entry) {
          if (!task.settled) {
            task.settled = true;
            task.resolve(false);
          }
          return;
        }
        const wasActive = entry.active;
        const impact: DeactivationImpact = wasActive
          ? await this.deactivatePluginEntry(entry)
          : { touchedTools: false, touchedPrefixProviders: false, touchedTurnMeta: false };
        this.managedPlugins.delete(entry.name);
        if (impact.touchedTools) {
          this.markPrefixDirty("next_turn");
        } else if (impact.touchedPrefixProviders) {
          this.markPrefixDirty(task.prefixRefresh);
        }
        this.emitEvent({
          type: "plugin_changed",
          pluginName: entry.name,
          action: "unloaded",
        });
        if (!task.settled) {
          task.settled = true;
          task.resolve(true);
        }
        return;
      }

      assertValidPluginName(task.pluginName);
      const entry = this.managedPlugins.get(task.pluginName);
      if (!entry) {
        throw new Error(`Plugin "${task.pluginName}" is not registered.`);
      }
      if (task.enabled) {
        if (entry.active) {
          entry.enabled = true;
          if (!task.settled) {
            task.settled = true;
            task.resolve(false);
          }
          return;
        }
        const impact = await this.activatePluginEntry(entry, controller.signal, [], () => true);
        if (impact.touchedTools) {
          this.markPrefixDirty("next_turn");
        } else if (impact.touchedPrefixProviders) {
          this.markPrefixDirty(task.prefixRefresh);
        }
        impact.markPublished();
        const guard: PluginEventGuard = { source: entry.name, activationSeq: impact.activationSeq };
        this.emitEventsBatch([
          {
            event: {
              type: "plugin_changed",
              pluginName: entry.name,
              action: "enabled",
            },
          },
          ...impact.stagedEvents.map((event) => ({ event, pluginGuard: guard })),
        ]);
        if (!task.settled) {
          task.settled = true;
          task.resolve(true);
        }
        return;
      }

      if (!entry.active && !entry.enabled) {
        if (!task.settled) {
          task.settled = true;
          task.resolve(false);
        }
        return;
      }
      const impact: DeactivationImpact = entry.active
        ? await this.deactivatePluginEntry(entry)
        : { touchedTools: false, touchedPrefixProviders: false, touchedTurnMeta: false };
      entry.enabled = false;
      if (impact.touchedTools) {
        this.markPrefixDirty("next_turn");
      } else if (impact.touchedPrefixProviders) {
        this.markPrefixDirty(task.prefixRefresh);
      }
      this.emitEvent({
        type: "plugin_changed",
        pluginName: entry.name,
        action: "disabled",
      });
      if (!task.settled) {
        task.settled = true;
        task.resolve(true);
      }
    } catch (error) {
      if (!task.settled) {
        task.settled = true;
        task.reject(error);
      }
    } finally {
      if (this.activePluginController === controller) {
        this.activePluginController = null;
      }
    }
  }

  private createTurnApprovalHandler(turnId: string, channel: string) {
    return (request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalResponse> => {
      if (signal.aborted || this.stopRequested) {
        return Promise.resolve({ decision: "deny", reason: "Operation aborted before approval." });
      }
      if (!this.hasActiveApprover()) {
        return Promise.resolve({
          decision: "deny",
          reason: "No interactive approval subscriber is connected.",
        });
      }

      const approvalId = crypto.randomUUID();
      const view: PendingApprovalView = Object.freeze({
        approvalId,
        turnId,
        channel,
        request: toApprovalRequestView(request),
        createdAt: this.now().toISOString(),
      });

      return new Promise<ApprovalResponse>((resolve) => {
        const entry: PendingApprovalEntry = {
          view,
          settled: false,
          resolve,
        };
        this.pendingApprovals.set(approvalId, entry);
        if (this.status === "running") {
          this.setStatus("awaiting_approval");
        }

        const onAbort = (): void => {
          this.settleApproval(approvalId, {
            decision: "deny",
            reason: "Approval aborted.",
          });
        };

        signal.addEventListener("abort", onAbort, { once: true });

        if (entry.settled) {
          return;
        }
        if (signal.aborted) {
          onAbort();
          return;
        }

        this.emitEvent({
          type: "approval_requested",
          approvalId,
          turnId,
          channel,
          request: view.request,
        });

        if (signal.aborted && !entry.settled) {
          onAbort();
        }
      });
    };
  }

  private async executeCompactTask(task: QueuedCompactTask): Promise<void> {
    if (task.settled) return;
    const controller = new AbortController();
    this.activeWorkController = controller;
    this.setStatus("compacting");

    try {
      await this.ensurePrefixFreshForModelCall(controller.signal);
      if (!this.frozenPrefix) {
        throw new Error("SessionHost prefix is not initialized.");
      }
      const probe = assemblePrompt(this.frozenPrefix, []);
      const result = await relieveContextPressure({
        store: this.store,
        provider: this.activeProvider,
        system: probe.system,
        tools: probe.tools,
        lastActualInputTokens: this.lastActualInputTokens,
        config: this.activeContextPressure,
        signal: controller.signal,
        mode: "manual",
      });

      if (isEffectiveRelief(result)) {
        this.lastActualInputTokens = 0;
        if (result.action === "compacted") {
          this.lastEmittedPluginTurnMeta = null;
        }
        this.emitEvent({ type: "context_relieved", result });
        if (result.action === "compacted" && this.pendingPrefixRefresh !== null) {
          if (controller.signal.aborted) {
            this.boundaryPrefixRefreshPending = true;
          } else {
            try {
              await this.refreshPrefix(controller.signal);
            } catch (refreshError) {
              this.boundaryPrefixRefreshPending = true;
              if (!controller.signal.aborted) {
                this.reportError("prefix:refresh", refreshError);
              }
            }
          }
        }
      }

      if (!task.settled) {
        task.settled = true;
        task.resolve(result);
      }
    } catch (error) {
      if (!task.settled) {
        task.settled = true;
        task.reject(error);
      }
      if (error instanceof CompactionWriteError && !this.stopRequested) {
        this.enterRecoveryRequired(error.message);
      }
    } finally {
      if (this.activeWorkController === controller) {
        this.activeWorkController = null;
      }
      if (this.status === "compacting" && !this.stopRequested) {
        this.setStatus("ready");
      }
    }
  }

  private async collectPluginTurnMeta(turnSignal: AbortSignal): Promise<readonly string[]> {
    const orderedTurnMetaProviders = [...this.turnMetaProviders]
      .filter((entry) => entry.active)
      .sort((a, b) =>
        a.pluginOrder !== b.pluginOrder ? a.pluginOrder - b.pluginOrder : a.regIndex - b.regIndex,
      );
    if (orderedTurnMetaProviders.length === 0) {
      return [];
    }

    const lines: string[] = [];
    let totalChars = 0;
    const deadline = Date.now() + this.turnMetaTimeoutMs;
    const budgetController = new AbortController();
    const onTurnAbort = (): void => {
      budgetController.abort();
    };
    if (turnSignal.aborted) {
      budgetController.abort();
      throw new DOMException("Aborted", "AbortError");
    }
    turnSignal.addEventListener("abort", onTurnAbort, { once: true });

    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const budgetTimeoutPromise = new Promise<"timeout">((resolve) => {
        budgetTimer = setTimeout(() => {
          budgetController.abort();
          resolve("timeout");
        }, this.turnMetaTimeoutMs);
      });

      const turnAbortPromise = new Promise<"aborted">((resolve) => {
        turnSignal.addEventListener("abort", () => resolve("aborted"), { once: true });
      });

      for (const entry of orderedTurnMetaProviders) {
        if (!entry.active) continue;
        if (turnSignal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (Date.now() >= deadline) {
          if (!budgetController.signal.aborted) {
            budgetController.abort();
          }
          this.reportError(
            `turn_meta:${entry.source}`,
            new Error(
              `Turn meta collection exceeded total budget of ${this.turnMetaTimeoutMs}ms.`,
            ),
          );
          break;
        }

        const providerPromise = Promise.resolve().then(() =>
          entry.provider(budgetController.signal),
        );
        void providerPromise.catch(() => {});

        const raced = await Promise.race<
          | { readonly kind: "ok"; readonly value: readonly string[] }
          | { readonly kind: "error"; readonly error: unknown }
          | { readonly kind: "timeout" }
          | { readonly kind: "aborted" }
        >([
          providerPromise.then(
            (value) => ({ kind: "ok" as const, value }),
            (error) => ({ kind: "error" as const, error }),
          ),
          budgetTimeoutPromise.then(() => ({ kind: "timeout" as const })),
          turnAbortPromise.then(() => ({ kind: "aborted" as const })),
        ]);

        if (raced.kind === "aborted" || turnSignal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (raced.kind === "timeout" || Date.now() > deadline || budgetController.signal.aborted) {
          if (!budgetController.signal.aborted) {
            budgetController.abort();
          }
          this.reportError(
            `turn_meta:${entry.source}`,
            new Error(
              `Plugin "${entry.source}" turnMetaProvider timed out after ${this.turnMetaTimeoutMs}ms budget.`,
            ),
          );
          break;
        }
        if (raced.kind === "error") {
          this.reportError(`turn_meta:${entry.source}`, raced.error);
          continue;
        }

        try {
          const batch = validateTurnMetaBatch(
            raced.value,
            entry.source,
            MAX_TURN_META_TOTAL_CHARS - totalChars,
          );
          for (const line of batch) {
            totalChars += line.length;
            lines.push(line);
          }
        } catch (validationError) {
          this.reportError(`turn_meta:${entry.source}`, validationError);
        }
      }
    } finally {
      if (budgetTimer !== undefined) {
        clearTimeout(budgetTimer);
      }
      turnSignal.removeEventListener("abort", onTurnAbort);
    }

    return lines;
  }

  private async executeTurnTask(task: QueuedTurnTask): Promise<void> {
    if (task.finished) return;
    const controller = new AbortController();
    this.activeWorkController = controller;
    this.activeTurnId = task.turnId;
    this.activeTurnWriteFailed = false;
    this.activeTurnWriteFailureMessage = null;

    const isStandaloneTrigger = task.origin === "system_trigger";
    const trusted = isStandaloneTrigger ? false : this.isTrustedChannel(task.channel);
    let claimedTriggers: BufferedTriggerEntry[] = isStandaloneTrigger
      ? [...(task.standaloneTriggers ?? [])]
      : [];
    if (claimedTriggers.length > 0) {
      this.activePreAppendTriggers = claimedTriggers;
    }
    let triggersCommitted = false;
    const committedDeliveryIds: string[] = [];

    const initialDeliveryIds =
      claimedTriggers.length > 0 ? claimedTriggers.map((t) => t.deliveryId) : undefined;

    this.setStatus("running");
    this.emitEvent({
      type: "turn_started",
      turnId: task.turnId,
      channel: task.channel,
      ...(task.origin !== undefined ? { origin: task.origin } : {}),
      ...(initialDeliveryIds !== undefined ? { deliveryIds: initialDeliveryIds } : {}),
      ...(task.correlationMeta !== undefined ? { correlationMeta: task.correlationMeta } : {}),
    });

    let outcome: TurnOutcome = "completed";
    let errorMessage: string | undefined;
    let userMessageDate = formatIsoDate(this.now());
    const loopState: { turnEndReached: boolean; abortedReason: string | null } = {
      turnEndReached: false,
      abortedReason: null,
    };
    let wroteCheckpointOnAbort = false;

    try {
      let combinedContent = "";
      let normalizedImages: readonly { readonly path: string; readonly mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif"; readonly sha256?: string }[] = [];
      let normalizedAttachedPaths: readonly string[] = [];

      if (!isStandaloneTrigger) {
        const expandCtx: ExpandCommandContext = {
          signal: controller.signal,
          channel: task.channel,
          trustedChannel: trusted,
          getState: () => this.getState(),
          getMetrics: () => this.getMetrics(),
          listCommands: () => this.listCommands(),
          listPlugins: () => this.listPlugins(),
          listModels: () => this.listModels(),
        };

        const expanded = task.skipInlineExpand
          ? { text: task.text, attachments: [] as readonly UserAttachment[] }
          : await expandInlineCommands(task.text, this.commands, expandCtx);
        if (controller.signal.aborted) {
          outcome = "aborted";
          return;
        }

        const mergedAttachments: UserAttachment[] = [...task.attachments, ...expanded.attachments];
        const normalizedAttachments = await normalizeAttachments(mergedAttachments, {
          workspaceDir: this.config.workspaceDir,
          sessionDir: this.sessionDir,
          blobDir: this.blobDir,
          pathPolicy: stripAllowedRootsPolicy(this.config.pathPolicy),
          trustedChannel: trusted,
          fileOpener: this.fileOpener,
          ...(this.config.maxInlineAttachmentBytes !== undefined
            ? { maxInlineAttachmentBytes: this.config.maxInlineAttachmentBytes }
            : {}),
          ...(this.config.maxInlineAttachmentTokens !== undefined
            ? { maxInlineAttachmentTokens: this.config.maxInlineAttachmentTokens }
            : {}),
          ...(this.config.maxImageBytes !== undefined
            ? { maxImageBytes: this.config.maxImageBytes }
            : {}),
          ...(this.config.maxAttachmentsPerTurn !== undefined
            ? { maxAttachmentsPerTurn: this.config.maxAttachmentsPerTurn }
            : {}),
          ...(this.config.maxTotalInlineAttachmentBytes !== undefined
            ? { maxTotalInlineAttachmentBytes: this.config.maxTotalInlineAttachmentBytes }
            : {}),
          ...(this.config.maxTotalInlineAttachmentTokens !== undefined
            ? { maxTotalInlineAttachmentTokens: this.config.maxTotalInlineAttachmentTokens }
            : {}),
          ...(this.config.maxTotalImageBytes !== undefined
            ? { maxTotalImageBytes: this.config.maxTotalImageBytes }
            : {}),
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          outcome = "aborted";
          return;
        }

        combinedContent =
          normalizedAttachments.textBlocks.length > 0
            ? `${normalizedAttachments.textBlocks.join("\n\n")}\n\n${expanded.text}`.trim()
            : expanded.text;
        normalizedImages = normalizedAttachments.images;
        normalizedAttachedPaths = normalizedAttachments.attachedPaths;
      }

      await this.ensurePrefixFreshForModelCall(controller.signal);

      if (controller.signal.aborted) {
        outcome = "aborted";
        return;
      }

      const pluginTurnMeta = await this.collectPluginTurnMeta(controller.signal);
      if (controller.signal.aborted) {
        outcome = "aborted";
        return;
      }

      const turnNow = this.now();
      const turnTs = turnNow.toISOString();
      userMessageDate = formatIsoDate(turnNow);
      const injectCrossDayMeta = userMessageDate !== this.lastDeliveredDate;

      const hadNonEmptyPluginMeta =
        this.lastEmittedPluginTurnMeta !== null && this.lastEmittedPluginTurnMeta.length > 0;
      const emitPluginMeta =
        pluginTurnMeta.length > 0 && !stringArraysEqual(pluginTurnMeta, this.lastEmittedPluginTurnMeta);
      const clearedPluginMeta = pluginTurnMeta.length === 0 && hadNonEmptyPluginMeta;

      const turnMetaLines: string[] = [
        `sent_at: ${formatLocalDateTime(turnNow)}`,
        ...(injectCrossDayMeta ? [`current_date: ${userMessageDate}`] : []),
        ...(emitPluginMeta ? pluginTurnMeta : []),
      ];

      if (!isStandaloneTrigger && trusted) {
        claimedTriggers = this.takeBufferedTriggers(turnNow.getTime(), "all");
        this.activePreAppendTriggers = claimedTriggers.length > 0 ? claimedTriggers : null;
      } else if (isStandaloneTrigger) {
        const validStandalone: BufferedTriggerEntry[] = [];
        for (const entry of claimedTriggers) {
          if (entry.settled) {
            continue;
          }
          if (entry.expiresAtMs <= turnNow.getTime()) {
            settleTriggerEntryOnce(entry, "expired", task.turnId, "Trigger expired before turn persisted.");
          } else if (!this.evaluateTriggerValidity(entry)) {
            settleTriggerEntryOnce(
              entry,
              "cancelled",
              task.turnId,
              "Trigger rule or plugin was revoked before turn persisted.",
            );
          } else {
            validStandalone.push(entry);
          }
        }
        claimedTriggers = validStandalone;
        this.activePreAppendTriggers = claimedTriggers.length > 0 ? claimedTriggers : null;
        if (claimedTriggers.length === 0) {
          outcome = "cancelled";
          return;
        }
      }
      const attachedTriggerSignals =
        claimedTriggers.length > 0 ? claimedTriggers.map(toSystemTriggerSignal) : undefined;

      const pendingUserPayload = {
        type: "user_message" as const,
        content: combinedContent,
        channel: task.channel,
        ...(isStandaloneTrigger ? { origin: "system_trigger" as const } : {}),
        ...(attachedTriggerSignals !== undefined
          ? { attachedTriggers: attachedTriggerSignals }
          : {}),
        ...(turnMetaLines.length > 0 ? { turnMetaLines } : {}),
        ...(clearedPluginMeta ? { pluginTurnMetaCleared: true } : {}),
        ...(normalizedImages.length > 0 ? { images: normalizedImages } : {}),
        ...(normalizedAttachedPaths.length > 0
          ? { attachedPaths: normalizedAttachedPaths }
          : {}),
      };

      if (this.needsContextBudgetRecheck && this.frozenPrefix) {
        const preEvents = await this.store.loadAll();
        const lastPreEvent = preEvents[preEvents.length - 1];
        const syntheticUserEvent: SessionEvent = {
          id: "precheck-user",
          seq: (lastPreEvent?.seq ?? 0) + 1,
          parentId: lastPreEvent?.id ?? null,
          ts: turnTs,
          ...pendingUserPayload,
        };
        const preProjected = await projectToLlmMessagesWithImages(
          [...preEvents, syntheticUserEvent],
          this.sessionDir,
          this.config.maxImageBytes,
        );
        const preAssembled = assemblePrompt(this.frozenPrefix, preProjected);
        const preEstimate = estimateOutboundContextTokens(preAssembled);
        const preBudget =
          this.activeContextPressure.contextWindow -
          (this.activeContextPressure.maxOutputTokens ?? 4_096);
        if (preEstimate > preBudget) {
          const clearPlan = planToolClearing(preEvents, preEstimate, this.activeContextPressure);
          const remainingAfterClear = Math.max(0, preEstimate - clearPlan.savedTokens);
          if (remainingAfterClear > preBudget) {
            const detail = `Context size (~${remainingAfterClear} tokens) exceeds active model "${this.activeModel.label}" input budget (${preBudget} tokens). Switch to a larger-window model and run /compact first.`;
            for (const entry of claimedTriggers) {
              settleTriggerEntryOnce(entry, "failed", task.turnId, detail);
            }
            outcome = "failed";
            errorMessage = detail;
            this.emitEvent({
              type: "error",
              turnId: task.turnId,
              channel: task.channel,
              message: detail,
            });
            return;
          }
        }
      }

      if (controller.signal.aborted || this.stopRequested) {
        outcome = "aborted";
        return;
      }

      let payloadToAppend = pendingUserPayload;
      if (claimedTriggers.length > 0) {
        const nowBeforeAppendMs = this.now().getTime();
        const validBeforeAppend: BufferedTriggerEntry[] = [];
        let changedBeforeAppend = false;
        for (const entry of claimedTriggers) {
          if (entry.settled) {
            changedBeforeAppend = true;
            continue;
          }
          if (entry.expiresAtMs <= nowBeforeAppendMs) {
            changedBeforeAppend = true;
            settleTriggerEntryOnce(
              entry,
              "expired",
              task.turnId,
              "Trigger expired before turn persisted.",
            );
          } else if (!this.evaluateTriggerValidity(entry)) {
            changedBeforeAppend = true;
            settleTriggerEntryOnce(
              entry,
              "cancelled",
              task.turnId,
              "Trigger rule or plugin was revoked before turn persisted.",
            );
          } else if (entry.settled) {
            changedBeforeAppend = true;
          } else {
            validBeforeAppend.push(entry);
          }
        }
        if (changedBeforeAppend) {
          claimedTriggers = validBeforeAppend;
          if (isStandaloneTrigger && claimedTriggers.length === 0) {
            outcome = "cancelled";
            return;
          }
          const refreshedSignals =
            claimedTriggers.length > 0 ? claimedTriggers.map(toSystemTriggerSignal) : undefined;
          const { attachedTriggers: _droppedTriggers, ...payloadRest } = pendingUserPayload;
          payloadToAppend = {
            ...payloadRest,
            ...(refreshedSignals !== undefined ? { attachedTriggers: refreshedSignals } : {}),
          };
        }
        if (controller.signal.aborted || this.stopRequested) {
          outcome = "aborted";
          return;
        }
      }

      this.activePreAppendTriggers = null;
      try {
        await this.store.append(payloadToAppend, { ts: turnTs });
        triggersCommitted = true;
        for (const entry of claimedTriggers) {
          committedDeliveryIds.push(entry.deliveryId);
          settleTriggerEntryOnce(entry, "committed", task.turnId);
        }
        if (emitPluginMeta) {
          this.lastEmittedPluginTurnMeta = pluginTurnMeta;
        } else if (
          clearedPluginMeta ||
          (this.lastEmittedPluginTurnMeta === null && pluginTurnMeta.length === 0)
        ) {
          this.lastEmittedPluginTurnMeta = [];
        }
      } catch (writeError) {
        this.activeTurnWriteFailed = true;
        const detail = writeError instanceof Error ? writeError.message : String(writeError);
        for (const entry of claimedTriggers) {
          settleTriggerEntryOnce(entry, "failed", task.turnId, detail, true);
        }
        this.enterRecoveryRequired(`Failed to append user_message: ${detail}`);
        outcome = "failed";
        errorMessage = detail;
        this.emitEvent({
          type: "error",
          turnId: task.turnId,
          channel: task.channel,
          message: detail,
        });
        return;
      }

      const effectiveTurnPolicy = buildEffectiveTurnPermissionOverride({
        isStandaloneTrigger,
        triggers: claimedTriggers,
        untrustedBase: this.untrustedChannelPolicy,
        turnSnapshot: task.turnPolicySnapshot,
        trusted,
      });

      const turnExecuteTool = this.bridge.createTurnExecuteTool(
        effectiveTurnPolicy,
        this.createTurnApprovalHandler(task.turnId, task.channel),
        {
          turnOrigin: isStandaloneTrigger ? "system_trigger" : "human",
          hasAttachedTriggers: claimedTriggers.length > 0,
          trustedChannel: isStandaloneTrigger ? false : trusted,
        },
      );

      const handleLoopEvent = this.bridge.wrapOnEvent((event: AgentLoopEvent) => {
        if (event.type === "turn_end") {
          loopState.turnEndReached = true;
        } else if (event.type === "loop_aborted") {
          loopState.abortedReason = event.reason;
        }
        this.emitEvent({
          type: "loop_event",
          turnId: task.turnId,
          channel: task.channel,
          event,
        });
      });

      const baseGetContext = this.bridge.wrapGetContext(async () => {
        if (this.activeTurnWriteFailed || this.status === "recovery_required") {
          throw new Error(
            this.activeTurnWriteFailureMessage ?? "SessionHost is in recovery_required state.",
          );
        }
        await this.ensurePrefixFreshForModelCall(controller.signal, { includeNextTurn: false });
        if (!this.frozenPrefix) {
          throw new Error("SessionHost prefix is not initialized.");
        }

        const currentPressure = this.activeContextPressure;
        const budgets = computePressureBudgets(currentPressure);
        const maxInputBudget = currentPressure.contextWindow - (currentPressure.maxOutputTokens ?? 4_096);

        let effectiveInputTokens = this.lastActualInputTokens;
        let preEvents: readonly SessionEvent[] | null = null;
        if (this.needsContextBudgetRecheck) {
          preEvents = await this.store.loadAll();
          const preProjected = await projectToLlmMessagesWithImages(
            preEvents,
            this.sessionDir,
            this.config.maxImageBytes,
          );
          const preAssembled = assemblePrompt(this.frozenPrefix, preProjected);
          const estimated = estimateOutboundContextTokens(preAssembled);
          effectiveInputTokens = Math.max(this.lastActualInputTokens, estimated);
        }

        if (effectiveInputTokens >= budgets.triggerTokens) {
          const probe = assemblePrompt(this.frozenPrefix, []);
          this.setStatus("compacting");
          try {
            if (effectiveInputTokens > maxInputBudget) {
              const clearEvents = preEvents ?? (await this.store.loadAll());
              const clearPlan = planToolClearing(clearEvents, effectiveInputTokens, currentPressure);
              if (clearPlan.clearableCount > 0 && clearPlan.clearedUpToSeq > 0) {
                if (controller.signal.aborted) {
                  throw new DOMException("Aborted", "AbortError");
                }
                try {
                  await this.store.append({
                    type: "tool_cleared_checkpoint",
                    clearedUpToSeq: clearPlan.clearedUpToSeq,
                    minTokensToClear: budgets.minTokensToClear,
                    protectedTools: [...budgets.protectedTools],
                  });
                } catch (appendErr) {
                  const detail = appendErr instanceof Error ? appendErr.message : String(appendErr);
                  throw new CompactionWriteError(
                    `Failed to append tool_cleared_checkpoint: ${detail}`,
                    appendErr,
                  );
                }
                this.lastActualInputTokens = 0;
                this.emitEvent({
                  type: "context_relieved",
                  result: {
                    action: "tool_cleared",
                    clearedUpToSeq: clearPlan.clearedUpToSeq,
                    savedTokens: clearPlan.savedTokens,
                  },
                });
                if (controller.signal.aborted) {
                  wroteCheckpointOnAbort = true;
                }
              }
            } else {
              const relief = await relieveContextPressure({
                store: this.store,
                provider: this.activeProvider,
                system: probe.system,
                tools: probe.tools,
                lastActualInputTokens: effectiveInputTokens,
                config: currentPressure,
                signal: controller.signal,
                mode: "auto",
              });
              if (isEffectiveRelief(relief)) {
                this.lastActualInputTokens = 0;
                if (relief.action === "compacted") {
                  this.lastEmittedPluginTurnMeta = null;
                }
                this.emitEvent({ type: "context_relieved", result: relief });
                if (controller.signal.aborted) {
                  wroteCheckpointOnAbort = true;
                  if (relief.action === "compacted" && this.pendingPrefixRefresh !== null) {
                    this.boundaryPrefixRefreshPending = true;
                  }
                } else if (relief.action === "compacted" && this.pendingPrefixRefresh !== null) {
                  try {
                    await this.refreshPrefix(controller.signal);
                  } catch (refreshError) {
                    this.boundaryPrefixRefreshPending = true;
                    if (!controller.signal.aborted) {
                      this.reportError("prefix:refresh", refreshError);
                    }
                  }
                }
              }
            }
          } catch (reliefError) {
            if (reliefError instanceof CompactionWriteError) {
              this.activeTurnWriteFailed = true;
              this.activeTurnWriteFailureMessage = reliefError.message;
              this.enterRecoveryRequired(reliefError.message);
              throw reliefError;
            }
            if (controller.signal.aborted || isAbortError(reliefError)) {
              throw new DOMException("Aborted", "AbortError");
            }
            this.reportError("context:relief", reliefError);
          } finally {
            if (this.status === "compacting" && !this.stopRequested) {
              this.setStatus("running");
            }
          }
        }

        await this.ensurePrefixFreshForModelCall(controller.signal, { includeNextTurn: false });
        const events = await this.store.loadAll();
        const projected = await projectToLlmMessagesWithImages(
          events,
          this.sessionDir,
          this.config.maxImageBytes,
        );
        const assembled = assemblePrompt(this.frozenPrefix, projected);

        if (this.needsContextBudgetRecheck) {
          const postEstimate = estimateOutboundContextTokens(assembled);
          if (postEstimate > maxInputBudget) {
            throw new Error(
              `Context size (~${postEstimate} tokens) exceeds active model "${this.activeModel.label}" input budget (${maxInputBudget} tokens). Switch to a larger-window model and run /compact first.`,
            );
          }
        }

        const nextHeader: RequestHeaderSnapshot = {
          model: this.activeProvider.modelId,
          ...(this.activeModel.profileId ? { profileId: this.activeModel.profileId } : {}),
          ...(this.activeModel.protocol ? { protocol: this.activeModel.protocol } : {}),
          ...(this.activeModel.reasoningEffort
            ? { reasoningEffort: this.activeModel.reasoningEffort }
            : {}),
          ...(this.activeModel.endpointDigest
            ? { endpointDigest: this.activeModel.endpointDigest }
            : {}),
          contextWindow: this.activeModel.contextWindow,
          maxOutputTokens: this.activeModel.maxOutputTokens,
          prefixHash: this.frozenPrefix.prefixHash,
          system: this.frozenPrefix.systemBlocks,
          tools: this.frozenPrefix.stableTools,
        };
        const lastHeader = findLatestRequestHeader(events);
        let headerReason: RequestHeaderReason | null = null;
        if (lastHeader === null) {
          headerReason = "initial";
        } else if (!this.requestHeaderLogged) {
          headerReason = "resume";
        } else if (!requestHeaderEquals(lastHeader.header, nextHeader)) {
          headerReason = "change";
        }
        if (headerReason !== null) {
          try {
            await this.store.append({
              type: "request_header",
              reason: headerReason,
              header: nextHeader,
            });
            this.requestHeaderLogged = true;
          } catch (writeError) {
            this.activeTurnWriteFailed = true;
            const detail = writeError instanceof Error ? writeError.message : String(writeError);
            this.activeTurnWriteFailureMessage = `Failed to append request_header: ${detail}`;
            this.enterRecoveryRequired(this.activeTurnWriteFailureMessage);
            throw writeError;
          }
        }

        return assembled;
      });

      const getContext = async () => {
        const finalCtx = await baseGetContext();
        if (this.needsContextBudgetRecheck) {
          const maxInputBudget =
            this.activeContextPressure.contextWindow -
            (this.activeContextPressure.maxOutputTokens ?? 4_096);
          const finalEstimate = estimateOutboundContextTokens(finalCtx);
          if (finalEstimate > maxInputBudget) {
            throw new Error(
              `Context size (~${finalEstimate} tokens) exceeds active model "${this.activeModel.label}" input budget (${maxInputBudget} tokens). Switch to a larger-window model and run /compact first.`,
            );
          }
        }
        return finalCtx;
      };

      await runAgentLoop({
        provider: this.activeProvider,
        getContext,
        executeTool: turnExecuteTool,
        isConcurrencySafe: this.bridge.isConcurrencySafe,
        onEvent: handleLoopEvent,
        appendTurn: async (turn: TurnRecord) => {
          if (this.activeTurnWriteFailed || this.status === "recovery_required") {
            throw new Error(
              this.activeTurnWriteFailureMessage ?? "SessionHost is in recovery_required state.",
            );
          }
          try {
            await this.store.appendTurn(turn);
            this.lastActualInputTokens = totalInputTokens(turn.usage);
            this.needsContextBudgetRecheck = false;
            this.lastDeliveredDate = userMessageDate;
          } catch (writeError) {
            this.activeTurnWriteFailed = true;
            const detail = writeError instanceof Error ? writeError.message : String(writeError);
            this.activeTurnWriteFailureMessage = `Failed to append turn: ${detail}`;
            this.enterRecoveryRequired(this.activeTurnWriteFailureMessage);
            throw writeError;
          }
        },
        guard: this.activeLoopGuard,
        signal: controller.signal,
      });

      if (this.activeTurnWriteFailed) {
        outcome = "failed";
        errorMessage = this.activeTurnWriteFailureMessage ?? "Session write failed.";
        this.emitEvent({
          type: "error",
          turnId: task.turnId,
          channel: task.channel,
          message: errorMessage,
        });
      } else if (loopState.turnEndReached) {
        outcome = "completed";
      } else if (
        loopState.abortedReason === "user_abort" ||
        wroteCheckpointOnAbort ||
        controller.signal.aborted
      ) {
        outcome = "aborted";
      } else if (loopState.abortedReason !== null) {
        outcome = "failed";
        errorMessage = `Loop aborted (${loopState.abortedReason}).`;
      }
    } catch (error) {
      if (!this.activeTurnWriteFailed && controller.signal.aborted) {
        outcome = "aborted";
      } else {
        outcome = "failed";
        errorMessage =
          this.activeTurnWriteFailureMessage ??
          (error instanceof Error ? error.message : String(error));
        this.emitEvent({
          type: "error",
          turnId: task.turnId,
          channel: task.channel,
          message: errorMessage,
        });
      }
    } finally {
      this.activePreAppendTriggers = null;
      if (!triggersCommitted && claimedTriggers.length > 0) {
        if (this.stopRequested || this.status === "recovery_required") {
          const settleStatus: TriggerSettlementStatus =
            this.status === "recovery_required" ? "failed" : "cancelled";
          for (const entry of claimedTriggers) {
            settleTriggerEntryOnce(
              entry,
              settleStatus,
              task.turnId,
              errorMessage ?? "Turn aborted before persistence.",
            );
          }
        } else {
          this.restoreBufferedTriggers(claimedTriggers, this.now().getTime());
        }
      }
      this.rejectAllPendingApprovals("Turn ended.");
      if (this.activeWorkController === controller) {
        this.activeWorkController = null;
      }
      this.activeTurnId = null;
      this.activeTurnWriteFailed = false;
      this.activeTurnWriteFailureMessage = null;
      if (
        (this.status === "running" ||
          this.status === "awaiting_approval" ||
          this.status === "compacting") &&
        !this.stopRequested
      ) {
        this.setStatus("ready");
      }
      this.finishTurnOnce(task, outcome, errorMessage, committedDeliveryIds);
    }
  }

  private enqueueTurnMessage(
    input: SendMessageInput,
    options: { readonly skipInlineExpand: boolean; readonly allowPluginChannel?: boolean },
  ): Promise<SendMessageReceipt> {
    if (
      this.status === "created" ||
      this.status === "starting" ||
      this.status === "stopping" ||
      this.status === "recovery_required" ||
      this.status === "disposed"
    ) {
      return Promise.reject(
        new Error(`Cannot sendMessage while SessionHost is in status "${this.status}".`),
      );
    }

    const channel = input.channel?.trim() || "cli";
    if (!options.allowPluginChannel) {
      try {
        assertExternalChannelAllowed(channel, "sendMessage");
      } catch (error) {
        return Promise.reject(error);
      }
    }

    let safeCorrelationMeta: JsonObject | undefined;
    if (input.correlationMeta !== undefined) {
      try {
        safeCorrelationMeta = cloneAndFreezeJsonObject(input.correlationMeta, "correlationMeta");
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }

    let turnPolicySnapshot: TurnTightenPolicy | undefined;
    try {
      turnPolicySnapshot = cloneTurnPolicy(input.turnPolicy);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    const turnId = crypto.randomUUID();
    const deliveryMode = input.deliveryMode ?? "queue";
    const isBusy =
      this.status === "running" ||
      this.status === "awaiting_approval" ||
      this.status === "compacting" ||
      this.drainPromise !== null ||
      this.taskQueue.length > 0;

    const task: QueuedTurnTask = {
      kind: "turn",
      turnId,
      text: input.text,
      skipInlineExpand: options.skipInlineExpand,
      attachments: cloneAttachments(input.attachments),
      correlationMeta: safeCorrelationMeta,
      channel,
      turnPolicySnapshot,
      finished: false,
    };

    this.suppressTriggerFlushAfterAbort = false;

    let interruptedTurnId: string | undefined;
    if (deliveryMode === "interrupt" && isBusy) {
      if (this.activeTurnId !== null) {
        interruptedTurnId = this.activeTurnId;
      }
      this.taskQueue.unshift(task);
      this.rejectAllPendingApprovals("Turn interrupted by new message.");
      this.activeWorkController?.abort();
    } else {
      this.taskQueue.push(task);
    }

    this.ensureDrainScheduled();

    return Promise.resolve({
      turnId,
      queued: isBusy,
      ...(interruptedTurnId !== undefined ? { interruptedTurnId } : {}),
    });
  }

  sendMessage(input: SendMessageInput): Promise<SendMessageReceipt> {
    return this.enqueueTurnMessage(input, { skipInlineExpand: false });
  }

  enqueueTrigger(input: EnqueueTriggerInput): Promise<TriggerDeliveryReceipt> {
    return this.enqueueTriggerInternal(input);
  }

  private enqueueTriggerInternal(
    input: EnqueueTriggerInput,
    owner?: TriggerOwner,
  ): Promise<TriggerDeliveryReceipt> {
    if (
      this.status === "created" ||
      this.status === "starting" ||
      this.status === "stopping" ||
      this.status === "recovery_required" ||
      this.status === "disposed"
    ) {
      return Promise.reject(
        new Error(`Cannot enqueueTrigger while SessionHost is in status "${this.status}".`),
      );
    }

    if (typeof input.ruleId !== "string" || input.ruleId.trim().length === 0) {
      return Promise.reject(new Error("Invalid trigger input: ruleId must be a non-empty string."));
    }
    if (typeof input.ruleName !== "string" || input.ruleName.trim().length === 0) {
      return Promise.reject(new Error("Invalid trigger input: ruleName must be a non-empty string."));
    }
    if (typeof input.prompt !== "string" || input.prompt.trim().length === 0) {
      return Promise.reject(new Error("Invalid trigger input: prompt must be a non-empty string."));
    }
    if (input.prompt.length > MAX_TRIGGER_PROMPT_CHARS) {
      return Promise.reject(
        new Error(`Invalid trigger input: prompt exceeds ${MAX_TRIGGER_PROMPT_CHARS} chars.`),
      );
    }

    let safeCorrelationMeta: JsonObject | undefined;
    if (input.correlationMeta !== undefined) {
      try {
        safeCorrelationMeta = cloneAndFreezeJsonObject(input.correlationMeta, "correlationMeta");
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }

    let turnPolicySnapshot: TurnTightenPolicy | undefined;
    try {
      turnPolicySnapshot = cloneTurnPolicy(input.turnPolicy);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    this.pruneExpiredBufferedTriggers(nowMs);

    const deliveryId = input.deliveryId?.trim() || crypto.randomUUID();
    const deliveryMode: TriggerDeliveryMode = input.deliveryMode ?? "coalesce_or_wake";
    const ttlMs =
      input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? Math.floor(input.ttlMs)
        : DEFAULT_TRIGGER_BUFFER_TTL_MS;
    const ownerScope = owner
      ? `${PLUGIN_CHANNEL_PREFIX}${owner.pluginName}#${owner.activationSeq}`
      : "external";
    const mergeKey =
      input.coalesceKey !== undefined || input.groupKey !== undefined
        ? `${ownerScope}\0${input.ruleId}\0${input.coalesceKey ?? ""}\0${input.groupKey ?? ""}`
        : undefined;

    const entry: BufferedTriggerEntry = {
      deliveryId,
      ruleId: input.ruleId.trim(),
      ruleName: input.ruleName.trim(),
      kind: input.kind,
      prompt: input.prompt,
      triggeredAt: input.triggeredAt ?? nowDate.toISOString(),
      eventContext: truncateTriggerEventContext(input.eventContext),
      deliveryMode,
      mergeKey,
      expiresAtMs: nowMs + ttlMs,
      disableFullAccess: input.disableFullAccess === true,
      turnPolicySnapshot,
      correlationMeta: safeCorrelationMeta,
      shouldCommit: input.shouldCommit,
      onSettled: input.onSettled,
      ownerPlugin: owner?.pluginName,
      ownerActivationSeq: owner?.activationSeq,
      coalescedCount: 1,
      settled: false,
    };

    const isBusy =
      this.status === "running" ||
      this.status === "awaiting_approval" ||
      this.status === "compacting" ||
      this.drainPromise !== null ||
      this.taskQueue.length > 0;

    if (deliveryMode === "wake_alone") {
      const queuedWakeCount = this.taskQueue.filter(
        (t) => t.kind === "turn" && t.origin === "system_trigger",
      ).length;
      if (queuedWakeCount >= MAX_QUEUED_WAKE_ALONE_TRIGGERS) {
        settleTriggerEntryOnce(entry, "dropped", undefined, "Standalone trigger queue is full.");
        return Promise.resolve({
          deliveryId,
          disposition: "dropped_queue_full",
        });
      }
      this.suppressTriggerFlushAfterAbort = false;
      const task = this.createStandaloneTriggerTask([entry]);
      this.taskQueue.push(task);
      this.ensureDrainScheduled();
      return Promise.resolve({
        deliveryId,
        disposition: "queued_wake",
        turnId: task.turnId,
      });
    }

    if (deliveryMode === "coalesce_or_wake" && !isBusy) {
      this.suppressTriggerFlushAfterAbort = false;
      const existing = this.takeBufferedTriggers(nowMs, "wake_eligible");
      const batch = [...existing, entry];
      const task = this.createStandaloneTriggerTask(batch);
      this.taskQueue.push(task);
      this.ensureDrainScheduled();
      return Promise.resolve({
        deliveryId,
        disposition: "queued_wake",
        turnId: task.turnId,
      });
    }

    if (mergeKey !== undefined) {
      const existingIdx = this.pendingTriggerBuffer.findIndex((item) => item.mergeKey === mergeKey);
      if (existingIdx !== -1) {
        const previous = this.pendingTriggerBuffer[existingIdx]!;
        entry.coalescedCount = previous.coalescedCount + 1;
        this.pendingTriggerBuffer[existingIdx] = entry;
        settleTriggerEntryOnce(
          previous,
          "replaced",
          undefined,
          `Replaced by newer trigger delivery "${deliveryId}".`,
        );
        if (deliveryMode === "coalesce_or_wake") {
          this.suppressTriggerFlushAfterAbort = false;
          this.ensureDrainScheduled();
        }
        return Promise.resolve({
          deliveryId,
          disposition: "coalesced_into_existing",
        });
      }
    }

    if (this.pendingTriggerBuffer.length >= MAX_PENDING_TRIGGER_BUFFER) {
      settleTriggerEntryOnce(entry, "dropped", undefined, "Pending trigger buffer is full.");
      return Promise.resolve({
        deliveryId,
        disposition: "dropped_queue_full",
      });
    }

    this.pendingTriggerBuffer.push(entry);
    if (deliveryMode === "coalesce_or_wake") {
      this.suppressTriggerFlushAfterAbort = false;
      this.ensureDrainScheduled();
    }
    return Promise.resolve({
      deliveryId,
      disposition: "buffered_for_coalesce",
    });
  }

  cancelPendingTriggers(
    predicate?: TriggerCancelPredicate,
    reason = "Pending trigger cancelled by caller.",
  ): number {
    return this.cancelPendingTriggersInternal(predicate, reason);
  }

  private cancelPendingTriggersInternal(
    predicate?: TriggerCancelPredicate,
    reason = "Pending trigger cancelled by caller.",
    owner?: TriggerOwner,
  ): number {
    const match = predicate ?? (() => true);
    const matchesOwner = (entry: BufferedTriggerEntry): boolean =>
      owner === undefined ||
      (entry.ownerPlugin === owner.pluginName && entry.ownerActivationSeq === owner.activationSeq);
    let cancelledCount = 0;

    for (let i = this.pendingTriggerBuffer.length - 1; i >= 0; i--) {
      const entry = this.pendingTriggerBuffer[i];
      if (!entry || !matchesOwner(entry)) continue;
      if (match({ deliveryId: entry.deliveryId, ruleId: entry.ruleId })) {
        this.pendingTriggerBuffer.splice(i, 1);
        settleTriggerEntryOnce(entry, "cancelled", undefined, reason);
        cancelledCount += 1;
      }
    }

    for (let i = this.taskQueue.length - 1; i >= 0; i--) {
      const task = this.taskQueue[i];
      if (!task || task.kind !== "turn" || task.origin !== "system_trigger" || !task.standaloneTriggers) {
        continue;
      }
      const surviving: BufferedTriggerEntry[] = [];
      let changed = false;
      for (const entry of task.standaloneTriggers) {
        if (matchesOwner(entry) && match({ deliveryId: entry.deliveryId, ruleId: entry.ruleId })) {
          settleTriggerEntryOnce(entry, "cancelled", task.turnId, reason);
          cancelledCount += 1;
          changed = true;
        } else {
          surviving.push(entry);
        }
      }
      if (!changed) continue;
      if (surviving.length === 0) {
        this.taskQueue.splice(i, 1);
        this.finishTurnOnce(task, "cancelled");
      } else {
        this.taskQueue[i] = { ...task, standaloneTriggers: surviving };
      }
    }

    if (this.activePreAppendTriggers) {
      for (const entry of this.activePreAppendTriggers) {
        if (entry.settled || !matchesOwner(entry)) continue;
        if (match({ deliveryId: entry.deliveryId, ruleId: entry.ruleId })) {
          settleTriggerEntryOnce(entry, "cancelled", this.activeTurnId ?? undefined, reason);
          cancelledCount += 1;
        }
      }
    }

    return cancelledCount;
  }

  abort(): void {
    this.suppressTriggerFlushAfterAbort = true;
    this.rejectAllPendingApprovals("Turn aborted by user.");
    this.activeWorkController?.abort();
  }

  private enqueueCompact(origin?: CommandOrigin): Promise<PressureReliefResult> {
    if (
      this.status === "created" ||
      this.status === "starting" ||
      this.status === "stopping" ||
      this.status === "recovery_required" ||
      this.status === "disposed"
    ) {
      return Promise.reject(
        new Error(`Cannot compact while SessionHost is in status "${this.status}".`),
      );
    }

    return new Promise<PressureReliefResult>((resolve, reject) => {
      this.taskQueue.push({
        kind: "compact",
        ...(origin ? { origin } : {}),
        resolve,
        reject,
        settled: false,
      });
      this.ensureDrainScheduled();
    });
  }

  compact(): Promise<PressureReliefResult> {
    return this.enqueueCompact();
  }

  listCommands(): readonly CommandMeta[] {
    return this.commands.list();
  }

  runCommand(
    rawName: string,
    rawArgs = "",
    options?: RunCommandOptions,
  ): Promise<CommandResult> {
    return this.runCommandInternal(rawName, rawArgs, options, false);
  }

  private async runCommandInternal(
    rawName: string,
    rawArgs = "",
    options?: RunCommandOptions,
    allowPluginChannel = false,
    invokerPlugin?: string,
  ): Promise<CommandResult> {
    if (
      this.status === "created" ||
      this.status === "starting" ||
      this.status === "stopping" ||
      this.status === "recovery_required" ||
      this.status === "disposed"
    ) {
      throw new Error(`Cannot runCommand while SessionHost is in status "${this.status}".`);
    }

    const name = rawName.trim().replace(/^\/+/, "");
    const channel = options?.channel?.trim() || "cli";
    if (!allowPluginChannel) {
      assertExternalChannelAllowed(channel, "runCommand");
    }
    const trusted = this.isTrustedChannel(channel);
    const registered = this.commands.getEntry(name);

    if (!registered) {
      const result: CommandResult = {
        ok: false,
        output: `Unknown command "/${name}". Type /help for available commands.`,
      };
      this.emitEvent({
        type: "command_result",
        command: name,
        channel,
        ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
        result,
      });
      return result;
    }

    const { definition: def, source, isHost } = registered;

    if (def.requiresTrustedChannel && !trusted) {
      const result: CommandResult = {
        ok: false,
        output: `Command "/${name}" requires a trusted channel.`,
      };
      this.emitEvent({
        type: "command_result",
        command: name,
        channel,
        ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
        result,
      });
      return result;
    }

    const commandId = crypto.randomUUID();
    const sourceEntry = isHost ? undefined : this.managedPlugins.get(source);
    const cmdActivationSeq = sourceEntry?.activationSeq ?? 0;
    const cmdController = new AbortController();
    const record: ActiveCommandRecord = {
      commandId,
      isHost,
      source,
      activationSeq: cmdActivationSeq,
      ...(invokerPlugin !== undefined ? { invokerPlugin } : {}),
      controller: cmdController,
      promise: null,
    };
    this.activeCommands.set(commandId, record);

    let commandFinished = false;
    const invokerEntry =
      invokerPlugin !== undefined ? this.managedPlugins.get(invokerPlugin) : undefined;
    const origin: CommandOrigin = {
      commandId,
      isHost,
      source,
      activationSeq: cmdActivationSeq,
      ...(invokerPlugin !== undefined
        ? {
            invokerPlugin,
            invokerActivationSeq: invokerEntry?.activationSeq ?? 0,
          }
        : {}),
    };

    const assertCommandActive = (): void => {
      if (commandFinished) {
        throw new Error(`Command "/${name}" context has been revoked after completion.`);
      }
      if (
        cmdController.signal.aborted ||
        this.stopRequested ||
        this.status === "stopping" ||
        this.status === "disposed" ||
        this.status === "recovery_required"
      ) {
        throw new Error(`Command "/${name}" aborted because SessionHost is "${this.status}".`);
      }
      if (!isHost) {
        const current = this.managedPlugins.get(source);
        if (!current || !current.active || current.activationSeq !== cmdActivationSeq) {
          throw new Error(`Command "/${name}" revoked because plugin "${source}" is no longer active.`);
        }
      }
    };

    const execPromise = Promise.resolve().then(async (): Promise<CommandResult> => {
      try {
        assertCommandActive();
        if (def.mode === "control") {
          const ctx: ControlCommandContext = {
            signal: cmdController.signal,
            channel,
            trustedChannel: trusted,
            getState: () => {
              assertCommandActive();
              return this.getState();
            },
            getMetrics: () => {
              assertCommandActive();
              return this.getMetrics();
            },
            listCommands: () => {
              assertCommandActive();
              return this.listCommands();
            },
            listPlugins: () => {
              assertCommandActive();
              return this.listPlugins();
            },
            listModels: () => {
              assertCommandActive();
              return this.listModels();
            },
            setPermissionMode: (mode) => {
              assertCommandActive();
              this.setPermissionModeInternal(mode, channel, true);
            },
            compact: () => {
              assertCommandActive();
              if (!trusted) {
                return Promise.reject(
                  new Error(`Channel "${channel}" is not allowed to call compact.`),
                );
              }
              return this.enqueueCompact(origin);
            },
            setPluginEnabled: (pluginName, enabled) => {
              assertCommandActive();
              const trimmedTarget = pluginName.trim();
              if (
                !enabled &&
                ((!isHost && trimmedTarget === source) ||
                  (invokerPlugin !== undefined && trimmedTarget === invokerPlugin))
              ) {
                return Promise.reject(
                  new Error(`Plugin "${trimmedTarget}" cannot disable itself from inside its own command.`),
                );
              }
              return this.enqueuePluginSetEnabled(pluginName, enabled, { channel }, origin, true);
            },
            switchModel: (profileId, effort) => {
              assertCommandActive();
              return this.enqueueModelSwitchProfile(profileId, effort, { channel }, origin, true);
            },
            setReasoningEffort: (effort) => {
              assertCommandActive();
              return this.enqueueModelSwitchEffort(effort, { channel }, origin, true);
            },
            reloadModels: () => {
              assertCommandActive();
              return this.enqueueModelReload({ channel }, origin, true);
            },
          };
          const outcome = await def.execute(rawArgs, ctx);
          return { ok: outcome.ok, output: outcome.output };
        }
        const ctx: ExpandCommandContext = {
          signal: cmdController.signal,
          channel,
          trustedChannel: trusted,
          getState: () => {
            assertCommandActive();
            return this.getState();
          },
          getMetrics: () => {
            assertCommandActive();
            return this.getMetrics();
          },
          listCommands: () => {
            assertCommandActive();
            return this.listCommands();
          },
          listPlugins: () => {
            assertCommandActive();
            return this.listPlugins();
          },
          listModels: () => {
            assertCommandActive();
            return this.listModels();
          },
        };
        const outcome = await def.execute(rawArgs, ctx);
        assertCommandActive();
        const receipt = await this.enqueueTurnMessage(
          {
            text: outcome.expandedText,
            ...(outcome.attachments ? { attachments: outcome.attachments } : {}),
            channel,
          },
          { skipInlineExpand: true, allowPluginChannel },
        );
        return {
          ok: true,
          output: `Dispatched "/${name}" as turn ${receipt.turnId}.`,
        };
      } catch (error) {
        return {
          ok: false,
          output: error instanceof Error ? error.message : String(error),
        };
      }
    });

    record.promise = execPromise;
    let result: CommandResult;
    try {
      result = await execPromise;
    } finally {
      commandFinished = true;
      this.activeCommands.delete(commandId);
    }

    this.emitEvent({
      type: "command_result",
      command: name,
      channel,
      ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
      result,
    });
    return result;
  }

  async listRecentFiles(
    query?: string,
    limit = 20,
    channel = "cli",
  ): Promise<readonly RecentFileCandidate[]> {
    const normalizedChannel = channel.trim();
    assertExternalChannelAllowed(normalizedChannel, "listRecentFiles");
    if (!this.isTrustedChannel(normalizedChannel)) {
      throw new Error(`Channel "${normalizedChannel}" is not allowed to list host files.`);
    }
    const segments = await this.store.loadAllSegments();
    return extractRecentFilesFromSegments(
      segments,
      stripAllowedRootsPolicy(this.config.pathPolicy),
      query,
      limit,
    );
  }

  listPlugins(): readonly PluginMeta[] {
    return Object.freeze(
      [...this.managedPlugins.values()]
        .sort((a, b) => a.order - b.order)
        .map((entry) =>
          deepFreeze<PluginMeta>({
            name: entry.name,
            enabled: entry.enabled,
            active: entry.active,
            toolNames: [...entry.toolNames],
            commandNames: [...entry.commandNames],
            prefixProviderCount: entry.prefixProviderCount,
            turnMetaProviderCount: entry.turnMetaProviderCount,
          }),
        ),
    );
  }

  listPluginEvents(): readonly RegisteredPluginEventMeta[] {
    return Object.freeze(
      [...this.pluginEventSchemas.values()].sort((a, b) => {
        if (a.source !== b.source) return a.source.localeCompare(b.source);
        return a.topic.localeCompare(b.topic);
      }),
    );
  }

  private assertPluginControlAllowed(
    operation: string,
    channel: string,
    allowPluginChannel = false,
  ): void {
    if (!allowPluginChannel) {
      assertExternalChannelAllowed(channel, operation);
    }
    if (
      this.status === "created" ||
      this.status === "starting" ||
      this.status === "stopping" ||
      this.status === "recovery_required" ||
      this.status === "disposed"
    ) {
      throw new Error(`Cannot ${operation} while SessionHost is in status "${this.status}".`);
    }
    if (!this.isTrustedChannel(channel)) {
      throw new Error(`Channel "${channel}" is not allowed to call ${operation}.`);
    }
  }

  loadPlugin(plugin: HostPlugin, options?: PluginControlOptions): Promise<void> {
    const channel = options?.channel?.trim() || "cli";
    let pluginName: string;
    try {
      this.assertPluginControlAllowed("loadPlugin", channel);
      pluginName = plugin.name;
      assertValidPluginName(pluginName);
    } catch (error) {
      return Promise.reject(error);
    }
    const prefixRefresh = options?.prefixRefresh ?? "next_turn";
    return new Promise<void>((resolve, reject) => {
      this.taskQueue.push({
        kind: "plugin_load",
        pluginName,
        plugin,
        prefixRefresh,
        resolve,
        reject,
        settled: false,
      });
      this.ensureDrainScheduled();
    });
  }

  unloadPlugin(pluginName: string, options?: PluginControlOptions): Promise<boolean> {
    const channel = options?.channel?.trim() || "cli";
    try {
      this.assertPluginControlAllowed("unloadPlugin", channel);
      assertValidPluginName(pluginName);
    } catch (error) {
      return Promise.reject(error);
    }
    const targetEntry = this.managedPlugins.get(pluginName);
    if (targetEntry && targetEntry.active) {
      targetEntry.approverRegistrationClosed = true;
    }
    if (this.hasActivePluginApprover(pluginName)) {
      this.revokePluginApprovers(
        pluginName,
        `Approving plugin "${pluginName}" is unloading.`,
      );
    }
    const prefixRefresh = options?.prefixRefresh ?? "next_turn";
    return new Promise<boolean>((resolve, reject) => {
      this.taskQueue.push({
        kind: "plugin_unload",
        pluginName,
        prefixRefresh,
        resolve,
        reject,
        settled: false,
      });
      this.ensureDrainScheduled();
    });
  }

  private enqueuePluginSetEnabled(
    pluginName: string,
    enabled: boolean,
    options?: PluginControlOptions,
    origin?: CommandOrigin,
    allowPluginChannel = false,
  ): Promise<boolean> {
    const channel = options?.channel?.trim() || "cli";
    try {
      this.assertPluginControlAllowed("setPluginEnabled", channel, allowPluginChannel);
      assertValidPluginName(pluginName);
    } catch (error) {
      return Promise.reject(error);
    }
    if (!enabled) {
      const targetEntry = this.managedPlugins.get(pluginName);
      if (targetEntry && targetEntry.active) {
        targetEntry.approverRegistrationClosed = true;
      }
      if (this.hasActivePluginApprover(pluginName)) {
        this.revokePluginApprovers(
          pluginName,
          `Approving plugin "${pluginName}" is being disabled.`,
        );
      }
    }
    const prefixRefresh = options?.prefixRefresh ?? "next_turn";
    return new Promise<boolean>((resolve, reject) => {
      this.taskQueue.push({
        kind: "plugin_set_enabled",
        pluginName,
        enabled,
        prefixRefresh,
        ...(origin ? { origin } : {}),
        resolve,
        reject,
        settled: false,
      });
      this.ensureDrainScheduled();
    });
  }

  setPluginEnabled(
    pluginName: string,
    enabled: boolean,
    options?: PluginControlOptions,
  ): Promise<boolean> {
    return this.enqueuePluginSetEnabled(pluginName, enabled, options);
  }

  private assertModelControlAllowed(
    action: string,
    channel: string,
    allowPluginChannel = false,
  ): void {
    if (!allowPluginChannel) {
      assertExternalChannelAllowed(channel, action);
    }
    if (!this.isTrustedChannel(channel)) {
      throw new Error(`Channel "${channel}" is not allowed to call ${action}.`);
    }
    if (
      this.status === "created" ||
      this.status === "starting" ||
      this.status === "stopping" ||
      this.status === "recovery_required" ||
      this.status === "disposed"
    ) {
      throw new Error(`Cannot ${action} while SessionHost is in status "${this.status}".`);
    }
    if (!this.config.modelResolver) {
      throw new Error("Model hot-switching is unavailable because no modelResolver is configured.");
    }
  }

  listModels(): readonly ModelProfileSummary[] {
    if (!this.config.modelResolver) {
      return Object.freeze([]);
    }
    return deepFreeze([...this.config.modelResolver.listProfiles()]);
  }

  private enqueueModelSwitchProfile(
    profileId: string,
    effort?: ReasoningEffort,
    options?: ModelSwitchOptions,
    origin?: CommandOrigin,
    allowPluginChannel = false,
  ): Promise<ModelSwitchResult> {
    const channel = options?.channel?.trim() || "cli";
    const trimmedId = profileId.trim();
    const trimmedEffort = effort?.trim();
    try {
      this.assertModelControlAllowed("switchModel", channel, allowPluginChannel);
      if (trimmedId.length === 0) {
        throw new Error("Model profile id must be a non-empty string.");
      }
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<ModelSwitchResult>((resolve, reject) => {
      this.taskQueue.push({
        kind: "model_switch",
        mode: "profile",
        profileId: trimmedId,
        ...(trimmedEffort !== undefined && trimmedEffort.length > 0
          ? { effort: trimmedEffort }
          : {}),
        ...(origin ? { origin } : {}),
        resolve,
        reject,
        settled: false,
      });
      this.ensureDrainScheduled();
    });
  }

  private enqueueModelSwitchEffort(
    effort: ReasoningEffort,
    options?: ModelSwitchOptions,
    origin?: CommandOrigin,
    allowPluginChannel = false,
  ): Promise<ModelSwitchResult> {
    const channel = options?.channel?.trim() || "cli";
    const trimmedEffort = effort.trim();
    try {
      this.assertModelControlAllowed("setReasoningEffort", channel, allowPluginChannel);
      if (trimmedEffort.length === 0) {
        throw new Error("Reasoning effort must be a non-empty string.");
      }
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<ModelSwitchResult>((resolve, reject) => {
      this.taskQueue.push({
        kind: "model_switch",
        mode: "effort",
        effort: trimmedEffort,
        ...(origin ? { origin } : {}),
        resolve,
        reject,
        settled: false,
      });
      this.ensureDrainScheduled();
    });
  }

  private enqueueModelReload(
    options?: ModelSwitchOptions,
    origin?: CommandOrigin,
    allowPluginChannel = false,
  ): Promise<readonly ModelProfileSummary[]> {
    const channel = options?.channel?.trim() || "cli";
    try {
      this.assertModelControlAllowed("reloadModels", channel, allowPluginChannel);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<readonly ModelProfileSummary[]>((resolve, reject) => {
      this.taskQueue.push({
        kind: "model_reload",
        ...(origin ? { origin } : {}),
        resolve,
        reject,
        settled: false,
      });
      this.ensureDrainScheduled();
    });
  }

  switchModel(
    profileId: string,
    effort?: ReasoningEffort,
    options?: ModelSwitchOptions,
  ): Promise<ModelSwitchResult> {
    return this.enqueueModelSwitchProfile(profileId, effort, options);
  }

  setReasoningEffort(
    effort: ReasoningEffort,
    options?: ModelSwitchOptions,
  ): Promise<ModelSwitchResult> {
    return this.enqueueModelSwitchEffort(effort, options);
  }

  reloadModels(options?: ModelSwitchOptions): Promise<readonly ModelProfileSummary[]> {
    return this.enqueueModelReload(options);
  }

  getState(): HostState {
    const active = this.store.getActiveSegment();
    return {
      sessionId: this.config.sessionId,
      activeSegment: active.segment,
      activeSegmentFile: active.relativeFile,
      status: this.status,
      permissionMode: this.permissions.getMode(),
      prefixHash: this.frozenPrefix?.prefixHash ?? null,
      pendingPrefixRefresh: this.pendingPrefixRefresh,
      queuedTurns: this.taskQueue.filter((t) => t.kind === "turn").length,
      modelId: this.activeModel.modelId,
      activeModel: this.activeModel,
      pendingApprovals: [...this.pendingApprovals.values()].map((entry) => entry.view),
      tools: this.tools.getSchemas(),
      commands: this.commands.list(),
      plugins: this.listPlugins(),
    };
  }

  getHistory(): Promise<readonly SessionEvent[]> {
    return this.store.loadAll();
  }

  getFullHistory(): Promise<readonly SessionEvent[]> {
    return this.store.loadFullHistory();
  }

  async getMetrics(): Promise<SessionMetrics> {
    const events = await this.store.loadFullHistory();
    return projectSessionMetrics(events);
  }

  setPermissionMode(mode: PermissionMode, channel = "cli"): void {
    this.setPermissionModeInternal(mode, channel, false);
  }

  private setPermissionModeInternal(
    mode: PermissionMode,
    channel: string,
    allowPluginChannel: boolean,
  ): void {
    const normalizedChannel = channel.trim();
    if (!allowPluginChannel) {
      assertExternalChannelAllowed(normalizedChannel, "setPermissionMode");
    }
    if (!this.isTrustedChannel(normalizedChannel)) {
      throw new Error(`Channel "${normalizedChannel}" is not allowed to change permission mode.`);
    }
    this.permissions.setMode(mode);
  }

  subscribe(
    listener: (event: HostEvent) => void,
    options?: SubscribeOptions,
  ): HostSubscription {
    if (this.status === "disposed") {
      return { unsubscribe: () => {} };
    }

    const canApprove = options?.canApprove === true;
    const approverId = canApprove ? options.approverId.trim() : undefined;
    if (canApprove && (!approverId || approverId.length === 0)) {
      throw new Error("Approving subscription requires a non-empty approverId.");
    }
    if (canApprove && approverId && approverId.startsWith(PLUGIN_CHANNEL_PREFIX)) {
      throw new Error(
        `Approver id "${approverId}" uses reserved prefix "${PLUGIN_CHANNEL_PREFIX}" and cannot be used externally.`,
      );
    }

    const id = crypto.randomUUID();
    const entry: SubscriberEntry = {
      id,
      listener,
      canApprove,
      approverId,
      active: true,
    };
    this.subscribers.set(id, entry);

    const unsubscribe = (): void => {
      if (!entry.active) return;
      entry.active = false;
      this.subscribers.delete(id);
      if (canApprove && !this.hasActiveApprover()) {
        this.rejectAllPendingApprovals("All interactive approval subscribers disconnected.");
      }
    };

    if (!canApprove) {
      return { unsubscribe };
    }

    return {
      unsubscribe,
      resolveApproval: (approvalId, response) => {
        if (!entry.active) return false;
        return this.settleApproval(approvalId, response, approverId);
      },
    };
  }
}

export function createSessionHost(config: SessionHostConfig): SessionHost {
  return new DefaultSessionHost(config);
}

export interface DefaultSessionHostConfig extends SessionHostConfig {
  readonly scratchDir?: string;
  readonly builtinTools?: Omit<BuiltinToolsOptions, "pathPolicy">;
}

interface BuiltinToolsHostPluginOptions extends BuiltinToolsOptions {
  readonly scratchDir?: string;
}

function createBuiltinToolsHostPlugin(options: BuiltinToolsHostPluginOptions): HostPlugin {
  const workspaceDir = options.workspaceDir ? path.resolve(options.workspaceDir) : undefined;
  const scratchDir = options.scratchDir ? path.resolve(options.scratchDir) : undefined;
  return {
    name: "builtin-tools",
    setup(api) {
      const builtin = createBuiltinTools(options);
      for (const tool of builtin.tools) {
        api.registerTool(tool);
      }
      if (builtin.preToolUseHook) {
        api.addHook("pre_tool_use", builtin.preToolUseHook);
      }
      if (workspaceDir) {
        api.registerPrefixProvider(() => [
          {
            text: [
              "<workspace_environment>",
              `workspace_dir: ${workspaceDir}`,
              ...(scratchDir ? [`scratch_dir: ${scratchDir}`] : []),
              "Relative paths passed to built-in file tools resolve against workspace_dir.",
              ...(scratchDir
                ? [
                    "Write all temporary artifacts (drafts, intermediate data, helper scripts, non-deliverable screenshots/exports) inside scratch_dir instead of workspace_dir root or project source directories.",
                    "Clean up temporary artifacts in scratch_dir with trash_file once the task finishes unless the user asks to keep them.",
                    "For browser screenshots or downloads without an explicit deliverable path, prefer the tool's default output directory or save inside scratch_dir rather than writing bare relative filenames to workspace_dir.",
                  ]
                : []),
              "</workspace_environment>",
            ].join("\n"),
          },
        ]);
      }
    },
  };
}

function createContextEngineHostPlugin(
  truncation: DefaultSessionHostConfig["truncation"],
  offloadDir: string,
): HostPlugin {
  return {
    name: "context-engine",
    setup(api) {
      api.addHook(
        "post_tool_use",
        createToolTruncationHook({
          ...(truncation ?? {}),
          offloadDir,
        }),
      );
    },
  };
}

export function createDefaultSessionHost(config: DefaultSessionHostConfig): SessionHost {
  const sessionDir = path.resolve(config.sessionDir);
  const workspaceDir = path.resolve(config.workspaceDir);
  const scratchDir = config.scratchDir
    ? path.resolve(config.scratchDir)
    : path.join(workspaceDir, ".tmp");
  const offloadDir = path.join(sessionDir, "offload");
  const mergedPlugins: HostPlugin[] = [
    createBuiltinToolsHostPlugin({
      workspaceDir,
      scratchDir,
      ...(config.builtinTools ?? {}),
      ...(config.pathPolicy ? { pathPolicy: config.pathPolicy } : {}),
    }),
    createContextEngineHostPlugin(config.truncation, offloadDir),
    ...(config.plugins ?? []),
  ];

  return createSessionHost({
    ...config,
    plugins: mergedPlugins,
  });
}
