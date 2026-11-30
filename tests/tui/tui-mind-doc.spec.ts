import { describe, expect, test } from "bun:test";
import { RGBA, TextareaRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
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
  PendingApprovalView,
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
import type { PermissionMode } from "../../src/runtime/types.ts";
import type { SessionEvent, SessionMetrics } from "../../src/session/types.ts";
import { createTuiApp, createTuiPortRegistry } from "../../src/tui/app.ts";
import { getTuiTheme } from "../../src/tui/design/tokens.ts";
import type { TuiThemeId } from "../../src/tui/design/tokens.ts";
import type {
  HerdrOverviewSnapshot,
  HerdrPort,
  McpPort,
  MindDocumentContentSnapshot,
  MindOverviewSnapshot,
  MindPort,
  PluginControlPort,
  SchedulerPort,
  TuiClock,
  TuiHistoryStore,
  TuiPlatform,
  TuiPreferences,
  TuiPreferencesStore,
} from "../../src/tui/ports/types.ts";

class ManualClock implements TuiClock {
  private currentMs = 10_000;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { readonly fn: () => void; readonly everyMs: number | null; nextAt: number }
  >();

  now(): number {
    return this.currentMs;
  }

  setInterval(fn: () => void, ms: number): () => void {
    const id = this.nextId++;
    this.timers.set(id, { fn, everyMs: ms, nextAt: this.currentMs + ms });
    return () => {
      this.timers.delete(id);
    };
  }

  setTimeout(fn: () => void, ms: number): () => void {
    const id = this.nextId++;
    this.timers.set(id, { fn, everyMs: null, nextAt: this.currentMs + ms });
    return () => {
      this.timers.delete(id);
    };
  }
}

class MockHost implements SessionHost {
  status: HostLifecycleStatus = "created";
  permissionMode: PermissionMode = "default";
  modelId = "claude-sonnet-4";
  queuedTurns = 0;
  pendingApprovals: PendingApprovalView[] = [];
  history: SessionEvent[] = [];
  commands: CommandMeta[] = [];
  plugins: PluginMeta[] = [
    {
      name: "mind",
      enabled: true,
      active: true,
      toolNames: ["mind_write"],
      commandNames: ["mind"],
      prefixProviderCount: 1,
      turnMetaProviderCount: 0,
    },
    {
      name: "herdr",
      enabled: true,
      active: true,
      toolNames: ["herdr_list"],
      commandNames: ["herdr"],
      prefixProviderCount: 1,
      turnMetaProviderCount: 0,
    },
  ];
  private readonly listeners = new Set<(event: HostEvent) => void>();

  emit(event: HostEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  async start(): Promise<void> {
    this.status = "ready";
    this.emit({ type: "state_changed", prev: "starting", next: "ready" });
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
      queuedTurns: this.queuedTurns,
      permissionMode: this.permissionMode,
      prefixHash: null,
      pendingPrefixRefresh: null,
      modelId: this.modelId,
      activeModel: {
        profileId: "default",
        label: this.modelId,
        modelId: this.modelId,
        supportedEfforts: [],
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        nativeWebSearch: false,
      },
      pendingApprovals: [...this.pendingApprovals],
      tools: [],
      commands: [...this.commands],
      plugins: [...this.plugins],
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
    this.status = "ready";
  }

  async compact(): Promise<PressureReliefResult> {
    return { action: "none" };
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  async runCommand(_name: string, _rawArgs = ""): Promise<CommandResult> {
    return { ok: true, output: "ok" };
  }

  listCommands(): readonly CommandMeta[] {
    return this.commands;
  }

  listModels(): readonly ModelProfileSummary[] {
    return [];
  }

  async switchModel(
    profileId: string,
    effort?: ReasoningEffort,
    _options?: ModelSwitchOptions,
  ): Promise<ModelSwitchResult> {
    const prev: ActiveModelSnapshot = this.getState().activeModel;
    const next: ActiveModelSnapshot = {
      ...prev,
      profileId,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    };
    return { prev, next, changed: true };
  }

  async setReasoningEffort(
    effort: ReasoningEffort,
    options?: ModelSwitchOptions,
  ): Promise<ModelSwitchResult> {
    return this.switchModel("default", effort, options);
  }

  async reloadModels(_options?: ModelSwitchOptions): Promise<readonly ModelProfileSummary[]> {
    return [];
  }

  async listRecentFiles(): Promise<readonly RecentFileCandidate[]> {
    return [];
  }

  listPlugins(): readonly PluginMeta[] {
    return this.plugins;
  }

  listPluginEvents(): readonly RegisteredPluginEventMeta[] {
    return [];
  }

  async loadPlugin(_plugin: HostPlugin): Promise<void> {
    return;
  }

  async unloadPlugin(_name: string): Promise<boolean> {
    return false;
  }

  async setPluginEnabled(name: string, enabled: boolean): Promise<boolean> {
    this.plugins = this.plugins.map((p) => (p.name === name ? { ...p, enabled, active: enabled } : p));
    return true;
  }

  async getHistory(): Promise<readonly SessionEvent[]> {
    return this.history;
  }

  async getFullHistory(): Promise<readonly SessionEvent[]> {
    return this.history;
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
    };
  }
}

function makeStores(initialTheme: TuiThemeId = "paper"): {
  readonly preferencesStore: TuiPreferencesStore;
  readonly historyStore: TuiHistoryStore;
} {
  let prefs: TuiPreferences = { themeId: initialTheme };
  let history: readonly string[] = [];
  return {
    preferencesStore: {
      load: async () => prefs,
      save: async (next) => {
        prefs = next;
      },
    },
    historyStore: {
      load: async () => history,
      save: async (entries) => {
        history = entries;
      },
    },
  };
}

function makePlatform(): TuiPlatform {
  return {
    openUrl: async () => true,
    listWindowsRecentFiles: async () => [],
    listPathCompletions: async () => [],
    extractDroppedPaths: async () => [],
    readClipboard: async () => ({}),
    writeClipboardText: async () => true,
  };
}

async function flush(waitMs = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, waitMs));
}

