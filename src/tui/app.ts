import type { CliRenderer } from "@opentui/core";
import type { SessionHost } from "../host/types.ts";
import type { HerdrPluginHandle } from "../plugins/herdr/types.ts";
import type { McpPluginHandle } from "../plugins/mcp/plugin.ts";
import type { MindPluginHandle } from "../plugins/mind/types.ts";
import type { SchedulerHandle, SchedulerRuleView } from "../plugins/scheduler/types.ts";
import { TuiController } from "./control/controller.ts";
import type { TuiThemeId } from "./design/tokens.ts";
import {
  createFileHistoryStore,
  createFilePreferencesStore,
  createSystemTuiClock,
} from "./platform/storage.ts";
import { createWindowsTuiPlatform } from "./platform/windows.ts";
import type {
  HerdrPort,
  McpPort,
  MindOverviewSnapshot,
  MindPort,
  PluginControlPort,
  SchedulerPort,
  SchedulerRuleSummary,
  TuiClock,
  TuiHistoryStore,
  TuiPlatform,
  TuiPortRegistry,
  TuiPreferencesStore,
} from "./ports/types.ts";

export function bindMindPort(
  getHandle: () => MindPluginHandle | null,
  onTogglePersisted?: (
    key: "injectSoul" | "injectMemory" | "autoDaydream" | "indexExternalSessions",
    value: boolean,
  ) => Promise<void> | void,
): MindPort | null {
  const handle = getHandle();
  if (!handle) return null;
  const toOverview = async (): Promise<MindOverviewSnapshot> => {
    const s = await handle.getStatus();
    return {
      injectSoul: s.toggles.injectSoul,
      injectMemory: s.toggles.injectMemory,
      autoDaydream: s.toggles.autoDaydream,
      indexExternalSessions: s.toggles.indexExternalSessions,
      topicCount: s.topicCount,
      maxTopics: s.maxTopics,
      totalDocuments: s.historyStats.totalDocuments,
      sessionDocuments: s.historyStats.sessionDocuments,
      externalDocuments: s.historyStats.externalDocuments,
      externalByAgent: s.historyStats.externalByAgent ?? {},
    };
  };
  return {
    getOverview: toOverview,
    async setToggle(key, value) {
      handle.setToggles({ [key]: value });
      if (onTogglePersisted) {
        await onTogglePersisted(key, value);
      }
      return toOverview();
    },
    async syncNow(signal) {
      const outcome = await handle.syncNow(signal);
      return {
        processedBatches: outcome.processedBatches,
        appliedOps: outcome.appliedOps,
        skippedDuplicates: outcome.skippedDuplicates,
        ...(outcome.externalSync
          ? { externalIndexed: outcome.externalSync.indexedSessions }
          : {}),
      };
    },
    listDocuments: () => handle.listDocuments(),
    readDocument: (docId) => handle.readDocument(docId),
    saveDocument: (input) => handle.saveDocument(input),
  };
}

export function bindMcpPort(
  getHandle: () => McpPluginHandle | null,
  onPersistServerEnabled?: (serverId: string, enabled: boolean) => Promise<void> | void,
): McpPort | null {
  const handle = getHandle();
  const manager = handle?.getManager() ?? null;
  if (!manager) return null;
  const mapServer = (v: ReturnType<typeof manager.listServers>[number]) => ({
    id: v.id,
    transport: v.transport,
    enabled: v.enabled,
    status: v.status,
    toolCount: v.toolCount,
    ...(v.lastError ? { lastError: v.lastError } : {}),
  });
  return {
    listServers: () => manager.listServers().map(mapServer),
    async login(serverId, signal) {
      return mapServer(await manager.loginServer(serverId, signal));
    },
    async logout(serverId) {
      return mapServer(await manager.logoutServer(serverId));
    },
    async reconnect(serverId, signal) {
      return mapServer(await manager.reconnectServer(serverId, signal));
    },
    async setConnected(serverId, enabled, signal) {
      const view = await manager.setServerEnabled(serverId, enabled, signal);
      if (onPersistServerEnabled) {
        await onPersistServerEnabled(serverId, enabled);
      }
      return mapServer(view);
    },
  };
}

