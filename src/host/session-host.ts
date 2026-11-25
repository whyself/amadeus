import path from "node:path";
import {
  CompactionWriteError,
  computePressureBudgets,
  relieveContextPressure,
} from "../context/compaction.ts";
import type { PressureReliefResult } from "../context/compaction.ts";
import { createContextEnginePlugin } from "../context/plugin.ts";
import { assemblePrompt, formatIsoDate, freezePrefix } from "../context/prefix.ts";
import type { FrozenPrefix } from "../context/prefix.ts";
import { runAgentLoop } from "../core/agent-loop.ts";
import { totalInputTokens } from "../core/types.ts";
import type { AgentLoopEvent, TurnRecord } from "../core/types.ts";
import { createRuntimeBridge } from "../runtime/bridge.ts";
import { createBuiltinToolsPlugin } from "../runtime/builtin-tools.ts";
import type { BuiltinToolsOptions } from "../runtime/builtin-tools.ts";
import { HookRunner } from "../runtime/hooks.ts";
import { PermissionGate } from "../runtime/permission.ts";
import { ToolRegistry } from "../runtime/tool-registry.ts";
import type {
  ApprovalRequest,
  ApprovalResponse,
  Disposer,
  PermissionMode,
  ToolDefinition,
} from "../runtime/types.ts";
import {
  findLatestRequestHeader,
  projectSessionMetrics,
  projectToLlmMessagesWithImages,
  requestHeaderEquals,
} from "../session/projector.ts";
import { SegmentedSessionStore } from "../session/store.ts";
import type {
  RequestHeaderReason,
  RequestHeaderSnapshot,
  SessionEvent,
  SessionMetrics,
} from "../session/types.ts";
import {
  createPlatformAttachmentOpener,
  extractRecentFiles,
  normalizeAttachments,
} from "./attachments.ts";
import {
  CommandRegistry,
  createBuiltinHostCommands,
  expandInlineCommands,
} from "./commands.ts";
import type {
  ApprovalRequestView,
  CommandMeta,
  CommandResult,
  ControlCommandContext,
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
  PendingApprovalView,
  PrefixRefreshUrgency,
  RecentFileCandidate,
  RunCommandOptions,
  SendMessageInput,
  SendMessageReceipt,
  SessionHost,
  SessionHostConfig,
  SubscribeOptions,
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

interface PendingApprovalEntry {
  readonly view: PendingApprovalView;
  settled: boolean;
  readonly resolve: (response: ApprovalResponse) => void;
}

interface QueuedTurnTask {
  readonly kind: "turn";
  readonly turnId: string;
  readonly text: string;
  readonly attachments: readonly UserAttachment[];
  readonly correlationMeta: JsonObject | undefined;
  readonly channel: string;
  readonly turnPolicySnapshot: TurnTightenPolicy | undefined;
  finished: boolean;
}

interface QueuedCompactTask {
  readonly kind: "compact";
  readonly resolve: (result: PressureReliefResult) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
}

type ScheduledTask = QueuedTurnTask | QueuedCompactTask;

const DEFAULT_TRUSTED_CHANNELS: readonly string[] = ["cli", "desktop", "web_local"];

function cloneTurnPolicy(policy: TurnTightenPolicy | undefined): TurnTightenPolicy | undefined {
  if (!policy) return undefined;
  return {
    ...(policy.deny ? { deny: [...policy.deny] } : {}),
    ...(policy.ask ? { ask: [...policy.ask] } : {}),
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
      const cloned: JsonValue[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) {
          throw new Error(`Invalid JSON array at "${fieldPath}[${i}]": sparse arrays are not allowed.`);
        }
        cloned.push(cloneAndFreezeJsonValue(value[i], `${fieldPath}[${i}]`, seen));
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
      for (const key of Object.keys(value)) {
        const clonedVal = cloneAndFreezeJsonValue(value[key], `${fieldPath}.${key}`, seen);
        Object.defineProperty(out, key, {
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
  });
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function recoverColdInputTokens(events: readonly SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === "segment_started" || ev.type === "tool_cleared_checkpoint") {
      return 0;
    }
    if (ev.type === "usage_recorded") {
      if (ev.source === "compaction") continue;
      return totalInputTokens(ev.usage);
    }
  }
  return 0;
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

function isEffectiveRelief(
  result: PressureReliefResult,
): result is Exclude<PressureReliefResult, { action: "none" } | { action: "skipped" }> {
  return result.action === "tool_cleared" || result.action === "compacted";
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
  private readonly now: () => Date;

  private status: HostLifecycleStatus = "created";
  private frozenPrefix: FrozenPrefix | null = null;
  private pendingPrefixRefresh: PrefixRefreshUrgency | null = null;
  private boundaryPrefixRefreshPending = false;
  private prefixGeneration = 0;
  private requestHeaderLogged = false;
  private lastActualInputTokens = 0;
  private lastDeliveredDate: string;

  private readonly subscribers = new Map<string, SubscriberEntry>();
  private readonly pluginListeners = new Set<PluginListenerEntry>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly taskQueue: ScheduledTask[] = [];
  private readonly loadedDisposers: Disposer[] = [];
  private readonly activePluginRevokers: Array<() => void> = [];
  private readonly activeDisposeClosers: Array<() => void> = [];

  private startController: AbortController | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopRequested = false;
  private drainPromise: Promise<void> | null = null;
  private activeTaskController: AbortController | null = null;
  private activeTurnId: string | null = null;
  private activeTurnWriteFailed = false;
  private activeTurnWriteFailureMessage: string | null = null;
  private auditWriteQueue: Promise<void> = Promise.resolve();
  private readonly activeCommandControllers = new Set<AbortController>();
  private readonly activeCommandPromises = new Set<Promise<unknown>>();
  private readonly pendingEventQueue: HostEvent[] = [];
  private dispatchingEvents = false;
  private eventsClosed = false;

  constructor(private readonly config: SessionHostConfig) {
    this.sessionDir = path.resolve(config.sessionDir);
    this.blobDir = path.join(this.sessionDir, "blobs");
    this.now = config.now ?? (() => new Date());
    this.store = new SegmentedSessionStore(this.sessionDir, this.now);
    this.lastDeliveredDate = formatIsoDate(this.now());
    this.trustedChannels = new Set(config.trustedChannels ?? DEFAULT_TRUSTED_CHANNELS);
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
        this.activeTaskController?.abort();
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

  private emitEvent(event: HostEvent): void {
    if (this.eventsClosed) return;
    const frozenEvent = deepFreeze(event);
    this.pendingEventQueue.push(frozenEvent);
    if (this.dispatchingEvents) return;

    this.dispatchingEvents = true;
    try {
      while (this.pendingEventQueue.length > 0 && !this.eventsClosed) {
        const current = this.pendingEventQueue.shift();
        if (!current) continue;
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

  private hasActiveApprover(): boolean {
    for (const sub of this.subscribers.values()) {
      if (sub.active && sub.canApprove) return true;
    }
    return false;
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

    if (this.pendingApprovals.size === 0 && this.status === "awaiting_approval") {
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
    const systemBlocks = await this.config.prefixProvider(signal);
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const nextPrefix = freezePrefix({
      systemBlocks,
      tools: this.tools.getSchemas(),
    });
    this.frozenPrefix = nextPrefix;
    if (this.prefixGeneration === startGen) {
      this.pendingPrefixRefresh = null;
      this.boundaryPrefixRefreshPending = false;
    }
    this.emitEvent({ type: "prefix_refreshed", prefixHash: nextPrefix.prefixHash });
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

  private revokePluginWriteApis(): void {
    for (const revoke of this.activePluginRevokers) {
      revoke();
    }
  }

  private closePluginDisposeApis(): void {
    for (const close of this.activeDisposeClosers) {
      close();
    }
    this.activePluginRevokers.length = 0;
    this.activeDisposeClosers.length = 0;
  }

  private createPluginApi(
    pluginName: string,
    startSignal: AbortSignal,
    disposers: Disposer[],
    bufferedNotifications: HostNotification[],
    isStarted: () => boolean,
  ): {
    readonly api: HostExtensionApi;
    readonly revokeWrites: () => void;
    readonly closeDispose: () => void;
  } {
    let writeRevoked = false;
    let disposeClosed = false;

    const assertActiveWrite = (method: string): void => {
      if (writeRevoked) {
        throw new Error(`Plugin "${pluginName}" API "${method}" has been revoked.`);
      }
    };

    const api: HostExtensionApi = {
      pluginName,
      startSignal,
      registerTool: (tool: ToolDefinition) => {
        assertActiveWrite("registerTool");
        this.tools.register(tool);
        disposers.push(() => {
          this.tools.unregister(tool.name);
        });
      },
      addHook: (name, handler) => {
        assertActiveWrite("addHook");
        const remove = this.hooks.add(name, handler);
        disposers.push(remove);
      },
      registerCommand: (command) => {
        assertActiveWrite("registerCommand");
        const remove = this.commands.register(command, pluginName);
        disposers.push(remove);
      },
      invalidatePrefix: (urgency) => {
        if (writeRevoked) return;
        this.markPrefixDirty(urgency);
      },
      notify: (notification) => {
        if (writeRevoked) return;
        const safeMetadata =
          notification.metadata !== undefined
            ? cloneAndFreezeJsonObject(notification.metadata, "notification.metadata")
            : undefined;
        const full: HostNotification = {
          level: notification.level,
          title: notification.title,
          body: notification.body,
          source: pluginName,
          ...(safeMetadata !== undefined ? { metadata: safeMetadata } : {}),
        };
        if (!isStarted()) {
          bufferedNotifications.push(full);
          return;
        }
        this.emitEvent({ type: "notification", notification: full });
      },
      readEvents: () => {
        if (writeRevoked) return Promise.resolve([]);
        return this.store.loadAll();
      },
      onHostEvent: (listener) => {
        assertActiveWrite("onHostEvent");
        const entry: PluginListenerEntry = { listener, active: true };
        this.pluginListeners.add(entry);
        disposers.push(() => {
          entry.active = false;
          this.pluginListeners.delete(entry);
        });
      },
      onDispose: (cleanup) => {
        if (disposeClosed) return;
        disposers.push(cleanup);
      },
    };

    return {
      api,
      revokeWrites: () => {
        writeRevoked = true;
      },
      closeDispose: () => {
        disposeClosed = true;
      },
    };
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

    const bufferedNotifications: HostNotification[] = [];
    const loadedNames = new Set<string>();
    let started = false;

    const runStart = async (): Promise<void> => {
      try {
        if (this.stopRequested || startController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        for (const builtin of createBuiltinHostCommands()) {
          this.loadedDisposers.push(this.commands.register(builtin, "host"));
        }

        for (const plugin of this.config.plugins ?? []) {
          if (this.stopRequested || startController.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          const trimmed = plugin.name.trim();
          if (trimmed.length === 0) {
            throw new Error("Plugin name must be a non-empty string.");
          }
          if (loadedNames.has(plugin.name)) {
            throw new Error(`Plugin "${plugin.name}" is already loaded.`);
          }
          loadedNames.add(plugin.name);

          const handle = this.createPluginApi(
            plugin.name,
            startController.signal,
            this.loadedDisposers,
            bufferedNotifications,
            () => started,
          );
          this.activePluginRevokers.push(handle.revokeWrites);
          this.activeDisposeClosers.push(handle.closeDispose);

          await plugin.setup(handle.api);
        }

        if (this.stopRequested || startController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        const loaded = await this.store.loadActive();
        this.requestHeaderLogged = false;
        if (loaded.events.length === 0 && this.store.getActiveSegment().segment === 1) {
          await this.store.append({
            type: "session_created",
            model: this.config.provider.modelId,
            workspace: path.resolve(this.config.workspaceDir),
          });
          this.lastActualInputTokens = 0;
          this.lastDeliveredDate = formatIsoDate(this.now());
        } else {
          this.lastActualInputTokens = recoverColdInputTokens(loaded.events);
          this.lastDeliveredDate = recoverLastDeliveredDate(
            loaded.events,
            formatIsoDate(this.now()),
          );
        }

        if (this.stopRequested || startController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        await this.refreshPrefix(startController.signal);

        if (this.stopRequested || startController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        started = true;
        if (this.startController === startController) {
          this.startController = null;
        }
        if (this.startPromise === promise) {
          this.startPromise = null;
        }
        this.setStatus("ready");

        for (const notification of bufferedNotifications) {
          this.emitEvent({ type: "notification", notification });
        }
      } catch (error) {
        this.revokePluginWriteApis();
        if (!startController.signal.aborted) {
          startController.abort();
        }
        this.closePluginDisposeApis();
        await this.runDisposersLifo(this.loadedDisposers);
        this.frozenPrefix = null;
        this.pendingPrefixRefresh = null;
        this.boundaryPrefixRefreshPending = false;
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
      this.activeTaskController?.abort();
      for (const cmdController of this.activeCommandControllers) {
        cmdController.abort();
      }

      if (this.drainPromise) {
        await this.drainPromise.catch(() => {});
      }

      if (this.activeCommandPromises.size > 0) {
        await Promise.allSettled([...this.activeCommandPromises]);
      }

      await this.auditWriteQueue;

      this.revokePluginWriteApis();
      this.closePluginDisposeApis();

      for (const entry of this.pluginListeners) {
        entry.active = false;
      }
      this.pluginListeners.clear();

      await this.runDisposersLifo(this.loadedDisposers);
      try {
        await this.fileOpener.close?.();
      } catch (closeError) {
        this.reportError("attachments:close", closeError);
      }

      this.setStatus("disposed");
      this.eventsClosed = true;

      for (const sub of this.subscribers.values()) {
        sub.active = false;
      }
      this.subscribers.clear();
    };

    this.stopPromise = Promise.resolve().then(runStop);
    this.setStatus("stopping");
    if (this.startPromise) {
      this.revokePluginWriteApis();
      this.startController?.abort();
    }
    this.cancelAllQueuedTasks("cancelled", "SessionHost is stopping.");
    this.rejectAllPendingApprovals("SessionHost is stopping.");
    this.activeTaskController?.abort();
    for (const cmdController of this.activeCommandControllers) {
      cmdController.abort();
    }
    return this.stopPromise;
  }

  private cancelAllQueuedTasks(turnOutcome: TurnOutcome, reason: string): void {
    while (this.taskQueue.length > 0) {
      const task = this.taskQueue.shift();
      if (!task) continue;
      if (task.kind === "turn") {
        this.finishTurnOnce(task, turnOutcome, turnOutcome === "failed" ? reason : undefined);
      } else if (!task.settled) {
        task.settled = true;
        task.reject(new Error(reason));
      }
    }
  }

  private finishTurnOnce(task: QueuedTurnTask, outcome: TurnOutcome, error?: string): void {
    if (task.finished) return;
    task.finished = true;
    this.emitEvent({
      type: "turn_finished",
      turnId: task.turnId,
      channel: task.channel,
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
        if (this.taskQueue.length > 0 && this.status === "ready" && !this.stopRequested) {
          this.ensureDrainScheduled();
        }
      });
  }

  private async drainQueue(): Promise<void> {
    while (this.taskQueue.length > 0) {
      if (this.stopRequested || this.status === "recovery_required" || this.status === "disposed") {
        break;
      }
      const next = this.taskQueue.shift();
      if (!next) continue;
      if (next.kind === "turn") {
        await this.executeTurnTask(next);
      } else {
        await this.executeCompactTask(next);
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
    this.activeTaskController = controller;
    this.setStatus("compacting");

    try {
      if (!this.frozenPrefix) {
        throw new Error("SessionHost prefix is not initialized.");
      }
      const probe = assemblePrompt(this.frozenPrefix, []);
      const result = await relieveContextPressure({
        store: this.store,
        provider: this.config.provider,
        system: probe.system,
        tools: probe.tools,
        lastActualInputTokens: this.lastActualInputTokens,
        config: this.config.contextPressure,
        signal: controller.signal,
        mode: "manual",
      });

      if (isEffectiveRelief(result)) {
        this.lastActualInputTokens = 0;
        this.emitEvent({ type: "context_relieved", result });
        if (result.action === "compacted" && this.pendingPrefixRefresh !== null) {
          if (controller.signal.aborted) {
            this.boundaryPrefixRefreshPending = true;
          } else {
            try {
              await this.refreshPrefix(controller.signal);
            } catch (refreshError) {
              this.boundaryPrefixRefreshPending = true;
              if (!isAbortError(refreshError)) {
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
      this.activeTaskController = null;
      if (this.status === "compacting" && !this.stopRequested) {
        this.setStatus("ready");
      }
    }
  }

  private async executeTurnTask(task: QueuedTurnTask): Promise<void> {
    if (task.finished) return;
    const controller = new AbortController();
    this.activeTaskController = controller;
    this.activeTurnId = task.turnId;
    this.activeTurnWriteFailed = false;
    this.activeTurnWriteFailureMessage = null;

    this.setStatus("running");
    this.emitEvent({
      type: "turn_started",
      turnId: task.turnId,
      channel: task.channel,
      ...(task.correlationMeta !== undefined ? { correlationMeta: task.correlationMeta } : {}),
    });

    const trusted = this.isTrustedChannel(task.channel);
    let outcome: TurnOutcome = "completed";
    let errorMessage: string | undefined;
    let userMessageDate = formatIsoDate(this.now());
    const loopState: { turnEndReached: boolean; abortedReason: string | null } = {
      turnEndReached: false,
      abortedReason: null,
    };
    let wroteCheckpointOnAbort = false;

    try {
      const expandCtx: ExpandCommandContext = {
        signal: controller.signal,
        channel: task.channel,
        trustedChannel: trusted,
        getState: () => this.getState(),
        getMetrics: () => this.getMetrics(),
        listCommands: () => this.listCommands(),
      };

      const expanded = await expandInlineCommands(task.text, this.commands, expandCtx);
      if (controller.signal.aborted) {
        outcome = "aborted";
        return;
      }

      const mergedAttachments: UserAttachment[] = [...task.attachments, ...expanded.attachments];
      const normalizedAttachments = await normalizeAttachments(mergedAttachments, {
        workspaceDir: this.config.workspaceDir,
        sessionDir: this.sessionDir,
        blobDir: this.blobDir,
        pathPolicy: this.config.pathPolicy ?? {},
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
        signal: controller.signal,
      });

      if (controller.signal.aborted) {
        outcome = "aborted";
        return;
      }

      if (
        this.pendingPrefixRefresh === "next_turn" ||
        (this.boundaryPrefixRefreshPending && this.pendingPrefixRefresh !== null)
      ) {
        try {
          await this.refreshPrefix(controller.signal);
        } catch (refreshError) {
          if (isAbortError(refreshError) || controller.signal.aborted) {
            outcome = "aborted";
            return;
          }
          this.reportError("prefix:refresh", refreshError);
        }
      }

      if (controller.signal.aborted) {
        outcome = "aborted";
        return;
      }

      const combinedContent =
        normalizedAttachments.textBlocks.length > 0
          ? `${normalizedAttachments.textBlocks.join("\n\n")}\n\n${expanded.text}`.trim()
          : expanded.text;

      const userTurnNow = this.now();
      userMessageDate = formatIsoDate(userTurnNow);
      const injectCrossDayMeta = userMessageDate !== this.lastDeliveredDate;

      let writtenUserEvent: SessionEvent;
      try {
        writtenUserEvent = await this.store.append({
          type: "user_message",
          content: combinedContent,
          channel: task.channel,
          ...(injectCrossDayMeta ? { turnMetaLines: [`current_date: ${userMessageDate}`] } : {}),
          ...(normalizedAttachments.images.length > 0
            ? { images: normalizedAttachments.images }
            : {}),
          ...(normalizedAttachments.attachedPaths.length > 0
            ? { attachedPaths: normalizedAttachments.attachedPaths }
            : {}),
        });
      } catch (writeError) {
        this.activeTurnWriteFailed = true;
        const detail = writeError instanceof Error ? writeError.message : String(writeError);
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

      const userTsDate = new Date(writtenUserEvent.ts);
      if (!Number.isNaN(userTsDate.getTime())) {
        userMessageDate = formatIsoDate(userTsDate);
      }

      const turnExecuteTool = this.bridge.createTurnExecuteTool(
        task.turnPolicySnapshot,
        this.createTurnApprovalHandler(task.turnId, task.channel),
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

      const getContext = this.bridge.wrapGetContext(async () => {
        if (this.activeTurnWriteFailed || this.status === "recovery_required") {
          throw new Error(
            this.activeTurnWriteFailureMessage ?? "SessionHost is in recovery_required state.",
          );
        }
        if (!this.frozenPrefix) {
          throw new Error("SessionHost prefix is not initialized.");
        }

        const triggerTokens = computePressureBudgets(this.config.contextPressure).triggerTokens;
        if (this.lastActualInputTokens >= triggerTokens) {
          const probe = assemblePrompt(this.frozenPrefix, []);
          this.setStatus("compacting");
          try {
            const relief = await relieveContextPressure({
              store: this.store,
              provider: this.config.provider,
              system: probe.system,
              tools: probe.tools,
              lastActualInputTokens: this.lastActualInputTokens,
              config: this.config.contextPressure,
              signal: controller.signal,
              mode: "auto",
            });
            if (isEffectiveRelief(relief)) {
              this.lastActualInputTokens = 0;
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
                  if (!isAbortError(refreshError)) {
                    this.reportError("prefix:refresh", refreshError);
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
            if (isAbortError(reliefError) || controller.signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            this.reportError("context:relief", reliefError);
          } finally {
            if (this.status === "compacting" && !this.stopRequested) {
              this.setStatus("running");
            }
          }
        }

        const events = await this.store.loadAll();
        const nextHeader: RequestHeaderSnapshot = {
          model: this.config.provider.modelId,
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

        const projected = await projectToLlmMessagesWithImages(
          events,
          this.sessionDir,
          this.config.maxImageBytes,
        );
        return assemblePrompt(this.frozenPrefix, projected);
      });

      await runAgentLoop({
        provider: this.config.provider,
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
            this.lastDeliveredDate = userMessageDate;
          } catch (writeError) {
            this.activeTurnWriteFailed = true;
            const detail = writeError instanceof Error ? writeError.message : String(writeError);
            this.activeTurnWriteFailureMessage = `Failed to append turn: ${detail}`;
            this.enterRecoveryRequired(this.activeTurnWriteFailureMessage);
            throw writeError;
          }
        },
        guard: this.config.loopGuard,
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
      if (!this.activeTurnWriteFailed && (isAbortError(error) || controller.signal.aborted)) {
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
      this.rejectAllPendingApprovals("Turn ended.");
      this.activeTaskController = null;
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
      this.finishTurnOnce(task, outcome, errorMessage);
    }
  }

  sendMessage(input: SendMessageInput): Promise<SendMessageReceipt> {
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

    let safeCorrelationMeta: JsonObject | undefined;
    if (input.correlationMeta !== undefined) {
      try {
        safeCorrelationMeta = cloneAndFreezeJsonObject(input.correlationMeta, "correlationMeta");
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }

    const turnId = crypto.randomUUID();
    const channel = input.channel?.trim() || "cli";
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
      attachments: cloneAttachments(input.attachments),
      correlationMeta: safeCorrelationMeta,
      channel,
      turnPolicySnapshot: cloneTurnPolicy(input.turnPolicy),
      finished: false,
    };

    let interruptedTurnId: string | undefined;
    if (deliveryMode === "interrupt" && isBusy) {
      if (this.activeTurnId !== null) {
        interruptedTurnId = this.activeTurnId;
      }
      this.taskQueue.unshift(task);
      this.abort();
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

  abort(): void {
    this.rejectAllPendingApprovals("Turn aborted by user.");
    this.activeTaskController?.abort();
  }

  compact(): Promise<PressureReliefResult> {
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
        resolve,
        reject,
        settled: false,
      });
      this.ensureDrainScheduled();
    });
  }

  listCommands(): readonly CommandMeta[] {
    return this.commands.list();
  }

  async runCommand(
    rawName: string,
    rawArgs = "",
    options?: RunCommandOptions,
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
    const trusted = this.isTrustedChannel(channel);
    const def = this.commands.get(name);

    if (!def) {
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

    const cmdController = new AbortController();
    this.activeCommandControllers.add(cmdController);

    const assertCommandActive = (): void => {
      if (
        cmdController.signal.aborted ||
        this.stopRequested ||
        this.status === "stopping" ||
        this.status === "disposed" ||
        this.status === "recovery_required"
      ) {
        throw new Error(`Command "/${name}" aborted because SessionHost is "${this.status}".`);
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
            getState: () => this.getState(),
            getMetrics: () => this.getMetrics(),
            listCommands: () => this.listCommands(),
            setPermissionMode: (mode) => {
              assertCommandActive();
              this.setPermissionMode(mode, channel);
            },
            compact: () => {
              assertCommandActive();
              return this.compact();
            },
          };
          const outcome = await def.execute(rawArgs, ctx);
          return { ok: outcome.ok, output: outcome.output };
        }
        const ctx: ExpandCommandContext = {
          signal: cmdController.signal,
          channel,
          trustedChannel: trusted,
          getState: () => this.getState(),
          getMetrics: () => this.getMetrics(),
          listCommands: () => this.listCommands(),
        };
        const outcome = await def.execute(rawArgs, ctx);
        assertCommandActive();
        const receipt = await this.sendMessage({
          text: outcome.expandedText,
          ...(outcome.attachments ? { attachments: outcome.attachments } : {}),
          channel,
        });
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

    this.activeCommandPromises.add(execPromise);
    let result: CommandResult;
    try {
      result = await execPromise;
    } finally {
      this.activeCommandPromises.delete(execPromise);
      this.activeCommandControllers.delete(cmdController);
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
    if (!this.isTrustedChannel(channel)) {
      throw new Error(`Channel "${channel}" is not allowed to list host files.`);
    }
    const events = await this.store.loadFullHistory();
    return extractRecentFiles(events, this.config.pathPolicy ?? {}, query, limit);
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
      modelId: this.config.provider.modelId,
      pendingApprovals: [...this.pendingApprovals.values()].map((entry) => entry.view),
      tools: this.tools.getSchemas(),
      commands: this.commands.list(),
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
    if (!this.isTrustedChannel(channel)) {
      throw new Error(`Channel "${channel}" is not allowed to change permission mode.`);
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
  readonly builtinTools?: Omit<BuiltinToolsOptions, "pathPolicy">;
}

export function createDefaultSessionHost(config: DefaultSessionHostConfig): SessionHost {
  const sessionDir = path.resolve(config.sessionDir);
  const offloadDir = path.join(sessionDir, "offload");
  const mergedPlugins: HostPlugin[] = [
    createBuiltinToolsPlugin({
      ...(config.builtinTools ?? {}),
      ...(config.pathPolicy ? { pathPolicy: config.pathPolicy } : {}),
    }),
    createContextEnginePlugin({
      truncation: {
        ...(config.truncation ?? {}),
        offloadDir,
      },
    }),
    ...(config.plugins ?? []),
  ];

  return createSessionHost({
    ...config,
    plugins: mergedPlugins,
  });
}