describe("居中浮层精简去噪与 Herdr Space 分组 (#9 / #11 / #55)", () => {
  test("五类居中浮层统一去除行首 ▸ 箭头与通用导航键，移除插件/定时冗余重载，Herdr 本机置首且按 Space 分层", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    const { preferencesStore, historyStore } = makeStores("paper");
    const platform = makePlatform();

    let pluginReloadCalls = 0;
    let schedulerReloadCalls = 0;

    const pluginControl: PluginControlPort = {
      setPluginEnabled: async (name, enabled) => host.setPluginEnabled(name, enabled),
      reloadPlugins: async () => {
        pluginReloadCalls += 1;
        return "reloaded";
      },
    };

    const mcpPort: McpPort = {
      listServers: () => [
        { id: "github", transport: "streamable-http", enabled: true, status: "connected", toolCount: 3 },
      ],
      login: async () => ({
        id: "github",
        transport: "streamable-http",
        enabled: true,
        status: "connected",
        toolCount: 3,
      }),
      logout: async () => ({
        id: "github",
        transport: "streamable-http",
        enabled: true,
        status: "disconnected",
        toolCount: 0,
      }),
      reconnect: async () => ({
        id: "github",
        transport: "streamable-http",
        enabled: true,
        status: "connected",
        toolCount: 3,
      }),
      setConnected: async (_id, enabled) => ({
        id: "github",
        transport: "streamable-http",
        enabled,
        status: enabled ? "connected" : "disabled",
        toolCount: enabled ? 3 : 0,
      }),
    };

    const rawHerdrOverview = {
      connected: true,
      machines: [{ name: "ubuntu24", connected: true }],
      spaces: [
        {
          id: "sp-blog",
          localId: "sp-blog",
          name: "blog",
          machine: "local",
          tabs: [{ id: "tb-1", terminalAddress: "t6q", terminalAddresses: ["t6q"] }],
        },
      ],
      terminals: [
        {
          address: "t5v",
          machine: "local",
          name: "review-mind-17-v2",
          agent: "codex",
          status: "done",
          state: "live",
          turn: 1,
          managedByCurrentSession: false,
          chatTranscriptSupported: true,
          inActiveSpace: false,
        },
        {
          address: "t6q",
          machine: "local",
          spaceId: "sp-blog",
          spaceName: "blog",
          inActiveSpace: true,
          name: "t6q",
          agent: "codex",
          status: "idle",
          state: "live",
          turn: 6,
          managedByCurrentSession: false,
          chatTranscriptSupported: true,
        },
      ],
    };
    const herdrOverview: HerdrOverviewSnapshot = rawHerdrOverview;

    const herdrPort: HerdrPort = {
      getOverview: () => herdrOverview,
      readChat: async () => ({
        address: "t6q",
        available: true,
        messages: [],
        hasMore: false,
      }),
      readBlockedPrompt: async () => ({
        address: "t6q",
        terminalInstanceId: "inst-t6q",
        turn: 6,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      sendMessage: async () => undefined,
      interrupt: async () => undefined,
      focus: async () => ({ focused: true }),
      close: async () => undefined,
      reconnect: async () => true,
    };

    const schedulerPort: SchedulerPort = {
      listRules: async () => [
        {
          id: "r1",
          name: "早报",
          kind: "schedule",
          enabled: true,
          status: "active",
          sourceAvailable: true,
          action: "wake_agent",
          deliveryMode: "wake_alone",
          prompt: "hello",
          runCount: 1,
          specSummary: "cron 0 9 * * *",
        },
      ],
      getRule: async () => null,
      listRunHistory: async () => [],
      setEnabled: async () => undefined,
      triggerNow: async () => ({ ts: "", ruleName: "早报", status: "ok", manual: true }),
      deleteRule: async () => true,
      reloadFromDisk: async () => {
        schedulerReloadCalls += 1;
        return [];
      },
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({
        pluginControl,
        getMcp: () => mcpPort,
        getHerdr: () => herdrPort,
        getScheduler: () => schedulerPort,
      }),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();

      await app.openOverlay("plugins");
      await testSetup.renderOnce();
      const pluginsFrame = testSetup.captureCharFrame();
      expect(pluginsFrame).toContain("Space 启停");
      expect(pluginsFrame).not.toContain("▸");
      expect(pluginsFrame).not.toContain("↑↓ 选择");
      expect(pluginsFrame).not.toContain("Esc 关闭");
      expect(pluginsFrame).not.toContain("R 重载配置");
      testSetup.mockInput.pressKey("r");
      await flush();
      expect(pluginReloadCalls).toBe(0);

      await app.openOverlay("mcp");
      await testSetup.renderOnce();
      const mcpFrame = testSetup.captureCharFrame();
      expect(mcpFrame).not.toContain("▸");
      expect(mcpFrame).not.toContain("↑↓ 选择");
      expect(mcpFrame).not.toContain("Esc 关闭");
      expect(mcpFrame).toContain("L 登录  O 登出  R 重连  Space 连接/断开");

      await app.openOverlay("scheduler");
      await testSetup.renderOnce();
      const schFrame = testSetup.captureCharFrame();
      expect(schFrame).not.toContain("▸");
      expect(schFrame).not.toContain("↑↓ 选择");
      expect(schFrame).not.toContain("Esc 关闭");
      expect(schFrame).not.toContain("R 重载");
      expect(schFrame).toContain("Enter 查看  D 删除");
      testSetup.mockInput.pressKey("r");
      await flush();
      expect(schedulerReloadCalls).toBe(0);

      await app.openOverlay("herdr");
      await testSetup.renderOnce();
      const herdrFrame = testSetup.captureCharFrame();
      expect(herdrFrame).not.toContain("▸");
      expect(herdrFrame).not.toContain("↑↓ 选择");
      expect(herdrFrame).not.toContain("Esc 关闭");
      expect(herdrFrame).not.toContain("按 Enter 进入全屏沉浸式会话流");
      expect(herdrFrame).not.toContain("上方还有");
      expect(herdrFrame).not.toContain("下方还有");
      expect(herdrFrame).toContain("本机 · ubuntu24");
      expect(herdrFrame).toContain("[blog] t6q");
      expect(herdrFrame).not.toContain("后台终端");
      expect(herdrFrame).not.toContain("review-mind-17-v2");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });
});

describe("Mind 记忆与人格文档全屏阅读与原地轻编辑 (#18)", () => {
  test("/mind 文档列表 -> Enter 全屏 Markdown 阅读 -> E 原地轻编辑 -> 未保存二次确认 -> Ctrl+S 保存与失败保稿 -> Esc 无损返回主会话", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 28, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    host.history = [
      {
        id: "ev-1",
        parentId: null,
        seq: 1,
        ts: "2026-11-27T00:00:00.000Z",
        type: "user_message",
        channel: "cli",
        content: "MAIN_CHAT_ANCHOR_BEFORE_MIND_DOC",
      },
    ];
    const { preferencesStore, historyStore } = makeStores("paper");
    const platform = makePlatform();

    const overview: MindOverviewSnapshot = {
      injectSoul: true,
      injectMemory: true,
      autoDaydream: true,
      indexExternalSessions: false,
      topicCount: 1,
      maxTopics: 40,
      totalDocuments: 2,
      sessionDocuments: 2,
      externalDocuments: 0,
      externalByAgent: {},
    };

    let soulContent = [
      "# Amadeus 人格",
      "",
      "保持简洁克制。",
      ...Array.from({ length: 30 }, (_, i) => `- 原则条目 ${i + 1}`),
      "SOUL_BOTTOM_MARKER",
    ].join("\n");
    let soulVersion = "ver-soul-1";
    let failNextSave = true;
    const savedCalls: Array<{
      readonly docId: string;
      readonly content: string;
      readonly expectedVersion?: string;
    }> = [];

    const buildSoulDoc = (): MindDocumentContentSnapshot => ({
      id: "SOUL.md",
      kind: "soul",
      title: "SOUL.md",
      exists: true,
      bytes: Buffer.byteLength(soulContent, "utf8"),
      lines: soulContent.split("\n").length,
      chars: soulContent.length,
      summary: "Amadeus 人格",
      version: soulVersion,
      maxChars: 32_000,
      content: soulContent,
    });

    const mindPort: MindPort = {
      getOverview: async () => overview,
      setToggle: async () => overview,
      syncNow: async () => ({ processedBatches: 0, appliedOps: 0, skippedDuplicates: 0 }),
      listDocuments: async () => [
        buildSoulDoc(),
        {
          id: "MEMORY.md",
          kind: "memory",
          title: "MEMORY.md",
          exists: true,
          bytes: 80,
          lines: 4,
          chars: 40,
          summary: "1 条记忆 · 4/120 行",
          version: "ver-mem-1",
          maxChars: 6_000,
          maxLines: 120,
        },
        {
          id: "topics/work.md",
          kind: "topic",
          title: "work",
          exists: true,
          bytes: 120,
          lines: 6,
          chars: 60,
          summary: "1 条 · 工作约定",
          version: "ver-topic-1",
          maxChars: 16_000,
        },
      ],
      readDocument: async (docId) => {
        if (docId === "SOUL.md") return buildSoulDoc();
        throw new Error(`unexpected doc: ${docId}`);
      },
      saveDocument: async (input) => {
        savedCalls.push(input);
        if (failNextSave) {
          failNextSave = false;
          throw new Error("模拟预算超限校验失败");
        }
        soulContent = input.content;
        soulVersion = "ver-soul-2";
        return {
          document: buildSoulDoc(),
          changed: true,
          memoryIndexSynced: false,
        };
      },
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({ getMind: () => mindPort }),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.mockInput.typeText("主会话未发草稿保留测试");
      await flush();

      await app.openOverlay("mind");
      await testSetup.renderOnce();
      const mindOvFrame = testSetup.captureCharFrame();
      expect(mindOvFrame).not.toContain("▸");
      expect(mindOvFrame).toContain("SOUL.md");
      expect(mindOvFrame).toContain("MEMORY.md");
      expect(mindOvFrame).toContain("topics/work.md");
      expect(mindOvFrame).toContain("Space 切换开关");

      for (let i = 0; i < 4; i++) {
        testSetup.mockInput.pressArrow("down");
        await flush(10);
      }
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("Enter 全屏阅读");

      testSetup.mockInput.pressEnter();
      await flush(40);
      await testSetup.renderOnce();
      const readFrame = testSetup.captureCharFrame();
      expect(app.getState().overlay).toBeNull();
      expect(app.getState().mindDoc?.docId).toBe("SOUL.md");
      expect(app.getState().mindDoc?.mode).toBe("reading");
      expect(readFrame).toContain("Amadeus 人格");
      expect(readFrame).toContain("mind · SOUL.md · E 编辑 · Esc 返回");
      expect(readFrame).not.toContain("▲ mind");
      expect(readFrame).not.toContain("主会话未发草稿保留测试");

      testSetup.mockInput.pressKey("END");
      await flush(25);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("SOUL_BOTTOM_MARKER");

      testSetup.mockInput.pressKey("e");
      await flush(30);
      await testSetup.renderOnce();
      expect(app.getState().mindDoc?.mode).toBe("editing");
      const editStartFrame = testSetup.captureCharFrame();
      expect(editStartFrame).toContain("Ctrl+S 保存");
      expect(editStartFrame).toContain("Esc 返回阅读");

      const mindEditorNode = testSetup.renderer.root.findDescendantById("tui-mind-doc-editor");
      expect(mindEditorNode).toBeInstanceOf(TextareaRenderable);
      if (mindEditorNode instanceof TextareaRenderable) {
        const paperInk = RGBA.fromHex(getTuiTheme("paper").ink);
        const captured = testSetup.captureSpans();
        const sampleLine = captured.lines[Math.trunc(mindEditorNode.y) + 1];
        expect(sampleLine).toBeDefined();
        const editorStartX = Math.trunc(mindEditorNode.x);
        const editorEndX = editorStartX + Math.floor(mindEditorNode.width);
        let col = 0;
        let editorBlankSpan: (typeof captured.lines)[number]["spans"][number] | undefined;
        for (const span of sampleLine?.spans ?? []) {
          const spanEnd = col + span.width;
          if (col >= editorStartX && spanEnd <= editorEndX && span.text.trim().length === 0 && span.width > 0) {
            editorBlankSpan = span;
            break;
          }
          col = spanEnd;
        }
        expect(editorBlankSpan).toBeDefined();
        expect(Math.abs((editorBlankSpan?.fg.r ?? 0) - paperInk.r)).toBeLessThanOrEqual(0.02);
        expect(Math.abs((editorBlankSpan?.fg.g ?? 0) - paperInk.g)).toBeLessThanOrEqual(0.02);
        expect(Math.abs((editorBlankSpan?.fg.b ?? 0) - paperInk.b)).toBeLessThanOrEqual(0.02);
      }

      await testSetup.mockInput.typeText("EDITED_HEADER_");
      await flush(25);
      expect(app.getState().mindDoc?.dirty).toBe(true);

      testSetup.mockInput.pressEscape();
      await flush(25);
      await testSetup.renderOnce();
      expect(app.getState().mindDoc?.mode).toBe("editing");
      expect(app.getState().mindDoc?.discardConfirmArmed).toBe(true);
      const confirmFrame = testSetup.captureCharFrame();
      expect(confirmFrame).toContain("有未保存修改");
      expect(confirmFrame).toContain("再按 Esc 放弃修改并返回阅读");

      testSetup.mockInput.pressEscape();
      await flush(25);
      await testSetup.renderOnce();
      expect(app.getState().mindDoc?.mode).toBe("reading");
      expect(app.getState().mindDoc?.statusMessage).toBe("已放弃修改，回到阅读模式（再按 Esc 返回对话）");
      const discardedFrame = testSetup.captureCharFrame();
      expect(discardedFrame).toContain("已放弃修改，回到阅读模式（再按 Esc 返回对话）");
      expect(savedCalls).toHaveLength(0);

      testSetup.mockInput.pressKey("e");
      await flush(25);
      await testSetup.mockInput.typeText("SAVED_PREFIX_");
      await flush(25);
      testSetup.mockInput.pressKey("s", { ctrl: true });
      await flush(40);
      await testSetup.renderOnce();
      expect(savedCalls).toHaveLength(1);
      expect(savedCalls[0]?.expectedVersion).toBe("ver-soul-1");
      expect(app.getState().mindDoc?.mode).toBe("editing");
      expect(testSetup.captureCharFrame()).toContain("模拟预算超限校验失败");

      testSetup.mockInput.pressKey("s", { ctrl: true });
      await flush(40);
      await testSetup.renderOnce();
      expect(savedCalls).toHaveLength(2);
      expect(app.getState().mindDoc?.mode).toBe("reading");
      expect(app.getState().mindDoc?.version).toBe("ver-soul-2");
      expect(app.getState().mindDoc?.content).toContain("SAVED_PREFIX_");
      testSetup.mockInput.pressKey("HOME");
      await flush(25);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("SAVED_PREFIX_");

      testSetup.mockInput.pressEscape();
      await flush(40);
      await testSetup.renderOnce();
      expect(app.getState().mindDoc).toBeNull();
      const restoredFrame = testSetup.captureCharFrame();
      expect(restoredFrame).toContain("MAIN_CHAT_ANCHOR_BEFORE_MIND_DOC");
      expect(restoredFrame).toContain("主会话未发草稿保留测试");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("Codex 复审回归：保存飞行中冻结输入防丢稿、阅读态运行中 Ctrl+C 中止主会话、进入 Herdr 清除 Mind 视角互斥", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 26, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    let aborted = 0;
    host.abort = () => {
      aborted += 1;
      host.status = "ready";
    };
    const { preferencesStore, historyStore } = makeStores("paper");
    const platform = makePlatform();

    let resolveSave:
      | ((res: {
          readonly document: MindDocumentContentSnapshot;
          readonly changed: boolean;
          readonly memoryIndexSynced: boolean;
        }) => void)
      | null = null;
    const savedBodies: string[] = [];

    const overview: MindOverviewSnapshot = {
      injectSoul: true,
      injectMemory: true,
      autoDaydream: true,
      indexExternalSessions: false,
      topicCount: 0,
      maxTopics: 40,
      totalDocuments: 0,
      sessionDocuments: 0,
      externalDocuments: 0,
      externalByAgent: {},
    };
    let docBody = "INITIAL_BODY";
    const makeDoc = (): MindDocumentContentSnapshot => ({
      id: "SOUL.md",
      kind: "soul",
      title: "SOUL.md",
      exists: true,
      bytes: docBody.length,
      lines: 1,
      chars: docBody.length,
      summary: docBody,
      version: `v-${savedBodies.length + 1}`,
      maxChars: 32_000,
      content: docBody,
    });

    const mindPort: MindPort = {
      getOverview: async () => overview,
      setToggle: async () => overview,
      syncNow: async () => ({ processedBatches: 0, appliedOps: 0, skippedDuplicates: 0 }),
      listDocuments: async () => [makeDoc()],
      readDocument: async () => makeDoc(),
      saveDocument: (input) =>
        new Promise((resolve) => {
          savedBodies.push(input.content);
          docBody = input.content;
          resolveSave = resolve;
        }),
    };

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        machines: [{ name: "local", connected: true }],
        terminals: [
          {
            address: "t-herdr",
            machine: "local",
            name: "codex-live",
            agent: "codex",
            status: "idle",
            state: "live",
            turn: 1,
            managedByCurrentSession: true,
            chatTranscriptSupported: true,
          },
        ],
      }),
      readChat: async () => ({
        address: "t-herdr",
        available: true,
        messages: [],
        hasMore: false,
      }),
      readBlockedPrompt: async () => ({
        address: "t-herdr",
        terminalInstanceId: "inst-h",
        turn: 1,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      sendMessage: async () => undefined,
      interrupt: async () => undefined,
      focus: async () => ({ focused: true }),
      close: async () => undefined,
      reconnect: async () => true,
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({
        getMind: () => mindPort,
        getHerdr: () => herdrPort,
      }),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await app.openOverlay("mind");
      for (let i = 0; i < 4; i++) {
        testSetup.mockInput.pressArrow("down");
        await flush(10);
      }
      testSetup.mockInput.pressEnter();
      await flush(30);
      expect(app.getState().mindDoc?.mode).toBe("reading");

      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      await flush(15);
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flush(20);
      expect(aborted).toBe(1);

      testSetup.mockInput.pressKey("e");
      await flush(20);
      await testSetup.mockInput.typeText("X");
      await flush(20);
      testSetup.mockInput.pressKey("s", { ctrl: true });
      await flush(20);
      expect(app.getState().mindDoc?.saving).toBe(true);

      await testSetup.mockInput.typeText("IGNORED_WHILE_SAVING");
      await flush(20);
      const finishSave = resolveSave as
        | ((res: {
            readonly document: MindDocumentContentSnapshot;
            readonly changed: boolean;
            readonly memoryIndexSynced: boolean;
          }) => void)
        | null;
      finishSave?.({ document: makeDoc(), changed: true, memoryIndexSynced: false });
      await flush(30);
      expect(app.getState().mindDoc?.mode).toBe("reading");
      expect(savedBodies[0]).not.toContain("IGNORED_WHILE_SAVING");

      await app.openOverlay("herdr");
      testSetup.mockInput.pressEnter();
      await flush(40);
      expect(app.getState().herdrSession?.address).toBe("t-herdr");
      expect(app.getState().mindDoc).toBeNull();
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });
});