export function bindHerdrPort(getHandle: () => HerdrPluginHandle | null): HerdrPort | null {
  const handle = getHandle();
  if (!handle) return null;
  return {
    getOverview() {
      const snap = handle.getSnapshot();
      const localMachineName = snap.connected
        ? (snap.localMachineName ?? snap.coreName ?? "local")
        : undefined;
      const remoteMachines = snap.machines
        .filter(
          (m) =>
            !m.isLocal &&
            m.name !== "local" &&
            (localMachineName === undefined || m.name !== localMachineName) &&
            (snap.coreId === undefined || m.coreId !== snap.coreId),
        )
        .map((m) => ({
          name: m.name,
          connected: m.state === "connected",
          isLocal: false,
        }));
      const machines = snap.connected
        ? [{ name: localMachineName!, connected: true, isLocal: true }, ...remoteMachines]
        : remoteMachines;

      const activeSpaceByTerminal = new Map<
        string,
        { readonly spaceId: string; readonly spaceName?: string; readonly tabName?: string }
      >();
      const spaces = snap.spaces.map((space) => ({
        id: space.id,
        localId: space.localId,
        machine: space.machine,
        ...(space.name ? { name: space.name } : {}),
        ...(space.folder ? { folder: space.folder } : {}),
        tabs: space.tabs.map((tab) => {
          const terminalAddresses =
            tab.terminalAddresses && tab.terminalAddresses.length > 0
              ? [...tab.terminalAddresses]
              : tab.terminalAddress
                ? [tab.terminalAddress]
                : [];
          for (const addr of terminalAddresses) {
            if (!activeSpaceByTerminal.has(addr)) {
              activeSpaceByTerminal.set(addr, {
                spaceId: space.id,
                ...(space.name ? { spaceName: space.name } : {}),
                ...(tab.title ? { tabName: tab.title } : {}),
              });
            }
          }
          const firstAddress = terminalAddresses[0];
          return {
            id: tab.id,
            ...(tab.title ? { name: tab.title } : {}),
            ...(firstAddress ? { terminalAddress: firstAddress } : {}),
            terminalAddresses,
          };
        }),
      }));

      return {
        connected: snap.connected,
        ...(localMachineName ? { localMachineName } : {}),
        machines,
        spaces,
        terminals: snap.terminals
          .filter((t) => t.state === "live")
          .map((t) => {
            const activeSpace = activeSpaceByTerminal.get(t.address);
            const inActiveSpace = t.inActiveSpace ?? activeSpace !== undefined;
            const spaceId = inActiveSpace ? (activeSpace?.spaceId ?? t.spaceId) : t.spaceId;
            const spaceName = inActiveSpace ? (t.spaceName ?? activeSpace?.spaceName) : undefined;
            const tabName = inActiveSpace ? (t.tabName ?? activeSpace?.tabName) : undefined;
            return {
              address: t.address,
              terminalInstanceId: t.terminalInstanceId,
              machine: t.machine,
              ...(spaceId ? { spaceId } : {}),
              ...(spaceName ? { spaceName } : {}),
              ...(tabName ? { tabName } : {}),
              inActiveSpace,
              name: t.name ?? t.title ?? t.address,
              ...(t.agent ? { agent: t.agent } : {}),
              status: t.status ?? t.state,
              state: t.state,
              turn: t.turn,
              managedByCurrentSession: t.managedByCurrentSession,
              chatTranscriptSupported: t.chatTranscriptSupported,
            };
          }),
      };
    },
    async readChat(target, options, signal) {
      const chat = await handle.readAgentChat(target, options, signal);
      return {
        address: chat.address,
        terminalInstanceId: chat.terminalInstanceId,
        ...(chat.sessionId ? { sessionId: chat.sessionId } : {}),
        ...(chat.fileGeneration ? { fileGeneration: chat.fileGeneration } : {}),
        ...(chat.generationChanged ? { generationChanged: true } : {}),
        available: chat.available,
        ...(chat.reason ? { reason: chat.reason } : {}),
        messages: chat.messages.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          ...(m.attachmentLabels && m.attachmentLabels.length > 0
            ? { attachmentLabels: [...m.attachmentLabels] }
            : {}),
          ...(m.thinking ? { thinking: m.thinking } : {}),
          toolCalls: (m.toolCalls ?? []).map((tc) => ({
            name: tc.name,
            ...(tc.summary ? { summary: tc.summary } : {}),
            ...(tc.resultSummary ? { resultSummary: tc.resultSummary } : {}),
            ...(tc.isError !== undefined ? { isError: tc.isError } : {}),
          })),
        })),
        hasMore: chat.hasMore,
        ...(chat.startIndex !== undefined ? { startIndex: chat.startIndex } : {}),
      };
    },
    async readBlockedPrompt(target, signal) {
      const view = await handle.readBlockedPrompt(target, signal);
      return {
        address: view.address,
        terminalInstanceId: view.terminalInstanceId,
        turn: view.turn,
        ...(view.foregroundPid !== undefined ? { foregroundPid: view.foregroundPid } : {}),
        ...(view.foregroundProgram ? { foregroundProgram: view.foregroundProgram } : {}),
        blocked: view.blocked,
        text: view.text,
        screenFingerprint: view.screenFingerprint,
        complete: view.complete,
      };
    },
    async putFile(target, input, signal) {
      const res = await handle.putFileToAgent(target, input, signal);
      return { path: res.path, bytes: res.bytes };
    },
    respondBlocked: (target, params, signal) => handle.respondBlocked(target, params, signal),
    async sendMessage(target, text, signal, options) {
      const res = await handle.sendToAgent(
        target,
        text,
        options?.expectedTerminalInstanceId
          ? { expectedTerminalInstanceId: options.expectedTerminalInstanceId }
          : undefined,
        signal,
      );
      return {
        sent: res.sent,
        ...(res.reason ? { reason: res.reason } : {}),
      };
    },
    interrupt: (target, signal, options) => handle.interruptAgent(target, signal, options),
    focus: (target, signal) => handle.focusAgent(target, signal),
    async close(target, signal) {
      await handle.closeAgent(target, signal);
    },
    reconnect: (signal) => handle.reconnect(signal),
  };
}

