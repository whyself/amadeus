import { describe, expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PressureReliefResult } from "../../src/context/compaction.ts";
import { emptyUsage } from "../../src/core/types.ts";
import type {
  ActiveModelSnapshot,
  CommandMeta,
  CommandResult,
  EnqueueTriggerInput,
  HostEvent,
  HostLifecycleStatus,
  HostPlugin,
  HostState,
  HostSubscription,
  ModelSwitchOptions,
  ModelSwitchResult,
  PluginMeta,
  RecentFileCandidate,
  RegisteredPluginEventMeta,
  SendMessageInput,
  SendMessageReceipt,
  SessionHost,
  SubscribeOptions,
  TriggerDeliveryReceipt,
} from "../../src/host/types.ts";
import type { ModelProfileSummary } from "../../src/providers/models-config.ts";
import type { ReasoningEffort } from "../../src/providers/types.ts";
import type { ApprovalResponse, PermissionMode } from "../../src/runtime/types.ts";
import type { SessionEvent, SessionMetrics } from "../../src/session/types.ts";
import { createTuiApp, createTuiPortRegistry } from "../../src/tui/app.ts";
import { createFilePreferencesStore } from "../../src/tui/platform/storage.ts";
import type { TuiClock, TuiHistoryStore, TuiPlatform } from "../../src/tui/ports/types.ts";

class ManualClock implements TuiClock {
  private ms = 10_000;
  now(): number {
    return this.ms;
  }
  setInterval(_fn: () => void, _ms: number): () => void {
    return () => {
      void 0;
    };
  }
  setTimeout(_fn: () => void, _ms: number): () => void {
    return () => {
      void 0;
    };
  }
}

class ModelSwitchingMockHost implements SessionHost {
  status: HostLifecycleStatus = "ready";
  permissionMode: PermissionMode = "default";
  profiles: ModelProfileSummary[] = [
    {
      id: "claude-main",
      label: "Claude Sonnet",
      protocol: "anthropic-messages",
      modelId: "claude-sonnet-4-5",
      endpointDigest: "dig-claude",
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      defaultEffort: "low",
      supportedEfforts: ["off", "low", "high"],
      nativeWebSearch: false,
      apiKeyConfigured: true,
      missingEnvVars: [],
    },
    {
      id: "deepseek-r",
      label: "DeepSeek Reasoner",
      protocol: "openai-completions",
      modelId: "deepseek-reasoner",
      endpointDigest: "dig-ds",
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      defaultEffort: "on",
      supportedEfforts: ["off", "on"],
      nativeWebSearch: false,
      apiKeyConfigured: true,
      missingEnvVars: [],
    },
    {
      id: "gpt5-locked",
      label: "GPT-5 Locked",
      protocol: "openai-responses",
      modelId: "gpt-5",
      endpointDigest: "dig-oai",
      contextWindow: 256_000,
      maxOutputTokens: 16_384,
      defaultEffort: "high",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      nativeWebSearch: true,
      apiKeyConfigured: false,
      missingEnvVars: ["OPENAI_API_KEY"],
    },
  ];
  activeModel: ActiveModelSnapshot = {
    profileId: "claude-main",
    label: "Claude Sonnet",
    modelId: "claude-sonnet-4-5",
    protocol: "anthropic-messages",
    endpointDigest: "dig-claude",
    reasoningEffort: "low",
    supportedEfforts: ["off", "low", "high"],
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    nativeWebSearch: false,
  };
  readonly switchCalls: Array<{ readonly profileId: string; readonly effort?: ReasoningEffort }> = [];
  reloadCalls = 0;

  private readonly listeners = new Set<(event: HostEvent) => void>();