function summarizeSchedulerRule(view: SchedulerRuleView): SchedulerRuleSummary {
  const r = view.rule;
  let specSummary: string;
  if (r.kind === "schedule") {
    if (r.schedule.type === "cron") {
      specSummary = `cron ${r.schedule.expression}`;
    } else if (r.schedule.type === "interval") {
      specSummary = `每 ${Math.round(r.schedule.everyMs / 1000)}s`;
    } else {
      specSummary = `定时 ${r.schedule.runAt}`;
    }
  } else {
    specSummary = `${r.trigger.eventSource}:${r.trigger.topic ?? r.trigger.level ?? r.trigger.hostEventType ?? "*"}`;
  }
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    enabled: r.enabled,
    status: r.status,
    sourceAvailable: view.sourceAvailable,
    action: r.action,
    deliveryMode: r.deliveryMode,
    prompt: r.prompt,
    ...(r.nextRunAt ? { nextRunAt: r.nextRunAt } : {}),
    ...(r.lastRunStatus ? { lastRunStatus: r.lastRunStatus } : {}),
    ...(r.lastError ? { lastError: r.lastError } : {}),
    runCount: r.runCount,
    ...(r.maxRuns !== undefined ? { maxRuns: r.maxRuns } : {}),
    specSummary,
  };
}

export function bindSchedulerPort(getHandle: () => SchedulerHandle | null): SchedulerPort | null {
  const handle = getHandle();
  if (!handle) return null;
  return {
    async listRules() {
      const views = await handle.listRules();
      return views.map(summarizeSchedulerRule);
    },
    async getRule(ruleId) {
      const view = await handle.getRule(ruleId);
      return view ? summarizeSchedulerRule(view) : null;
    },
    async listRunHistory(limit = 10) {
      const runs = await handle.listRunHistory({ limit });
      return runs.map((run) => ({
        ts: run.ts,
        ruleName: run.ruleName,
        status: run.status,
        manual: run.manual,
        ...(run.reason ? { reason: run.reason } : {}),
      }));
    },
    async setEnabled(ruleId, enabled) {
      await handle.setEnabled(ruleId, enabled);
    },
    async triggerNow(ruleId) {
      const run = await handle.triggerNow(ruleId);
      return {
        ts: run.ts,
        ruleName: run.ruleName,
        status: run.status,
        manual: run.manual,
        ...(run.reason ? { reason: run.reason } : {}),
      };
    },
    deleteRule: (ruleId) => handle.deleteRule(ruleId),
    async reloadFromDisk() {
      const views = await handle.reloadFromDisk();
      return views.map(summarizeSchedulerRule);
    },
  };
}

export interface CreateTuiAppOptions {
  readonly renderer: CliRenderer;
  readonly host: SessionHost;
  readonly ports: TuiPortRegistry;
  readonly tuiDataDir: string;
  readonly terminalStdout?: Pick<NodeJS.WriteStream, "isTTY" | "write">;
  readonly reducedMotion?: boolean;
  readonly initialThemeId?: TuiThemeId;
  readonly platform?: TuiPlatform;
  readonly clock?: TuiClock;
  readonly preferencesStore?: TuiPreferencesStore;
  readonly historyStore?: TuiHistoryStore;
  readonly onBeforeStartHost?: () => Promise<void> | void;
  readonly onPrepareExit?: () => Promise<void> | void;
  readonly onExit?: () => Promise<void> | void;
}

export function createTuiPortRegistry(bindings: {
  readonly getMind?: () => MindPort | null;
  readonly getMcp?: () => McpPort | null;
  readonly getHerdr?: () => HerdrPort | null;
  readonly getScheduler?: () => SchedulerPort | null;
  readonly pluginControl?: PluginControlPort | null;
}): TuiPortRegistry {
  return {
    getMind: () => bindings.getMind?.() ?? null,
    getMcp: () => bindings.getMcp?.() ?? null,
    getHerdr: () => bindings.getHerdr?.() ?? null,
    getScheduler: () => bindings.getScheduler?.() ?? null,
    getPluginControl: () => bindings.pluginControl ?? null,
  };
}

export function createTuiApp(options: CreateTuiAppOptions): TuiController {
  return new TuiController({
    renderer: options.renderer,
    host: options.host,
    ports: options.ports,
    platform: options.platform ?? createWindowsTuiPlatform(options.terminalStdout),
    clock: options.clock ?? createSystemTuiClock(),
    useNativeAnimationTick: options.clock === undefined,
    preferencesStore: options.preferencesStore ?? createFilePreferencesStore(options.tuiDataDir),
    historyStore: options.historyStore ?? createFileHistoryStore(options.tuiDataDir),
    ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
    ...(options.initialThemeId ? { initialThemeId: options.initialThemeId } : {}),
    ...(options.onBeforeStartHost ? { onBeforeStartHost: options.onBeforeStartHost } : {}),
    ...(options.onPrepareExit ? { onPrepareExit: options.onPrepareExit } : {}),
    ...(options.onExit ? { onExit: options.onExit } : {}),
  });
}