  private emit(event: HostEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  emitForTest(event: HostEvent): void {
    this.emit(event);
  }

  async start(): Promise<void> {
    this.status = "ready";
  }

  async stop(): Promise<void> {
    this.status = "disposed";
  }

  getState(): HostState {
    return {
      sessionId: "main",
      activeSegment: 1,
      activeSegmentFile: "seg-0001.jsonl",
      status: this.status,
      queuedTurns: 0,
      permissionMode: this.permissionMode,
      prefixHash: null,
      pendingPrefixRefresh: null,
      modelId: this.activeModel.modelId,
      activeModel: this.activeModel,
      pendingApprovals: [],
      tools: [],
      commands: this.listCommands(),
      plugins: [],
    };
  }

  async sendMessage(_input: SendMessageInput): Promise<SendMessageReceipt> {
    return { turnId: "t1", queued: false };
  }

  async enqueueTrigger(_input: EnqueueTriggerInput): Promise<TriggerDeliveryReceipt> {
    return { deliveryId: "d1", disposition: "buffered_for_coalesce" };
  }

  cancelPendingTriggers(): number {
    return 0;
  }

  abort(): void {
    void 0;
  }

  async compact(): Promise<PressureReliefResult> {
    return { action: "none" };
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  async runCommand(name: string, rawArgs = ""): Promise<CommandResult> {
    if (name === "effort" && rawArgs.trim()) {
      const res = await this.setReasoningEffort(rawArgs.trim());
      return {
        ok: true,
        output: `Switched reasoning effort to ${res.next.reasoningEffort ?? "default"}.`,
      };
    }
    return { ok: true, output: `ok ${name} ${rawArgs}`.trim() };
  }

  listCommands(): readonly CommandMeta[] {
    return [
      {
        name: "model",
        description: "查看或热切换模型与思考档位",
        usage: "[list | reload | <profile> [effort]]",
        mode: "control",
        source: "host",
      },
      {
        name: "effort",
        description: "查看或热切换当前思考档位",
        usage: "[<level>]",
        mode: "control",
        source: "host",
      },
    ];
  }

  listModels(): readonly ModelProfileSummary[] {
    return this.profiles;
  }

  async switchModel(
    profileId: string,
    effort?: ReasoningEffort,
    _options?: ModelSwitchOptions,
  ): Promise<ModelSwitchResult> {
    const found = this.profiles.find((p) => p.id === profileId);
    if (!found) {
      throw new Error(`Unknown profile "${profileId}".`);
    }
    if (!found.apiKeyConfigured) {
      throw new Error(`Missing env vars: ${found.missingEnvVars.join(", ")}`);
    }
    const nextEffort = effort ?? found.defaultEffort;
    this.switchCalls.push({
      profileId,
      ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
    });
    const prev = this.activeModel;
    const next: ActiveModelSnapshot = {
      profileId: found.id,
      label: found.label,
      modelId: found.modelId,
      protocol: found.protocol,
      endpointDigest: found.endpointDigest,
      ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
      supportedEfforts: found.supportedEfforts,
      contextWindow: found.contextWindow,
      maxOutputTokens: found.maxOutputTokens,
      nativeWebSearch: found.nativeWebSearch,
    };
    this.activeModel = next;
    this.emit({ type: "model_changed", prev, next });
    return { prev, next, changed: true };
  }

  async setReasoningEffort(
    effort: ReasoningEffort,
    options?: ModelSwitchOptions,
  ): Promise<ModelSwitchResult> {
    return this.switchModel(this.activeModel.profileId, effort, options);
  }

  async reloadModels(_options?: ModelSwitchOptions): Promise<readonly ModelProfileSummary[]> {
    this.reloadCalls++;
    this.emit({ type: "models_reloaded", profiles: this.profiles });
    return this.profiles;
  }

  async listRecentFiles(): Promise<readonly RecentFileCandidate[]> {
    return [];
  }

  listPlugins(): readonly PluginMeta[] {
    return [];
  }

  listPluginEvents(): readonly RegisteredPluginEventMeta[] {
    return [];
  }

  async loadPlugin(_plugin: HostPlugin): Promise<void> {
    void 0;
  }

  async unloadPlugin(_name: string): Promise<boolean> {
    return false;
  }

  async setPluginEnabled(_name: string, _enabled: boolean): Promise<boolean> {
    return true;
  }

  async getHistory(): Promise<readonly SessionEvent[]> {
    return [];
  }

  async getFullHistory(): Promise<readonly SessionEvent[]> {
    return [];
  }

  async getMetrics(): Promise<SessionMetrics> {
    return {
      totalUsage: emptyUsage(),
      cacheHitRatio: 0,
      turnCount: 0,
      toolCallCount: 0,
      toolErrorCount: 0,
      hookBlockedCount: 0,
    };
  }

  subscribe(listener: (event: HostEvent) => void, _options?: SubscribeOptions): HostSubscription {
    this.listeners.add(listener);
    return {
      unsubscribe: () => {
        this.listeners.delete(listener);
      },
      resolveApproval: (_id: string, _resp: ApprovalResponse) => false,
    };
  }
}

async function flush(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("TUI 模型与思考档位热切换浮层、底注与偏好串行合并", () => {
  test("底注展示 ▲ amadeus · <模型> · <档位>（无 联网），/model 浮层一键切换并合并保存 preferences.json", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-tui-model-"));
    const testSetup = await createTestRenderer({ width: 110, height: 32 });
    const host = new ModelSwitchingMockHost();
    const preferencesStore = createFilePreferencesStore(tmpDir);
    await preferencesStore.save({ themeId: "cobalt" });

    const historyStore: TuiHistoryStore = {
      load: async () => [],
      save: async () => {
        void 0;
      },
    };
    const platform: TuiPlatform = {
      openUrl: async () => true,
      listWindowsRecentFiles: async () => [],
      listPathCompletions: async () => [],
      extractDroppedPaths: async () => [],
      readClipboard: async () => ({}),
      writeClipboardText: async () => true,
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: tmpDir,
      clock: new ManualClock(),
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();

      const initialFrame = testSetup.captureCharFrame();
      expect(initialFrame).toContain("Claude Sonnet");
      expect(initialFrame).toContain("low");
      expect(initialFrame).not.toContain("联网");

      await testSetup.mockInput.typeText("/model");
      await flush(15);
      testSetup.mockInput.pressEnter();
      await flush(30);
      await testSetup.renderOnce();

      const panelFrame = testSetup.captureCharFrame();
      expect(panelFrame).toContain("模型与思考档位");
      expect(panelFrame).toContain("Claude Sonnet");
      expect(panelFrame).toContain("DeepSeek Reasoner");
      expect(panelFrame).toContain("未配置密钥");

      testSetup.mockInput.pressArrow("down");
      await flush(15);
      await testSetup.renderOnce();
      const dsSelectedFrame = testSetup.captureCharFrame();
      expect(dsSelectedFrame).toContain("on");
      expect(dsSelectedFrame).toContain("off");

      testSetup.mockInput.pressKey("r");
      await flush(25);
      expect(host.reloadCalls).toBe(1);

      testSetup.mockInput.pressArrow("left");
      await flush(15);
      testSetup.mockInput.pressEnter();
      await flush(40);
      await testSetup.renderOnce();

      expect(host.switchCalls).toHaveLength(1);
      expect(host.switchCalls[0]).toEqual({ profileId: "deepseek-r", effort: "off" });

      const afterSwitchFrame = testSetup.captureCharFrame();
      expect(afterSwitchFrame).toContain("DeepSeek Reasoner");
      expect(afterSwitchFrame).toContain("off");

      host.profiles = host.profiles.map((p) =>
        p.id === "deepseek-r"
          ? { ...p, supportedEfforts: ["on"], defaultEffort: "on" }
          : p,
      );
      await app.openOverlay("models");
      await flush(20);
      await testSetup.renderOnce();
      expect(app.getState().overlay?.selectedModelEffort).toBe("on");
      testSetup.mockInput.pressEscape();
      await flush(15);

      await app.dispose();
      const savedPrefs = await preferencesStore.load();
      expect(savedPrefs.themeId).toBe("cobalt");
      expect(savedPrefs.lastModelProfileId).toBe("deepseek-r");
      expect(savedPrefs.lastReasoningEffort).toBe("off");
    } finally {
      testSetup.renderer.destroy();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("切换至更小窗口模型时面板醒目标出预警且切换提示提醒 /compact，压缩后预警消失", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-tui-model-warn-"));
    const testSetup = await createTestRenderer({ width: 110, height: 32 });
    const host = new ModelSwitchingMockHost();
    const preferencesStore = createFilePreferencesStore(tmpDir);
    const historyStore: TuiHistoryStore = {
      load: async () => [],
      save: async () => {
        void 0;
      },
    };
    const platform: TuiPlatform = {
      openUrl: async () => true,
      listWindowsRecentFiles: async () => [],
      listPathCompletions: async () => [],
      extractDroppedPaths: async () => [],
      readClipboard: async () => ({}),
      writeClipboardText: async () => true,
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: tmpDir,
      clock: new ManualClock(),
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      host.emitForTest({
        type: "loop_event",
        turnId: "t-usage",
        channel: "cli",
        event: {
          type: "usage",
          iteration: 1,
          usage: {
            uncachedInputTokens: 20_000,
            cacheReadTokens: 130_000,
            cacheWriteTokens: 0,
            outputTokens: 1_500,
          },
        },
      });
      expect(app.getState().lastInputTokens).toBe(150_000);

      await app.openOverlay("models");
      await flush(20);
      await testSetup.renderOnce();
      const onLargeFrame = testSetup.captureCharFrame();
      expect(onLargeFrame).toContain("⚠ 窗口偏小");
      expect(onLargeFrame).not.toContain("切换后需先 /compact");

      testSetup.mockInput.pressArrow("down");
      await flush(15);
      await testSetup.renderOnce();
      const onSmallFrame = testSetup.captureCharFrame();
      expect(onSmallFrame).toContain("⚠ 当前上下文约 150K");
      expect(onSmallFrame).toContain("切换后需先 /compact");

      testSetup.mockInput.pressEnter();
      await flush(30);
      await testSetup.renderOnce();
      expect(host.switchCalls).toHaveLength(1);
      expect(host.switchCalls[0]?.profileId).toBe("deepseek-r");
      expect(app.getState().overlay).toBeNull();
      expect(app.getState().transientFooterNote).toContain("DeepSeek Reasoner");
      expect(app.getState().transientFooterNote).toContain("/compact");

      host.emitForTest({
        type: "context_relieved",
        result: {
          action: "compacted",
          coveredUpToSeq: 1,
          summaryTokens: 8_000,
          usage: emptyUsage(),
          previousSegment: 1,
          nextSegment: 2,
          nextFile: "seg-0002.jsonl",
        },
      });
      expect(app.getState().lastInputTokens).toBe(8_000);

      await app.openOverlay("models");
      await flush(20);
      await testSetup.renderOnce();
      const afterCompactFrame = testSetup.captureCharFrame();
      expect(afterCompactFrame).not.toContain("⚠ 窗口偏小");
      expect(afterCompactFrame).not.toContain("切换后需先 /compact");

      await app.dispose();
    } finally {
      testSetup.renderer.destroy();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
