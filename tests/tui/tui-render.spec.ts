import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TextareaRenderable, TextAttributes } from "@opentui/core";
import type { KeyEvent } from "@opentui/core";
import { createTestRenderer, KeyCodes, MouseButtons } from "@opentui/core/testing";
import { resolveInitialPermissionMode } from "../../scripts/tui.ts";
import type { PressureReliefResult } from "../../src/context/compaction.ts";
import { emptyUsage } from "../../src/core/types.ts";
import type {
  ActiveModelSnapshot,
  ApprovalRequestView,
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
import type { ApprovalResponse, PermissionMode } from "../../src/runtime/types.ts";
import type { SessionEvent, SessionMetrics } from "../../src/session/types.ts";
import { createTuiApp, createTuiPortRegistry } from "../../src/tui/app.ts";
import { TUI_THEME_IDS } from "../../src/tui/design/tokens.ts";
import type { TuiThemeId } from "../../src/tui/design/tokens.ts";
import { createFilePreferencesStore } from "../../src/tui/platform/storage.ts";
import type {
  HerdrBlockedPromptSnapshot,
  HerdrPort,
  McpPort,
  MindOverviewSnapshot,
  MindPort,
  SchedulerPort,
  TuiClock,
  TuiHistoryStore,
  TuiPlatform,
  TuiPreferences,
  TuiPreferencesStore,
} from "../../src/tui/ports/types.ts";

class ManualTuiClock implements TuiClock {
  private currentMs = 10_000;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { readonly fn: () => void; readonly everyMs: number | null; nextAt: number }
  >();

  now(): number {
    return this.currentMs;
  }

  advance(ms: number): void {
    this.currentMs += ms;
    const due = [...this.timers.entries()].filter(([, t]) => t.nextAt <= this.currentMs);
    for (const [id, timer] of due) {
      if (timer.everyMs === null) {
        this.timers.delete(id);
      } else {
        timer.nextAt = this.currentMs + timer.everyMs;
      }
      timer.fn();
    }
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

class MockSessionHost implements SessionHost {
  status: HostLifecycleStatus = "created";
  permissionMode: PermissionMode = "default";
  modelId = "claude-sonnet-4";
  queuedTurns = 0;
  pendingApprovals: PendingApprovalView[] = [];
  history: SessionEvent[] = [];
  commands: CommandMeta[] = [
    { name: "browser", description: "Control browser", mode: "control", source: "browser", requiresTrustedChannel: true },
  ];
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
      name: "mcp",
      enabled: true,
      active: true,
      toolNames: ["mcp_call_tool"],
      commandNames: ["mcp"],
      prefixProviderCount: 1,
      turnMetaProviderCount: 1,
    },
  ];

  readonly sentMessages: SendMessageInput[] = [];
  readonly ranCommands: Array<{ readonly name: string; readonly rawArgs: string }> = [];
  readonly approvalResponses: Array<{ readonly id: string; readonly response: ApprovalResponse }> = [];
  abortCount = 0;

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

  async sendMessage(input: SendMessageInput): Promise<SendMessageReceipt> {
    this.sentMessages.push(input);
    return {
      turnId: `t-${this.sentMessages.length}`,
      queued: input.deliveryMode !== "interrupt" && this.status === "running",
    };
  }

  async enqueueTrigger(_input: EnqueueTriggerInput): Promise<TriggerDeliveryReceipt> {
    return { deliveryId: "d1", disposition: "buffered_for_coalesce" };
  }

  cancelPendingTriggers(): number {
    return 0;
  }

  abort(): void {
    this.abortCount += 1;
    this.status = "ready";
    this.emit({ type: "state_changed", prev: "running", next: "ready" });
  }

  async compact(): Promise<PressureReliefResult> {
    return { action: "none" };
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  async runCommand(name: string, rawArgs = ""): Promise<CommandResult> {
    this.ranCommands.push({ name, rawArgs });
    const res: CommandResult = { ok: true, output: `executed ${name} ${rawArgs}`.trim() };
    this.emit({ type: "command_result", command: name, channel: "cli", result: res });
    return res;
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

  subscribe(listener: (event: HostEvent) => void, options?: SubscribeOptions): HostSubscription {
    this.listeners.add(listener);
    return {
      unsubscribe: () => {
        this.listeners.delete(listener);
      },
      ...(options?.canApprove
        ? {
            resolveApproval: (approvalId: string, response: ApprovalResponse) => {
              this.approvalResponses.push({ id: approvalId, response });
              const found = this.pendingApprovals.find((a) => a.approvalId === approvalId);
              this.pendingApprovals = this.pendingApprovals.filter((a) => a.approvalId !== approvalId);
              this.emit({
                type: "approval_resolved",
                approvalId,
                turnId: found?.turnId ?? "t1",
                channel: found?.channel ?? "cli",
                decision: response.decision,
                approverId: options.approverId,
                ...(response.decision === "deny" && response.reason ? { reason: response.reason } : {}),
              });
              return true;
            },
          }
        : {}),
    };
  }
}

function createMemoryStores(initialTheme: TuiThemeId = "paper"): {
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

function createMockPlatform(): {
  readonly platform: TuiPlatform;
  readonly openedUrls: string[];
  readonly copiedTexts: string[];
  readonly syncedThemes: Array<{ readonly fg: string; readonly bg: string }>;
  readonly attentionAlerts: Array<{ readonly title: string; readonly body?: string }>;
  resetCount: number;
} {
  const openedUrls: string[] = [];
  const copiedTexts: string[] = [];
  const syncedThemes: Array<{ readonly fg: string; readonly bg: string }> = [];
  const attentionAlerts: Array<{ readonly title: string; readonly body?: string }> = [];
  const state = {
    openedUrls,
    copiedTexts,
    syncedThemes,
    attentionAlerts,
    resetCount: 0,
    platform: {
      openUrl: async (url: string) => {
        openedUrls.push(url);
        return true;
      },
      listWindowsRecentFiles: async () => [],
      listPathCompletions: async () => [],
      extractDroppedPaths: async () => [],
      readClipboard: async () => ({}),
      writeClipboardText: async (text: string) => {
        copiedTexts.push(text);
        return true;
      },
      syncTerminalThemeColors: (fgHex: string, bgHex: string) => {
        syncedThemes.push({ fg: fgHex, bg: bgHex });
      },
      resetTerminalThemeColors: () => {
        state.resetCount += 1;
      },
      notifyTerminalAttention: (params) => {
        attentionAlerts.push(params);
      },
    } satisfies TuiPlatform,
  };
  return state;
}

async function flushMicrotasks(waitMs = 15): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, waitMs));
}

describe("TUI 离线五态渲染与交互闭环 (@opentui/core/testing)", () => {
  test("S1 空会话启动页在三套主题下均可渲染大标、精简底注与终端 OSC 同步复位", async () => {
    for (const themeId of TUI_THEME_IDS) {
      const testSetup = await createTestRenderer({ width: 100, height: 30 });
      const clock = new ManualTuiClock();
      const host = new MockSessionHost();
      const { preferencesStore, historyStore } = createMemoryStores(themeId);
      const mockPlat = createMockPlatform();

      const app = createTuiApp({
        renderer: testSetup.renderer,
        host,
        ports: createTuiPortRegistry({}),
        tuiDataDir: "C:\\unused",
        clock,
        platform: mockPlat.platform,
        preferencesStore,
        historyStore,
      });

      try {
        await app.start();
        await testSetup.renderOnce();
        const bootingFrame = testSetup.captureCharFrame();
        expect(bootingFrame).not.toContain("›");
        expect(bootingFrame).not.toContain("claude-sonnet-4");

        clock.advance(2000);
        await testSetup.renderOnce();
        expect(app.getState().lifecycleStage).toBe("booting");
        expect(testSetup.captureCharFrame()).not.toContain("›");

        clock.advance(1050);
        await testSetup.renderOnce();
        expect(app.getState().lifecycleStage).toBe("ready");
        const frame = testSetup.captureCharFrame();
        expect(frame).toContain("A M A D E U S");
        expect(frame).toContain("amadeus · claude-sonnet-4");
        expect(frame).not.toContain("▲");
        expect(frame).not.toContain("联网");
        expect(frame).toContain("ask");
        expect(frame).not.toContain("确认模式");
        expect(mockPlat.syncedThemes.length).toBeGreaterThanOrEqual(1);
      } finally {
        await app.dispose();
        expect(mockPlat.resetCount).toBe(1);
        testSetup.renderer.destroy();
      }
    }
  });

  test("启动页大标蓝光斜扫动画随帧推进在渲染缓冲区实际移动", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30 });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: false,
    });

    const collectBlueCells = (): string[] => {
      const spans = testSetup.captureSpans();
      const coords: string[] = [];
      for (let y = 0; y < spans.lines.length; y++) {
        const line = spans.lines[y];
        if (!line) continue;
        let x = 0;
        for (const span of line.spans) {
          const isLogoBlock = /[▀▄█]/.test(span.text);
          if (isLogoBlock && span.fg.b > span.fg.r + 0.2) {
            coords.push(`${x},${y}:${span.fg.b.toFixed(2)}`);
          }
          x += span.width;
        }
      }
      return coords;
    };

    try {
      await app.start();
      clock.advance(3050);
      await testSetup.renderOnce();
      const cellsAt0 = collectBlueCells();
      expect(cellsAt0.length).toBe(0);

      clock.advance(700);
      await testSetup.renderOnce();
      const cellsAt700 = collectBlueCells();
      expect(cellsAt700.length).toBeGreaterThan(0);

      clock.advance(700);
      await testSetup.renderOnce();
      const cellsAt1400 = collectBlueCells();
      expect(cellsAt1400.length).toBeGreaterThan(0);
      expect(cellsAt1400).not.toEqual(cellsAt700);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("S2 流式回复与工具单行状态、S3 原位审批与会话放行记忆、S4 排队/取回/插话/中止退回", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30 });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const { platform } = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();

      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      host.emit({ type: "turn_started", turnId: "t1", channel: "cli" });
      host.emit({
        type: "loop_event",
        turnId: "t1",
        channel: "cli",
        event: { type: "reasoning_delta", text: "分析文件结构" },
      });
      clock.advance(50);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("思考中");

      host.emit({
        type: "loop_event",
        turnId: "t1",
        channel: "cli",
        event: { type: "text_delta", text: "好的，结果如下：\n```ts\nconst x = 1;\n```" },
      });
      host.emit({
        type: "loop_event",
        turnId: "t1",
        channel: "cli",
        event: {
          type: "tool_exec_start",
          call: { id: "tc-1", name: "read_file", argumentsJson: '{"path":"a.md"}' },
        },
      });
      host.emit({
        type: "loop_event",
        turnId: "t1",
        channel: "cli",
        event: {
          type: "tool_exec_end",
          callId: "tc-1",
          name: "read_file",
          output: "ok",
          isError: false,
          durationMs: 10,
        },
      });
      host.emit({
        type: "loop_event",
        turnId: "t1",
        channel: "cli",
        event: {
          type: "tool_exec_end",
          callId: "tc-2",
          name: "write_file",
          output: "permission denied",
          isError: true,
          durationMs: 15,
        },
      });
      clock.advance(50);
      await testSetup.renderOnce();
      const s2Frame = testSetup.captureCharFrame();
      expect(s2Frame).not.toContain("思考中");
      expect(s2Frame).toContain("2 tools · read_file, write_file");
      expect(s2Frame).toContain("1 失败");
      expect(s2Frame).not.toContain("permission denied");

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      const s2Expanded = testSetup.captureCharFrame();
      expect(s2Expanded).toContain("path=a.md");
      expect(s2Expanded).toContain("permission denied");

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).not.toContain("permission denied");

      const req1: ApprovalRequestView = {
        callId: "c-ap-1",
        toolName: "write_file",
        argumentsJson: '{"path":"C:\\\\work\\\\out.md"}',
        targetDigest: "d-1",
        args: { path: "C:\\work\\out.md" },
        riskLevel: "local_write",
        concurrencySafe: false,
        reasons: ["路径在默认白名单外"],
        forced: false,
        sessionMemoryAllowed: true,
      };
      host.pendingApprovals.push({
        approvalId: "ap-1",
        turnId: "t1",
        channel: "cli",
        request: req1,
        createdAt: "2026-11-26T00:00:00.000Z",
      });
      host.emit({ type: "approval_requested", approvalId: "ap-1", turnId: "t1", channel: "cli", request: req1 });
      await testSetup.renderOnce();
      const s3Frame = testSetup.captureCharFrame();
      expect(s3Frame).toContain("需要确认");
      expect(s3Frame).toContain("write_file");

      testSetup.mockInput.pressKey("s");
      await flushMicrotasks();
      expect(host.approvalResponses.at(-1)).toEqual({ id: "ap-1", response: { decision: "allow" } });

      host.emit({ type: "approval_requested", approvalId: "ap-2", turnId: "t1", channel: "cli", request: req1 });
      await flushMicrotasks();
      expect(host.approvalResponses.at(-1)).toEqual({ id: "ap-2", response: { decision: "allow" } });

      await testSetup.mockInput.typeText("queued-1");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks();
      expect(app.getState().localQueue).toHaveLength(1);

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks();
      expect(app.getState().localQueue).toHaveLength(0);

      testSetup.mockInput.pressKey("g", { ctrl: true });
      await flushMicrotasks();
      expect(host.sentMessages.at(-1)?.deliveryMode).toBe("interrupt");

      await testSetup.mockInput.typeText("queued-after-abort");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks();
      expect(app.getState().localQueue).toHaveLength(1);

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(120);
      expect(host.abortCount).toBe(1);
      expect(app.getState().localQueue).toHaveLength(0);
      expect(host.sentMessages.at(-1)?.text).toBe("queued-after-abort");
      expect(host.sentMessages.at(-1)?.deliveryMode).toBe("queue");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("S5 居中浮层：MCP 授权引导、Herdr 弹窗原文直显与完整/不完整快照拦截、Scheduler 删除", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30 });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const { platform } = createMockPlatform();

    const respondCalls: Array<{
      readonly target: string;
      readonly keys?: readonly string[];
      readonly text?: string;
      readonly expectedScreenFingerprint: string;
      readonly expectedTerminalInstanceId?: string;
      readonly expectedTurn?: number;
      readonly expectedForegroundPid?: number;
      readonly expectedForegroundProgram?: string;
    }> = [];
    let blockedPromptSnapshot: HerdrBlockedPromptSnapshot = {
      address: "dev-1",
      terminalInstanceId: "inst-1",
      turn: 2,
      foregroundPid: 1001,
      foregroundProgram: "claude",
      blocked: true,
      text: "Allow tool execution: git status? [y/N]",
      screenFingerprint: "fp-1234",
      complete: true,
    };

    const mcpPort: McpPort = {
      listServers: () => [
        { id: "github", transport: "streamable-http", enabled: true, status: "auth_required", toolCount: 0 },
      ],
      login: async () => ({
        id: "github",
        transport: "streamable-http",
        enabled: true,
        status: "connected",
        toolCount: 4,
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
        toolCount: 4,
      }),
      setConnected: async (_id, enabled) => ({
        id: "github",
        transport: "streamable-http",
        enabled,
        status: enabled ? "connected" : "disabled",
        toolCount: enabled ? 4 : 0,
      }),
    };

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        machines: [{ name: "local", connected: true }],
        terminals: [
          {
            address: "dev-1",
            machine: "local",
            name: "claude-dev",
            agent: "claude",
            status: "blocked",
            state: "live",
            turn: 2,
            managedByCurrentSession: true,
            chatTranscriptSupported: true,
          },
        ],
      }),
      readChat: async () => ({
        address: "dev-1",
        available: true,
        messages: [{ id: "m1", role: "assistant", text: "准备执行命令", toolCalls: [] }],
        hasMore: false,
      }),
      readBlockedPrompt: async () => blockedPromptSnapshot,
      respondBlocked: async (target, params) => {
        respondCalls.push({ target, ...params });
        return { responded: true, screenFingerprint: params.expectedScreenFingerprint };
      },
      sendMessage: async () => undefined,
      interrupt: async () => undefined,
      focus: async () => ({ focused: true }),
      close: async () => undefined,
      reconnect: async () => true,
    };

    const deletedRuleIds: string[] = [];
    const schedulerPort: SchedulerPort = {
      listRules: async () => [
        {
          id: "rule-1",
          name: "早报",
          kind: "schedule",
          enabled: true,
          status: "active",
          sourceAvailable: true,
          action: "wake_agent",
          deliveryMode: "wake_alone",
          prompt: "汇总今日待办",
          runCount: 3,
          specSummary: "cron 0 9 * * *",
        },
      ],
      getRule: async () => null,
      listRunHistory: async () => [],
      setEnabled: async () => undefined,
      triggerNow: async () => ({ ts: "", ruleName: "早报", status: "ok", manual: true }),
      deleteRule: async (id) => {
        deletedRuleIds.push(id);
        return true;
      },
      reloadFromDisk: async () => [],
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({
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
      app.pushMcpAuthPrompt({
        serverId: "github",
        verificationUrl: "https://github.com/login/device",
        userCode: "ABCD-1234",
        expiresAtMs: clock.now() + 60_000,
      });
      await app.openOverlay("mcp");
      await testSetup.renderOnce();
      const mcpFrame = testSetup.captureCharFrame();
      expect(mcpFrame).toContain("ABCD-1234");
      expect(mcpFrame).toContain("https://github.com/login/device");

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(120);
      expect(app.getState().overlay).toBeNull();

      await app.openOverlay("herdr");
      await testSetup.renderOnce();
      const selectorFrame = testSetup.captureCharFrame();
      expect(selectorFrame).toContain("claude-dev");
      expect(selectorFrame).toContain("等待确认");

      testSetup.mockInput.pressEnter();
      await flushMicrotasks(40);
      await testSetup.renderOnce();
      const herdrFrame = testSetup.captureCharFrame();
      expect(herdrFrame).toContain("Allow tool execution: git status?");
      expect(herdrFrame).toContain("Y 允许(y)");

      testSetup.mockInput.pressKey("y");
      await flushMicrotasks();
      expect(respondCalls).toHaveLength(1);
      expect(respondCalls[0]).toEqual({
        target: "dev-1",
        keys: ["y", "Enter"],
        expectedScreenFingerprint: "fp-1234",
        expectedTerminalInstanceId: "inst-1",
        expectedTurn: 2,
        expectedForegroundPid: 1001,
        expectedForegroundProgram: "claude",
      });

      blockedPromptSnapshot = { ...blockedPromptSnapshot, complete: false };
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flushMicrotasks(40);
      await testSetup.renderOnce();
      const incompleteFrame = testSetup.captureCharFrame();
      expect(incompleteFrame).toContain("快照不完整");
      testSetup.mockInput.pressKey("y");
      await flushMicrotasks();
      expect(respondCalls).toHaveLength(1);

      blockedPromptSnapshot = {
        address: "dev-1",
        terminalInstanceId: "inst-1",
        turn: 2,
        foregroundPid: 1001,
        foregroundProgram: "claude",
        blocked: true,
        text: Array.from({ length: 35 }, (_, i) => `Line ${i + 1}: confirm operation details`).join("\n"),
        screenFingerprint: "fp-long",
        complete: true,
      };
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flushMicrotasks(40);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("超出当前窗口显示范围");
      testSetup.mockInput.pressKey("y");
      await flushMicrotasks();
      expect(respondCalls).toHaveLength(1);

      blockedPromptSnapshot = {
        address: "dev-1",
        terminalInstanceId: "inst-1",
        turn: 2,
        foregroundPid: 1001,
        foregroundProgram: "claude",
        blocked: true,
        text: "a\tb\tc\td\te\tf\tg\th\tTAB_TAIL_MARKER",
        screenFingerprint: "fp-tabs",
        complete: true,
      };
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flushMicrotasks(40);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("TAB_TAIL_MARKER");

      blockedPromptSnapshot = {
        address: "dev-1",
        terminalInstanceId: "inst-1",
        turn: 2,
        foregroundPid: 1001,
        foregroundProgram: "claude",
        blocked: true,
        text: "Prompt A: confirm? [y/N]",
        screenFingerprint: "fp-A",
        complete: true,
      };
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flushMicrotasks(40);
      testSetup.mockInput.pressKey("b");
      await flushMicrotasks();
      expect(app.getState().focusLayer).toBe("herdr_blocked_reply");
      expect(app.getState().herdrSession?.blockedReplyTarget?.screenFingerprint).toBe("fp-A");

      blockedPromptSnapshot = {
        address: "dev-1",
        terminalInstanceId: "inst-1",
        turn: 2,
        foregroundPid: 1001,
        foregroundProgram: "claude",
        blocked: true,
        text: "Prompt B: delete database? [y/N]",
        screenFingerprint: "fp-B",
        complete: true,
      };
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flushMicrotasks(40);
      expect(app.getState().focusLayer).toBe("herdr_blocked");
      expect(app.getState().herdrSession?.blockedReplyTarget).toBeNull();
      expect(respondCalls).toHaveLength(1);

      testSetup.mockInput.pressKey("b");
      await flushMicrotasks();
      await testSetup.mockInput.typeText("yes");
      testSetup.resize(36, 12);
      await flushMicrotasks();
      testSetup.mockInput.pressEnter();
      await flushMicrotasks();
      expect(respondCalls).toHaveLength(1);
      testSetup.resize(100, 30);
      await flushMicrotasks();

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(120);
      expect(app.getState().herdrSession).toBeNull();

      await app.openOverlay("scheduler");
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("早报");
      testSetup.mockInput.pressKey("d");
      await flushMicrotasks();
      testSetup.mockInput.pressEnter();
      await flushMicrotasks();
      expect(deletedRuleIds).toEqual(["rule-1"]);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("长历史回放（120 条事件）下输入框固定可见、不溢出底注、自动滚到最新消息", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24 });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const events: SessionEvent[] = [];
    for (let i = 1; i <= 118; i++) {
      events.push({
        id: `ev-tool-${i}`,
        parentId: i === 1 ? null : `ev-tool-${i - 1}`,
        seq: i,
        ts: "2026-11-26T00:00:00.000Z",
        type: "tool_result",
        callId: `c-${i}`,
        toolName: i % 2 === 0 ? "search_files" : "list_dir",
        content: "ok",
        isError: false,
        durationMs: 5,
      });
    }
    events.push({
      id: "ev-user-last",
      parentId: "ev-tool-118",
      seq: 119,
      ts: "2026-11-26T00:01:00.000Z",
      type: "user_message",
      channel: "cli",
      content: "最后一条测试问题",
    });
    events.push({
      id: "ev-asst-last",
      parentId: "ev-user-last",
      seq: 120,
      ts: "2026-11-26T00:01:01.000Z",
      type: "assistant_message",
      content: "LATEST_VISIBLE_REPLY_ANCHOR",
      stopReason: "stop",
    });
    host.history = events;

    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const { platform } = createMockPlatform();
    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();
      await testSetup.renderOnce();
      host.emit({ type: "plugin_event", source: "herdr", topic: "status", payload: {} });
      host.emit({ type: "plugin_changed", pluginName: "mind", action: "enabled" });
      await testSetup.renderOnce();
      await testSetup.renderOnce();
      const frame = testSetup.captureCharFrame();
      const lines = frame.split("\n").filter((line) => line.length > 0);
      expect(frame).toContain("LATEST_VISIBLE_REPLY_ANCHOR");
      expect(frame).toContain("最后一条测试问题");
      expect(frame).not.toContain("输入消息…");
      expect(lines[lines.length - 1]).toContain("amadeus · claude-sonnet-4");
      expect(lines[lines.length - 2]).toContain("›");

      host.emit({
        type: "command_result",
        command: "help",
        channel: "cli",
        result: {
          ok: true,
          output: "/help - List commands\n/mode - Toggle mode\n/schedule - Open scheduler\n/theme - Switch theme",
        },
      });
      await testSetup.renderOnce();
      await testSetup.renderOnce();
      const afterHelpFrame = testSetup.captureCharFrame();
      expect(afterHelpFrame).toContain("/help - List commands");
      expect(afterHelpFrame).toContain("/schedule - Open scheduler");
      expect(afterHelpFrame).toContain("/theme - Switch theme");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("Mind 浮层移除 S 快捷键，主对话框 /mind sync 非阻塞后台执行并在消息流原地更新实时进度条", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30 });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const { platform } = createMockPlatform();

    let syncCalls = 0;
    const syncResolvers: Array<() => void> = [];
    const overview: MindOverviewSnapshot = {
      injectSoul: true,
      injectMemory: true,
      autoDaydream: true,
      indexExternalSessions: false,
      topicCount: 2,
      maxTopics: 40,
      totalDocuments: 5,
      sessionDocuments: 5,
      externalDocuments: 0,
      externalByAgent: {},
    };
    const mindPort: MindPort = {
      getOverview: async () => overview,
      setToggle: async () => overview,
      syncNow: () => {
        syncCalls += 1;
        host.emit({
          type: "plugin_event",
          source: "mind",
          topic: "mind.sync_progress",
          payload: {
            syncId: "mind-sync-1",
            mode: "manual",
            phase: "daydream",
            batchIndex: 2,
            totalBatches: 4,
            processedBatches: 1,
            appliedOps: 1,
            skippedDuplicates: 0,
            cursor: "seg1#4",
          },
        });
        return new Promise((resolve) => {
          syncResolvers.push(() => {
            host.emit({
              type: "plugin_event",
              source: "mind",
              topic: "mind.sync_progress",
              payload: {
                syncId: "mind-sync-1",
                mode: "manual",
                phase: "completed",
                processedBatches: 4,
                appliedOps: 2,
                skippedDuplicates: 0,
                cursor: "seg2#18",
              },
            });
            resolve({ processedBatches: 4, appliedOps: 2, skippedDuplicates: 0 });
          });
        });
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
      await app.openOverlay("mind");
      await testSetup.renderOnce();
      const mindOverlayFrame = testSetup.captureCharFrame();
      expect(mindOverlayFrame).toContain("长期记忆 · Mind");
      expect(mindOverlayFrame).not.toContain("S 立即整理与同步");

      testSetup.mockInput.pressKey("s");
      await flushMicrotasks();
      expect(syncCalls).toBe(0);

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(80);
      expect(app.getState().overlay).toBeNull();

      await testSetup.mockInput.typeText("/mind sync");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks();
      expect(syncCalls).toBe(1);

      await testSetup.renderOnce();
      const runningFrame = testSetup.captureCharFrame();
      expect(runningFrame).toContain("记忆整理中");
      expect(runningFrame).toContain("━━━━────────────");
      expect(runningFrame).toContain("2/4 · 0s");
      expect(runningFrame).not.toContain("[██░░]");

      await testSetup.mockInput.typeText("后台整理期间继续发消息");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks();
      expect(host.sentMessages).toHaveLength(1);
      expect(host.sentMessages[0]?.text).toBe("后台整理期间继续发消息");

      host.emit({
        type: "plugin_event",
        source: "mind",
        topic: "mind.sync_progress",
        payload: {
          syncId: "mind-sync-1",
          mode: "manual",
          phase: "external_sync",
          processedBatches: 4,
          appliedOps: 2,
          skippedDuplicates: 0,
          cursor: "seg2#18",
        },
      });
      await testSetup.renderOnce();
      const extFrame = testSetup.captureCharFrame();
      expect(extFrame).toContain("核对外部历史中");
      expect(extFrame).not.toContain("2/4");

      syncResolvers[0]?.();
      await flushMicrotasks();
      await testSetup.renderOnce();
      const doneFrame = testSetup.captureCharFrame();
      expect(doneFrame).toContain("记忆整理完成 · 处理 4 批，应用 2 项变更，游标 seg2#18");
      expect(app.getState().messages.filter((m) => m.kind === "mind_sync")).toHaveLength(1);

      host.emit({
        type: "plugin_event",
        source: "mind",
        topic: "mind.sync_progress",
        payload: {
          syncId: "mind-sync-2",
          mode: "sealed_auto",
          phase: "failed",
          processedBatches: 0,
          appliedOps: 0,
          skippedDuplicates: 0,
          cursor: null,
          error: "网络超时",
        },
      });
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("后台记忆整理失败 · 网络超时");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("选区拖选松手自动复制、Ctrl+C 复制清除选区不清空输入、Esc 清除选区与 /copy 复制最近回复", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.history = [
      {
        id: "ev-a1",
        parentId: null,
        seq: 1,
        ts: "2026-11-27T00:00:00.000Z",
        type: "assistant_message",
        content: "COPY_TARGET_ALPHA_BETA_GAMMA",
        stopReason: "stop",
      },
    ];
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();
      const lines = testSetup.captureCharFrame().split("\n");
      const targetRow = lines.findIndex((line) => line.includes("COPY_TARGET_ALPHA_BETA_GAMMA"));
      expect(targetRow).toBeGreaterThanOrEqual(0);
      const startCol = lines[targetRow]?.indexOf("COPY_TARGET") ?? 2;

      await testSetup.mockInput.typeText("keep-draft");
      await flushMicrotasks();

      await testSetup.mockMouse.drag(startCol, targetRow, startCol + 16, targetRow);
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      expect(mockPlat.copiedTexts.length).toBeGreaterThanOrEqual(1);
      expect(mockPlat.copiedTexts.at(-1)).toContain("COPY_TARGET");
      expect(testSetup.captureCharFrame()).toContain("已复制");
      expect(testSetup.renderer.hasSelection).toBe(false);

      const copiedCountBeforeCtrlC = mockPlat.copiedTexts.length;
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      expect(testSetup.renderer.hasSelection).toBe(false);
      expect(mockPlat.copiedTexts.length).toBe(copiedCountBeforeCtrlC + 1);
      expect(testSetup.captureCharFrame()).toContain("keep-draft");

      await testSetup.mockMouse.drag(startCol, targetRow, startCol + 10, targetRow);
      await flushMicrotasks(20);
      expect(testSetup.renderer.hasSelection).toBe(false);
      testSetup.mockInput.pressEscape();
      await flushMicrotasks(80);
      expect(testSetup.renderer.hasSelection).toBe(false);

      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks();
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).not.toContain("keep-draft");
      await testSetup.mockInput.typeText("/copy");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      expect(mockPlat.copiedTexts.at(-1)).toBe("COPY_TARGET_ALPHA_BETA_GAMMA");
      expect(testSetup.captureCharFrame()).toContain("已复制最近一条回复");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("/help 分组完整展示宿主插件用法与子命令，且支持 /mind 与 /theme 二级参数联想", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.commands = [
      {
        name: "mind",
        description: "管理长期记忆",
        usage: "/mind <status|sync|toggle [soul|memory|daydream|external]>",
        mode: "control",
        source: "mind",
      },
      {
        name: "browser",
        description: "控制本地浏览器",
        usage: "/browser <status|open [url]|headed [url]|headless|tabs|close>",
        mode: "control",
        source: "browser",
      },
    ];
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.mockInput.typeText("/help");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      await testSetup.renderOnce();

      const helpMsg = app.getState().messages.find((m) => m.kind === "notice" && m.source === "help");
      expect(helpMsg?.kind).toBe("notice");
      if (helpMsg?.kind === "notice") {
        expect(helpMsg.body).toContain("界面与对话控制");
        expect(helpMsg.body).toContain("面板与插件指令");
        expect(helpMsg.body).toContain("/mind <status|sync|toggle [soul|memory|daydream|external]>");
        expect(helpMsg.body).toContain("/browser <status|open [url]|headed [url]|headless|tabs|close>");
        expect(helpMsg.body).toContain("/copy");
      }

      await testSetup.mockInput.typeText("/mind ");
      await flushMicrotasks(20);
      expect(app.getState().suggestMode).toBe("slash");
      expect(app.getState().suggestItems.map((i) => i.label)).toEqual(["status", "sync", "toggle"]);

      await testSetup.mockInput.typeText("toggle ");
      await flushMicrotasks(20);
      expect(app.getState().suggestItems.map((i) => i.label)).toEqual([
        "soul",
        "memory",
        "daydream",
        "external",
      ]);

      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks();
      await testSetup.mockInput.typeText("/theme c");
      await flushMicrotasks(20);
      expect(app.getState().suggestItems.map((i) => i.label)).toEqual(["cobalt"]);

      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks();
      await testSetup.mockInput.typeText("/constructor ");
      await flushMicrotasks(20);
      expect(app.getState().suggestItems).toEqual([]);

      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks();
      await testSetup.mockInput.typeText("/mcp ");
      await flushMicrotasks(20);
      expect(app.getState().suggestItems).toEqual([]);

      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks();
      await testSetup.mockInput.typeText("/mode defualt");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      expect(app.getState().permissionMode).toBe("default");
      expect(host.permissionMode).toBe("default");
      expect(
        app.getState().messages.some((m) => m.kind === "error" && m.summary.includes("未知权限模式")),
      ).toBe(true);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("长粘贴排队保原文、退格整体删标签、进行中工具呼吸、点击展开详情、resize 与窄屏底注保护", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: false,
    });

    try {
      await app.start();
      clock.advance(3050);
      await testSetup.renderOnce();
      const longBody = Array.from({ length: 15 }, (_, i) => `LONG_LINE_${i + 1}_$$&`).join("\n");

      await testSetup.mockInput.pasteBracketedText(longBody);
      await flushMicrotasks(30);
      expect(app.getState().foldedPastes).toHaveLength(1);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("[粘贴 15 行]");
      expect(testSetup.captureCharFrame()).not.toContain("LONG_LINE_1_");
      testSetup.mockInput.pressBackspace();
      await flushMicrotasks(30);
      expect(app.getState().foldedPastes).toHaveLength(0);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).not.toContain("[粘贴 15 行]");
      expect(testSetup.captureCharFrame()).not.toContain("LONG_LINE_1_");

      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      host.emit({ type: "turn_started", turnId: "t1", channel: "cli" });
      host.emit({
        type: "loop_event",
        turnId: "t1",
        channel: "cli",
        event: {
          type: "tool_exec_start",
          call: { id: "tc-run", name: "read_file", argumentsJson: "{}" },
        },
      });
      await testSetup.renderOnce();

      const findToolSpinner = (): string | null => {
        const frame = testSetup.captureCharFrame();
        const match = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] tool use · read_file/.exec(frame);
        return match ? match[0] : null;
      };
      const spinA = findToolSpinner();
      clock.advance(180);
      await testSetup.renderOnce();
      const spinB = findToolSpinner();
      expect(spinA).not.toBeNull();
      expect(spinB).not.toBeNull();
      expect(spinB).not.toBe(spinA);

      await testSetup.mockInput.pasteBracketedText(longBody);
      await flushMicrotasks(30);
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      expect(app.getState().localQueue).toHaveLength(1);
      expect(app.getState().localQueue[0]?.foldedPastes).toHaveLength(1);

      host.status = "ready";
      host.emit({ type: "turn_finished", turnId: "t1", channel: "cli", outcome: "completed" });
      host.emit({ type: "state_changed", prev: "running", next: "ready" });
      await flushMicrotasks(50);
      expect(host.sentMessages.at(-1)?.text).toBe(longBody);

      host.emit({
        type: "error",
        message: "FIRST_LINE_ERR\nSECOND_DETAIL_SECRET_LINE",
      });
      await testSetup.renderOnce();
      let errFrame = testSetup.captureCharFrame();
      expect(errFrame).toContain("FIRST_LINE_ERR");
      expect(errFrame).not.toContain("SECOND_DETAIL_SECRET_LINE");
      const errRow = errFrame.split("\n").findIndex((l) => l.includes("FIRST_LINE_ERR"));
      expect(errRow).toBeGreaterThanOrEqual(0);
      await testSetup.mockMouse.click(4, errRow);
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      errFrame = testSetup.captureCharFrame();
      expect(errFrame).toContain("SECOND_DETAIL_SECRET_LINE");

      testSetup.resize(62, 20);
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      const narrowLines = testSetup
        .captureCharFrame()
        .split("\n")
        .filter((line) => line.trim().length > 0);
      const footerLine = narrowLines[narrowLines.length - 1] ?? "";
      expect(footerLine).toContain("ask");

      testSetup.mockInput.pressKey("pageup");
      await flushMicrotasks(30);
      host.emit({
        type: "loop_event",
        turnId: "t1",
        channel: "cli",
        event: { type: "text_delta", text: "UNREAD_TAIL_MESSAGE" },
      });
      clock.advance(50);
      await testSetup.renderOnce();
      const unreadLines = testSetup.captureCharFrame().split("\n");
      const unreadRow = unreadLines.findIndex((l) => l.includes("新消息"));
      if (unreadRow >= 0) {
        await testSetup.mockMouse.click(4, unreadRow);
        await flushMicrotasks(30);
        await testSetup.renderOnce();
        expect(app.getState().scrollPinnedBottom).toBe(true);
        expect(app.getState().hasUnreadBelow).toBe(false);
      }
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("光标跨参数左移刷新联想不应用陈旧候选，路径形文本延迟回退插回原光标位置", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    let resolveProbe: ((paths: readonly string[]) => void) | null = null;
    const mockPlat = createMockPlatform();
    const platform = {
      ...mockPlat.platform,
      extractDroppedPaths: () =>
        new Promise<readonly string[]>((resolve) => {
          resolveProbe = resolve;
        }),
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.mockInput.typeText("/theme pap");
      await flushMicrotasks(30);
      expect(app.getState().suggestMode).toBe("slash");
      expect(app.getState().suggestItems[0]?.label).toBe("paper");

      for (let i = 0; i < 4; i += 1) {
        testSetup.mockInput.pressArrow("left");
      }
      await flushMicrotasks(30);
      expect(app.getState().suggestMode).toBe("slash");
      expect(app.getState().suggestQuery).toBe("theme");
      expect(app.getState().suggestItems[0]?.label).toBe("/theme");

      testSetup.mockInput.pressTab();
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("/theme pap");
      expect(testSetup.captureCharFrame()).not.toContain("/theme paper");

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(20);
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(20);

      await testSetup.mockInput.typeText("AB");
      await flushMicrotasks(20);
      testSetup.mockInput.pressArrow("left");
      await flushMicrotasks(20);

      await testSetup.mockInput.pasteBracketedText("C:\\missing\\demo.txt");
      await flushMicrotasks(20);
      testSetup.mockInput.pressArrow("left");
      await flushMicrotasks(20);

      expect(resolveProbe).not.toBeNull();
      const finishProbe = resolveProbe as ((paths: readonly string[]) => void) | null;
      finishProbe?.([]);
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("AC:\\missing\\demo.txtB");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("有历史会话同样走统一启动粒子仪式（隐藏底注与输入区、逐字显现、任意键跳过）及退出粒子消散并发停机", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.history = [
      {
        id: "h1",
        seq: 1,
        parentId: null,
        ts: "2026-11-27T00:00:00.000Z",
        type: "user_message",
        content: "HISTORICAL_USER_PROMPT",
        channel: "cli",
      },
      {
        id: "h2",
        seq: 2,
        parentId: "h1",
        ts: "2026-11-27T00:00:01.000Z",
        type: "assistant_message",
        content: "HISTORICAL_ASSISTANT_REPLY",
        stopReason: "stop",
      },
    ];
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();
    let preparedExitCount = 0;
    let exitedCount = 0;

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: false,
      onPrepareExit: () => {
        preparedExitCount += 1;
      },
      onExit: () => {
        exitedCount += 1;
      },
    });

    try {
      await app.start();
      expect(app.getState().lifecycleStage).toBe("booting");
      expect(app.getState().hostReady).toBe(true);
      await testSetup.renderOnce();
      const earlyBootFrame = testSetup.captureCharFrame();
      expect(earlyBootFrame).not.toContain("›");
      expect(earlyBootFrame).not.toContain("amadeus · claude-sonnet-4");
      expect(earlyBootFrame).not.toContain("HISTORICAL_ASSISTANT_REPLY");
      expect(earlyBootFrame).not.toContain("A M A D E U S");

      clock.advance(420);
      await testSetup.renderOnce();
      const midBootFrame = testSetup.captureCharFrame();
      expect(midBootFrame).not.toContain("›");
      expect(midBootFrame).not.toContain("HISTORICAL_ASSISTANT_REPLY");

      testSetup.mockInput.pressKey("a");
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(app.getState().lifecycleStage).toBe("ready");
      const readyFrame = testSetup.captureCharFrame();
      expect(readyFrame).toContain("HISTORICAL_ASSISTANT_REPLY");
      expect(readyFrame).toContain("amadeus · claude-sonnet-4");

      await testSetup.mockInput.typeText("/exit");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(app.getState().lifecycleStage).toBe("exiting");
      expect(preparedExitCount).toBe(1);
      const exitFrame = testSetup.captureCharFrame();
      expect(exitFrame).not.toContain("›");
      expect(exitFrame).not.toContain("amadeus · claude-sonnet-4");

      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(30);
      expect(exitedCount).toBe(1);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("未保存主题偏好时先完成深浅探测再发 OSC 10/11，深色终端默认 obsidian", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const mockPlat = createMockPlatform();
    let syncedBeforeDetect = -1;
    const platform: TuiPlatform = {
      ...mockPlat.platform,
      detectTerminalColorScheme: async () => {
        syncedBeforeDetect = mockPlat.syncedThemes.length;
        return "dark";
      },
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore: {
        load: async () => ({ themeId: "paper", hasSavedTheme: false }),
        save: async () => undefined,
      },
      historyStore: {
        load: async () => [],
        save: async () => undefined,
      },
      reducedMotion: true,
    });

    try {
      await app.start();
      expect(syncedBeforeDetect).toBe(0);
      expect(app.getState().themeId).toBe("obsidian");
      expect(mockPlat.syncedThemes.length).toBeGreaterThanOrEqual(1);
      expect(mockPlat.syncedThemes[0]?.bg).toBe("#1A1917");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("定时提醒默认展开高对比卡片、关键事件触发终端桌面通知且支持 /notify off 关闭", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 26, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      host.emit({
        type: "notification",
        notification: {
          source: "scheduler",
          level: "info",
          title: "晨间站会提醒",
          body: "10 分钟后开始站会\n准备昨日进展",
          metadata: { deliveryId: "del-1" },
        },
      });
      host.emit({
        type: "notification",
        notification: {
          source: "scheduler",
          level: "info",
          title: "晨间站会提醒",
          body: "第二条同名投递",
          metadata: { deliveryId: "del-2" },
        },
      });
      await testSetup.renderOnce();
      const frame = testSetup.captureCharFrame();
      expect(frame).toContain("晨间站会提醒");
      expect(frame).toContain("10 分钟后开始站会");
      expect(frame).toContain("准备昨日进展");
      expect(mockPlat.attentionAlerts).toHaveLength(2);
      expect(mockPlat.attentionAlerts[0]?.title).toBe("晨间站会提醒");

      await testSetup.mockInput.typeText("/notify off");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(20);
      expect(app.getState().desktopNotificationsEnabled).toBe(false);

      host.emit({
        type: "notification",
        notification: {
          source: "scheduler",
          level: "info",
          title: "静默测试提醒",
          body: "不应响铃",
          metadata: { deliveryId: "del-3" },
        },
      });
      expect(mockPlat.attentionAlerts).toHaveLength(2);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("鼠标中键快滑消息流平滑滚屏且 Esc 退出；联想弹层去噪无上下统计行和行首箭头且高度恒定", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 26, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    for (let i = 0; i < 40; i++) {
      host.history.push({
        id: `m-${i}`,
        seq: i + 1,
        parentId: i === 0 ? null : `m-${i - 1}`,
        ts: "2026-11-27T00:00:00.000Z",
        type: "assistant_message",
        content: `MESSAGE_LINE_INDEX_${i}`,
        stopReason: "stop",
      });
    }
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();
      const beforeScrollFrame = testSetup.captureCharFrame();
      expect(beforeScrollFrame).toContain("MESSAGE_LINE_INDEX_39");

      await testSetup.mockMouse.click(20, 12, MouseButtons.MIDDLE);
      await flushMicrotasks(20);
      expect(app.getState().autoscroll).not.toBeNull();
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("中键快滑");

      await testSetup.mockMouse.moveTo(20, 4);
      clock.advance(240);
      clock.advance(240);
      await testSetup.renderOnce();
      const afterScrollFrame = testSetup.captureCharFrame();
      expect(afterScrollFrame).not.toBe(beforeScrollFrame);

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(20);
      expect(app.getState().autoscroll).toBeNull();

      await testSetup.mockInput.typeText("/");
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      const sugFrameA = testSetup.captureCharFrame();
      expect(sugFrameA).not.toContain("上方还有");
      expect(sugFrameA).not.toContain("下方还有");
      expect(sugFrameA).not.toContain("▸ /");

      const borderLinesA = sugFrameA.split("\n").filter((l) => l.includes("│")).length;
      for (let i = 0; i < 9; i++) {
        testSetup.mockInput.pressArrow("down");
      }
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      const sugFrameB = testSetup.captureCharFrame();
      expect(sugFrameB).not.toContain("上方还有");
      expect(sugFrameB).not.toContain("下方还有");
      expect(sugFrameB).not.toContain("▸ /");
      const borderLinesB = sugFrameB.split("\n").filter((l) => l.includes("│")).length;
      expect(borderLinesB).toBe(borderLinesA);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("主对话流窗口化按需渲染最近 30 条，滚动或点击顶部入口分批加载更早历史且不跳回底部", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    for (let i = 1; i <= 65; i++) {
      if (i % 2 === 1) {
        host.history.push({
          id: `hist-msg-${i}`,
          seq: i,
          parentId: i === 1 ? null : `hist-msg-${i - 1}`,
          ts: "2026-11-27T00:00:00.000Z",
          type: "user_message",
          content: `HIST_ENTRY_${i}`,
          channel: "cli",
        });
      } else {
        host.history.push({
          id: `hist-msg-${i}`,
          seq: i,
          parentId: `hist-msg-${i - 1}`,
          ts: "2026-11-27T00:00:00.000Z",
          type: "assistant_message",
          content: `HIST_ENTRY_${i}`,
          stopReason: "stop",
        });
      }
    }
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();
      const scrollBox = testSetup.renderer.root.findDescendantById("tui-stream");
      expect(scrollBox).toBeDefined();
      const initialChildren = scrollBox?.getChildren() ?? [];
      expect(initialChildren.length).toBe(31);
      expect(initialChildren[0]?.id).toBe("tui-load-older-box");
      expect(testSetup.captureCharFrame()).toContain("HIST_ENTRY_65");

      await testSetup.mockInput.typeText("/theme cobalt");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect((scrollBox?.getChildren() ?? []).length).toBe(31);

      testSetup.mockInput.pressKey(KeyCodes.HOME, { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      const topFrame = testSetup.captureCharFrame();
      expect(topFrame).toContain("还有 35 条");
      expect(topFrame).toContain("HIST_ENTRY_36");
      expect(topFrame).not.toContain("HIST_ENTRY_1");

      const loadOlderRow = topFrame.split("\n").findIndex((line) => line.includes("还有 35 条"));
      expect(loadOlderRow).toBeGreaterThanOrEqual(0);
      await testSetup.mockMouse.click(4, loadOlderRow);
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      const afterFirstLoadChildren = scrollBox?.getChildren() ?? [];
      expect(afterFirstLoadChildren.length).toBe(61);
      expect(app.getState().scrollPinnedBottom).toBe(false);

      testSetup.mockInput.pressKey(KeyCodes.HOME, { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("还有 5 条");

      testSetup.mockInput.pressKey(KeyCodes.HOME, { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      const allLoadedChildren = scrollBox?.getChildren() ?? [];
      expect(allLoadedChildren.length).toBe(65);
      expect(allLoadedChildren[0]?.id).not.toBe("tui-load-older-box");
      expect(testSetup.renderer.root.findDescendantById("tui-load-older-text")).toBeUndefined();

      testSetup.mockInput.pressKey(KeyCodes.HOME, { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("HIST_ENTRY_1");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("思考行无斜体流光扫字与实时计时过滤孤立标点，空框无灰占位符，裸链接蓝字高亮并可 Ctrl+Click 打开", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 28, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("obsidian");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: false,
    });

    const getSpanAt = (x: number, y: number) => {
      const spans = testSetup.captureSpans();
      const line = spans.lines[y];
      if (!line) return null;
      let col = 0;
      for (const span of line.spans) {
        if (x >= col && x < col + span.width) return span;
        col += span.width;
      }
      return null;
    };

    try {
      await app.start();
      clock.advance(3050);
      await testSetup.renderOnce();

      const emptyFrame = testSetup.captureCharFrame();
      expect(emptyFrame).not.toContain("输入消息…");
      const composerRow = emptyFrame.split("\n").findIndex((l) => l.includes("›"));
      expect(composerRow).toBeGreaterThanOrEqual(0);
      const caretCol = emptyFrame.split("\n")[composerRow]?.indexOf("›") ?? 2;
      const inputCol = caretCol + 2;
      const obsidianEmptyCursorSpan = getSpanAt(inputCol, composerRow);
      expect(obsidianEmptyCursorSpan).not.toBeNull();
      expect(obsidianEmptyCursorSpan!.fg.r).toBeGreaterThan(0.85);
      expect(obsidianEmptyCursorSpan!.fg.g).toBeGreaterThan(0.85);
      expect(obsidianEmptyCursorSpan!.fg.b).toBeGreaterThan(0.8);

      await testSetup.mockInput.typeText("测试");
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      const obsidianTypedSpan = getSpanAt(inputCol, composerRow);
      expect(obsidianTypedSpan).not.toBeNull();
      expect(obsidianTypedSpan!.fg.r).toBeGreaterThan(0.85);
      const obsidianAfterTextCursorSpan = getSpanAt(inputCol + 4, composerRow);
      expect(obsidianAfterTextCursorSpan).not.toBeNull();
      expect(obsidianAfterTextCursorSpan!.fg.r).toBeGreaterThan(0.85);
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(20);

      await testSetup.mockInput.typeText("/theme paper");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).not.toContain("输入消息…");
      const paperEmptyCursorSpan = getSpanAt(inputCol, composerRow);
      expect(paperEmptyCursorSpan).not.toBeNull();
      expect(paperEmptyCursorSpan!.fg.r).toBeLessThan(0.2);
      expect(paperEmptyCursorSpan!.fg.g).toBeLessThan(0.2);
      expect(paperEmptyCursorSpan!.fg.b).toBeLessThan(0.2);

      await testSetup.mockInput.typeText("黑五是什么");
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      const paperTypedSpan = getSpanAt(inputCol, composerRow);
      expect(paperTypedSpan).not.toBeNull();
      expect(paperTypedSpan!.fg.r).toBeLessThan(0.2);
      const paperAfterTextCursorSpan = getSpanAt(inputCol + 10, composerRow);
      expect(paperAfterTextCursorSpan).not.toBeNull();
      expect(paperAfterTextCursorSpan!.fg.r).toBeLessThan(0.2);
      expect(paperAfterTextCursorSpan!.fg.g).toBeLessThan(0.2);
      expect(paperAfterTextCursorSpan!.fg.b).toBeLessThan(0.2);
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(20);

      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      host.emit({ type: "turn_started", turnId: "t-shimmer", channel: "cli" });
      host.emit({
        type: "loop_event",
        turnId: "t-shimmer",
        channel: "cli",
        event: { type: "reasoning_delta", text: "。" },
      });
      await testSetup.renderOnce();
      const thinkingNodeA = testSetup.renderer.root.findDescendantById("tui-thinking-live");
      expect(thinkingNodeA).toBeDefined();
      const thinkFrameA = testSetup.captureCharFrame();
      expect(thinkFrameA).toContain("思考中 · 0s");
      expect(thinkFrameA).not.toContain("思考中 · 。");

      const captureThinkingRowSpans = () => {
        const frameLines = testSetup.captureCharFrame().split("\n");
        const row = frameLines.findIndex((l) => l.includes("思考中"));
        expect(row).toBeGreaterThanOrEqual(0);
        return testSetup.captureSpans().lines[row]?.spans ?? [];
      };
      const spansA = captureThinkingRowSpans();
      expect(spansA.every((s) => (s.attributes & TextAttributes.ITALIC) === 0)).toBe(true);
      const colorsA = spansA
        .filter((s) => /[思考中]/.test(s.text))
        .map((s) => `${s.text}:${s.fg.b.toFixed(2)}`);

      clock.advance(450);
      await testSetup.renderOnce();
      const spansB = captureThinkingRowSpans();
      const colorsB = spansB
        .filter((s) => /[思考中]/.test(s.text))
        .map((s) => `${s.text}:${s.fg.b.toFixed(2)}`);
      expect(colorsB).not.toEqual(colorsA);

      clock.advance(1650);
      host.emit({
        type: "loop_event",
        turnId: "t-shimmer",
        channel: "cli",
        event: { type: "reasoning_delta", text: "整理参考链接" },
      });
      clock.advance(40);
      await testSetup.renderOnce();
      const thinkingNodeB = testSetup.renderer.root.findDescendantById("tui-thinking-live");
      expect(thinkingNodeB).toBe(thinkingNodeA);
      const thinkFrameB = testSetup.captureCharFrame();
      expect(thinkFrameB).toContain("思考中 · 2s · 整理参考链接");

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("│ 思考过程");
      expect(testSetup.renderer.root.findDescendantById("tui-thinking-live-detail")).toBeDefined();
      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.renderer.root.findDescendantById("tui-thinking-live-detail")).toBeUndefined();

      host.emit({
        type: "loop_event",
        turnId: "t-shimmer",
        channel: "cli",
        event: {
          type: "text_delta",
          text: "请参考 apnews.com/article/demo-1、dealy.tw/offer 与 [官方](https://github.com/org)，忽略 `apnews.com/code` 及 src/index.ts。",
        },
      });
      host.emit({ type: "turn_finished", turnId: "t-shimmer", channel: "cli", outcome: "completed" });
      host.emit({ type: "state_changed", prev: "running", next: "ready" });
      clock.advance(60);
      await testSetup.renderOnce();

      const collapsedAfterReply = testSetup.captureCharFrame();
      expect(collapsedAfterReply).not.toContain("思考过程");
      expect(collapsedAfterReply).not.toContain("整理参考链接");

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      const expandedWithThinking = testSetup.captureCharFrame();
      expect(expandedWithThinking).toContain("│ 思考过程");
      expect(expandedWithThinking).toContain("整理参考链接");
      const expandedThinkRow = expandedWithThinking
        .split("\n")
        .findIndex((l) => l.includes("整理参考链接"));
      expect(expandedThinkRow).toBeGreaterThanOrEqual(0);
      const expandedThinkSpans = testSetup.captureSpans().lines[expandedThinkRow]?.spans ?? [];
      expect(expandedThinkSpans.every((s) => (s.attributes & TextAttributes.ITALIC) === 0)).toBe(
        true,
      );

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).not.toContain("│ 思考过程");
      const thinkMsg = app.getState().messages.find((m) => m.kind === "thinking");
      expect(thinkMsg).toBeDefined();
      if (thinkMsg) {
        expect(testSetup.renderer.root.findDescendantById(`${thinkMsg.id}-head`)).toBeUndefined();
      }

      const linkLines = testSetup.captureCharFrame().split("\n");
      const linkRow = linkLines.findIndex((l) => l.includes("apnews.com/article/demo-1"));
      expect(linkRow).toBeGreaterThanOrEqual(0);

      const findSpanForText = (needle: string) => {
        const line = testSetup.captureSpans().lines[linkRow];
        if (!line) return null;
        return line.spans.find((s) => s.text.includes(needle)) ?? null;
      };
      const bareLinkSpan = findSpanForText("apnews.com/article/demo-1");
      expect(bareLinkSpan).not.toBeNull();
      expect(bareLinkSpan!.fg.b).toBeGreaterThan(bareLinkSpan!.fg.r + 0.15);
      expect(bareLinkSpan!.attributes & TextAttributes.UNDERLINE).toBe(TextAttributes.UNDERLINE);

      const mdLinkSpan = findSpanForText("官方");
      expect(mdLinkSpan).not.toBeNull();
      expect(mdLinkSpan!.fg.b).toBeGreaterThan(mdLinkSpan!.fg.r + 0.15);
      expect(mdLinkSpan!.attributes & TextAttributes.UNDERLINE).toBe(TextAttributes.UNDERLINE);

      const fileSpan = findSpanForText("src/index.ts");
      if (fileSpan) {
        expect(fileSpan.attributes & TextAttributes.UNDERLINE).toBe(0);
      }

      const findSpanColForText = (needle: string): number => {
        const line = testSetup.captureSpans().lines[linkRow];
        if (!line) return -1;
        let col = 0;
        for (const s of line.spans) {
          if (s.text.includes(needle)) return col;
          col += s.width;
        }
        return -1;
      };
      const bareCol = findSpanColForText("apnews.com/article/demo-1");
      expect(bareCol).toBeGreaterThanOrEqual(0);
      await testSetup.mockMouse.click(bareCol + 2, linkRow, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(30);
      expect(mockPlat.openedUrls).toContain("https://apnews.com/article/demo-1");

      const mdCol = findSpanColForText("官方");
      expect(mdCol).toBeGreaterThanOrEqual(0);
      await testSetup.mockMouse.click(mdCol, linkRow, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(30);
      expect(mockPlat.openedUrls).toContain("https://github.com/org");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("降动效启动期间收到通知后回放 65 条历史仍按最近 30 条切片不绕过窗口化", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    for (let i = 1; i <= 65; i++) {
      host.history.push({
        id: `pre-note-msg-${i}`,
        seq: i,
        parentId: i === 1 ? null : `pre-note-msg-${i - 1}`,
        ts: "2026-11-27T00:00:00.000Z",
        type: "assistant_message",
        content: `WIN_ENTRY_${i}`,
        stopReason: "stop",
      });
    }
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
      onBeforeStartHost: () => {
        host.emit({
          type: "notification",
          notification: {
            source: "mcp",
            level: "warning",
            title: "连接失败",
            body: "启动期告警",
          },
        });
      },
    });

    try {
      await app.start();
      await testSetup.renderOnce();
      const scrollBox = testSetup.renderer.root.findDescendantById("tui-stream");
      const children = scrollBox?.getChildren() ?? [];
      expect(children.length).toBe(31);
      expect(children[0]?.id).toBe("tui-load-older-box");

      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      host.emit({ type: "turn_started", turnId: "t-reduced-timer", channel: "cli" });
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("⠋ 思考中 · 0s");
      clock.advance(2100);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("⠋ 思考中 · 2s");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("上下键翻阅含 /herdr 与 @ 的历史输入不自动弹联想、防异步竞态，手动编辑后恢复联想（覆盖主会话与 Herdr 全屏）", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.commands = [
      { name: "herdr", description: "Manage external coding agents", mode: "control", source: "herdr" },
    ];
    let resolveDelayedAtSearch: ((items: readonly string[]) => void) | null = null;
    let slowQueryCalls = 0;
    const mockPlat = createMockPlatform();
    const platform: TuiPlatform = {
      ...mockPlat.platform,
      listWindowsRecentFiles: async () => ["C:\\work\\foo.ts"],
      listPathCompletions: async (prefix: string) => {
        if (prefix === "src/slow") {
          slowQueryCalls += 1;
          return await new Promise<readonly string[]>((resolve) => {
            resolveDelayedAtSearch = resolve;
          });
        }
        return [`C:\\work\\${prefix || "foo"}.ts`];
      },
    };
    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        machines: [{ name: "local", connected: true }],
        terminals: [
          {
            address: "dev-h1",
            machine: "local",
            name: "codex-h1",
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
        address: "dev-h1",
        available: true,
        messages: [{ id: "m1", role: "assistant", text: "ready", toolCalls: [] }],
        hasMore: false,
      }),
      readBlockedPrompt: async () => ({
        address: "dev-h1",
        terminalInstanceId: "inst-h1",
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

    const historyEntries = ["earliest prompt", "@foo", "/herdr", "latest prompt"];
    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore: {
        load: async () => ({ themeId: "paper", hasSavedTheme: true }),
        save: async () => undefined,
      },
      historyStore: {
        load: async () => historyEntries,
        save: async () => undefined,
      },
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();

      await testSetup.mockInput.typeText("@src/slow");
      await flushMicrotasks(25);
      expect(resolveDelayedAtSearch).not.toBeNull();
      const slowCallsBeforeHistory = slowQueryCalls;
      expect(slowCallsBeforeHistory).toBeGreaterThanOrEqual(1);

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(20);
      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(3);
      expect(app.getState().suggestMode).toBeNull();

      const finishDelayedAt = resolveDelayedAtSearch as
        | ((items: readonly string[]) => void)
        | null;
      finishDelayedAt?.(["C:\\work\\slow.ts"]);
      await flushMicrotasks(25);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(2);
      expect(app.getState().suggestMode).toBeNull();
      expect(app.getState().focusLayer).toBe("composer");
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("/herdr");

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(1);
      expect(app.getState().suggestMode).toBeNull();
      expect(app.getState().focusLayer).toBe("composer");

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(0);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressArrow("down");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(1);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressArrow("down");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(2);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressArrow("down");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(3);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressArrow("down");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(-1);
      expect(app.getState().suggestMode).toBeNull();
      expect(slowQueryCalls).toBe(slowCallsBeforeHistory);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("@src/slow");

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(2);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressBackspace();
      await flushMicrotasks(25);
      expect(app.getState().suggestMode).toBe("slash");
      expect(app.getState().suggestItems.some((i) => i.label === "/herdr")).toBe(true);

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(20);
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(20);
      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(20);
      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(20);
      expect(app.getState().inputHistoryCursor).toBe(2);
      expect(app.getState().suggestMode).toBeNull();

      await app.openOverlay("herdr");
      await testSetup.renderOnce();
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(40);
      expect(app.getState().herdrSession).not.toBeNull();

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(3);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(2);
      expect(app.getState().suggestMode).toBeNull();
      expect(app.getState().focusLayer).toBe("composer");

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(1);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressArrow("down");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(2);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressBackspace();
      await flushMicrotasks(25);
      expect(app.getState().suggestMode).toBe("slash");
      expect(app.getState().suggestItems.some((i) => i.label === "/herdr")).toBe(true);

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(20);
      testSetup.mockInput.pressEscape();
      await flushMicrotasks(40);
      expect(app.getState().herdrSession).toBeNull();
      expect(app.getState().inputHistoryCursor).toBe(2);
      expect(app.getState().suggestMode).toBeNull();

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().inputHistoryCursor).toBe(1);
      expect(app.getState().suggestMode).toBeNull();
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("云端搜索与读网页实时流进度、折叠汇总、Ctrl+O 来源链接与未完成收敛态及历史回放", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.history.push({
      id: "hist-web-1",
      seq: 1,
      parentId: null,
      ts: "2026-11-27T08:00:00.000Z",
      type: "assistant_message",
      content: "历史云端搜索回答",
      stopReason: "stop",
      serverActivities: [
        {
          id: "hist-ws-1",
          tool: "web_search",
          phase: "completed",
          query: "历史查询词",
          resultCount: 3,
          sources: [
            { url: "https://example.com/hist", title: "历史来源" },
            { url: "http://plain.example.com/no-click", title: "明文站点" },
          ],
        },
        {
          id: "hist-ws-inc",
          tool: "web_fetch",
          phase: "in_progress",
          url: "https://example.com/unfinished",
        },
      ],
    });
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();
      const afterHydrate = testSetup.captureCharFrame();
      expect(afterHydrate).toContain("○ 2 tools · web_search, web_fetch · 1 未完成");
      expect(afterHydrate).toContain("历史云端搜索回答");

      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      host.emit({ type: "turn_started", turnId: "t-web-live", channel: "cli" });
      host.emit({
        type: "loop_event",
        turnId: "t-web-live",
        channel: "cli",
        event: {
          type: "server_tool_activity",
          activity: {
            id: "live-ws-1",
            tool: "web_search",
            phase: "started",
            query: "Amadeus release",
          },
        },
      });
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("⠋ web_search · Amadeus release");

      host.emit({
        type: "loop_event",
        turnId: "t-web-live",
        channel: "cli",
        event: {
          type: "server_tool_activity",
          activity: {
            id: "live-ws-1",
            tool: "web_search",
            phase: "completed",
            query: "Amadeus release",
            resultCount: 2,
            sources: [
              { url: "https://bun.sh/blog/amadeus", title: "Amadeus Blog" },
            ],
          },
        },
      });
      host.emit({
        type: "loop_event",
        turnId: "t-web-live",
        channel: "cli",
        event: {
          type: "server_tool_activity",
          activity: {
            id: "live-wf-1",
            tool: "web_fetch",
            phase: "started",
            url: "https://bun.sh/docs/intro",
          },
        },
      });
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("web_fetch · https://bun.sh/docs/intro (2/2)");

      host.emit({ type: "turn_finished", turnId: "t-web-live", channel: "cli", outcome: "aborted" });
      host.emit({ type: "state_changed", prev: "running", next: "ready" });
      await testSetup.renderOnce();
      const collapsedLive = testSetup.captureCharFrame();
      expect(collapsedLive).toContain("○ 2 tools · web_search, web_fetch · 1 未完成");

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      const expandedFrame = testSetup.captureCharFrame();
      expect(expandedFrame).toContain("历史查询词");
      expect(expandedFrame).toContain("命中 3 条");
      expect(expandedFrame).toContain("Amadeus release");
      expect(expandedFrame).toContain("命中 2 条");
      expect(expandedFrame).toContain("Amadeus Blog");
      expect(expandedFrame).toContain("https://bun.sh/blog/amadeus");
      expect(expandedFrame).toContain("未完成");

      const frameLines = expandedFrame.split("\n");
      const httpsRow = frameLines.findIndex((l) => l.includes("https://bun.sh/blog/amadeus"));
      expect(httpsRow).toBeGreaterThanOrEqual(0);
      const titleCol = frameLines[httpsRow]!.indexOf("Amadeus Blog");
      expect(titleCol).toBeGreaterThanOrEqual(0);
      await testSetup.mockMouse.click(titleCol + 2, httpsRow, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(20);
      expect(mockPlat.openedUrls).not.toContain("https://bun.sh/blog/amadeus");

      const httpsCol = frameLines[httpsRow]!.indexOf("https://bun.sh/blog/amadeus");
      await testSetup.mockMouse.click(httpsCol + 4, httpsRow, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(30);
      expect(mockPlat.openedUrls).toContain("https://bun.sh/blog/amadeus");

      const plainHttpRow = frameLines.findIndex((l) =>
        l.includes("http://plain.example.com/no-click"),
      );
      expect(plainHttpRow).toBeGreaterThanOrEqual(0);
      const plainCol = frameLines[plainHttpRow]!.indexOf("http://plain.example.com/no-click");
      await testSetup.mockMouse.click(plainCol + 4, plainHttpRow, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(30);
      expect(mockPlat.openedUrls).not.toContain("http://plain.example.com/no-click");

      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      host.emit({ type: "turn_started", turnId: "t-web-turn2", channel: "cli" });
      host.emit({
        type: "loop_event",
        turnId: "t-web-turn2",
        channel: "cli",
        event: {
          type: "server_tool_activity",
          activity: { id: "live-ws-1", tool: "web_search", phase: "started", query: "turn2 query" },
        },
      });
      host.emit({
        type: "loop_event",
        turnId: "t-web-turn2",
        channel: "cli",
        event: {
          type: "tool_exec_end",
          callId: "live-ws-1",
          name: "read_file",
          output: "local output",
          isError: false,
          durationMs: 5,
        },
      });
      host.emit({
        type: "loop_event",
        turnId: "t-web-turn2",
        channel: "cli",
        event: { type: "text_delta", text: "**bold" },
      });
      host.emit({
        type: "loop_event",
        turnId: "t-web-turn2",
        channel: "cli",
        event: {
          type: "server_tool_activity",
          activity: { id: "live-ws-1", tool: "web_search", phase: "started", query: "turn2 query" },
        },
      });
      host.emit({
        type: "loop_event",
        turnId: "t-web-turn2",
        channel: "cli",
        event: { type: "text_delta", text: " text**" },
      });
      const turn2Msgs = app.getState().messages;
      const turn2Srv = turn2Msgs.find(
        (m) => m.kind === "tool" && m.isServerTool && m.turnId === "t-web-turn2",
      );
      expect(turn2Srv?.kind === "tool" && turn2Srv.status).toBe("running");
      const turn1Srv = turn2Msgs.find(
        (m) => m.kind === "tool" && m.isServerTool && m.turnId === "t-web-live" && m.callId === "live-ws-1",
      );
      expect(turn1Srv?.kind === "tool" && turn1Srv.status).toBe("success");
      const lastAsst = [...turn2Msgs].reverse().find((m) => m.kind === "assistant");
      expect(lastAsst?.kind === "assistant" && lastAsst.content).toBe("**bold text**");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("主会话排队中按 Esc 打断保留排队并按 FIFO 依次自动发出，空输入框按 ↑ 仍可取回", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.abort = () => {
      host.abortCount += 1;
    };
    const origSend = host.sendMessage.bind(host);
    host.sendMessage = async (input) => {
      const receipt = await origSend(input);
      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      return receipt;
    };
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      host.emit({ type: "turn_started", turnId: "t-async-abort", channel: "cli" });
      await flushMicrotasks();

      await testSetup.mockInput.typeText("fifo-queued-1");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks();
      await testSetup.mockInput.typeText("fifo-queued-2");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks();
      await testSetup.mockInput.typeText("fifo-queued-3-edit");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks();
      expect(app.getState().localQueue.map((q) => q.text)).toEqual([
        "fifo-queued-1",
        "fifo-queued-2",
        "fifo-queued-3-edit",
      ]);

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(40);
      expect(host.abortCount).toBe(1);
      expect(app.getState().localQueue.map((q) => q.text)).toEqual([
        "fifo-queued-1",
        "fifo-queued-2",
        "fifo-queued-3-edit",
      ]);
      expect(host.sentMessages).toHaveLength(0);

      testSetup.mockInput.pressArrow("up");
      await flushMicrotasks(25);
      expect(app.getState().localQueue.map((q) => q.text)).toEqual([
        "fifo-queued-1",
        "fifo-queued-2",
      ]);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("fifo-queued-3-edit");

      host.status = "ready";
      host.emit({ type: "state_changed", prev: "running", next: "ready" });
      await flushMicrotasks(40);
      expect(host.sentMessages.map((m) => m.text)).toEqual(["fifo-queued-1"]);
      expect(app.getState().localQueue.map((q) => q.text)).toEqual(["fifo-queued-2"]);

      host.status = "ready";
      host.emit({ type: "state_changed", prev: "running", next: "ready" });
      await flushMicrotasks(40);
      expect(host.sentMessages.map((m) => m.text)).toEqual(["fifo-queued-1", "fifo-queued-2"]);
      expect(app.getState().localQueue).toHaveLength(0);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("窄屏下斜杠与 @ 文件联想弹层左侧标签完整不挡字且右侧描述双宽安全截断", async () => {
    const testSetup = await createTestRenderer({ width: 48, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.commands = [
      {
        name: "browser",
        description: "查看或接管本地浏览器实例以及执行远程调试页面操作",
        mode: "control",
        source: "browser",
        requiresTrustedChannel: true,
      },
    ];
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();
    const platform: TuiPlatform = {
      ...mockPlat.platform,
      listWindowsRecentFiles: async () => [
        "C:\\Users\\demo\\Documents\\architecture-notes\\very-long-chinese-项目架构设计说明文档.md",
      ],
      listPathCompletions: async () => [],
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.mockInput.typeText("/b");
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      const slashFrame = testSetup.captureCharFrame();
      expect(slashFrame).toContain("/browser");
      expect(slashFrame).not.toContain("/browse查看");
      const browserLine = slashFrame.split("\n").find((line) => line.includes("/browser")) ?? "";
      expect(browserLine).toMatch(/\/browser\s{2,}查看.*…/);

      testSetup.mockInput.pressEscape();
      await flushMicrotasks(15);
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(15);
      await testSetup.mockInput.typeText("@");
      await flushMicrotasks(40);
      await testSetup.renderOnce();
      const fileFrame = testSetup.captureCharFrame();
      const fileLine = fileFrame.split("\n").find((line) => line.includes("very-long-chinese")) ?? "";
      expect(fileLine.length).toBeGreaterThan(0);
      expect(fileLine).toContain("…");
      expect(fileLine).not.toContain("系统最近 · C:\\Users\\demo\\Documents\\architecture-notes");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("链接 Ctrl 悬停幂等小手指针与底注预览：覆盖原地松 Ctrl、中键快滑不打断、MCP 授权链接消失复位、Herdr 与框选兼容", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const pointerCalls: string[] = [];
    const origSetMousePointer = testSetup.renderer.setMousePointer.bind(testSetup.renderer);
    testSetup.renderer.setMousePointer = (style) => {
      pointerCalls.push(style);
      origSetMousePointer(style);
    };

    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.history = [
      {
        id: "m-hover-links",
        seq: 1,
        parentId: null,
        ts: "2026-11-27T00:00:00.000Z",
        type: "assistant_message",
        content:
          "裸链接 otter.ai 与伪装链接 [https://safe.example.com](https://evil.example.org/phish) 及普通段落文本",
        stopReason: "stop",
      },
    ];
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();
    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        machines: [{ name: "local", connected: true }],
        terminals: [
          {
            address: "dev-link",
            machine: "local",
            name: "codex-link",
            agent: "codex",
            status: "idle",
            state: "live",
            managedByCurrentSession: true,
            chatTranscriptSupported: true,
            turn: 1,
          },
        ],
      }),
      readChat: async (target) => ({
        address: target,
        available: true,
        messages: [
          {
            id: "h-link-1",
            role: "assistant",
            text: "Herdr 裸链接 docs.amadeus.dev 供测试",
            toolCalls: [],
          },
        ],
        hasMore: false,
        startIndex: 0,
      }),
      readBlockedPrompt: async (target) => ({
        address: target,
        terminalInstanceId: "inst-link",
        turn: 1,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      sendMessage: async () => ({ sent: true }),
      interrupt: async () => {},
      focus: async () => ({ focused: true }),
      close: async () => {},
      reconnect: async () => true,
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    const findTextCoord = (frame: string, needle: string): { readonly x: number; readonly y: number } => {
      const lines = frame.split("\n");
      for (let y = 0; y < lines.length; y++) {
        const line = lines[y] ?? "";
        const idx = line.indexOf(needle);
        if (idx >= 0) {
          let x = 0;
          for (const ch of line.slice(0, idx)) {
            x += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
          }
          return { x, y };
        }
      }
      throw new Error(`Text not found in frame: ${needle}`);
    };

    try {
      await app.start();
      await testSetup.renderOnce();
      const initialFrame = testSetup.captureCharFrame();
      expect(initialFrame).toContain("amadeus · claude-sonnet-4");

      const bareCoord = findTextCoord(initialFrame, "otter.ai");
      await testSetup.mockMouse.moveTo(bareCoord.x, bareCoord.y, { modifiers: { ctrl: true } });
      await testSetup.renderOnce();
      expect(pointerCalls).toEqual(["pointer"]);
      expect(testSetup.captureCharFrame()).toContain("Ctrl+点击打开 https://otter.ai/");

      await testSetup.mockMouse.moveTo(bareCoord.x + 2, bareCoord.y, { modifiers: { ctrl: true } });
      await testSetup.renderOnce();
      expect(pointerCalls).toEqual(["pointer"]);

      testSetup.renderer.keyInput.emit("keyrelease", {
        name: "control",
        ctrl: false,
        meta: false,
        shift: false,
        option: false,
        sequence: "",
        raw: "",
        eventType: "release",
        source: "kitty",
        number: false,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as KeyEvent);
      await testSetup.renderOnce();
      expect(pointerCalls).toEqual(["pointer", "default"]);
      expect(testSetup.captureCharFrame()).toContain("amadeus · claude-sonnet-4");

      const spoofCoord = findTextCoord(initialFrame, "https://safe.example.com");
      await testSetup.mockMouse.moveTo(spoofCoord.x, spoofCoord.y, { modifiers: { ctrl: true } });
      await testSetup.renderOnce();
      expect(pointerCalls).toEqual(["pointer", "default", "pointer"]);
      expect(testSetup.captureCharFrame()).toContain(
        "Ctrl+点击核验 https://evil.example.org/phish",
      );

      await testSetup.mockMouse.click(bareCoord.x, bareCoord.y, 1);
      await flushMicrotasks(20);
      expect(app.getState().autoscroll).not.toBeNull();
      expect(pointerCalls.at(-1)).toBe("default");
      await testSetup.mockMouse.moveTo(spoofCoord.x, spoofCoord.y + 4, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(15);
      expect(app.getState().autoscroll?.currentY).toBe(spoofCoord.y + 4);
      expect(pointerCalls.at(-1)).toBe("default");
      testSetup.mockInput.pressEscape();
      await flushMicrotasks(20);
      expect(app.getState().autoscroll).toBeNull();

      await testSetup.mockMouse.moveTo(bareCoord.x, bareCoord.y, { modifiers: { ctrl: true } });
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");
      await testSetup.mockMouse.scroll(bareCoord.x, bareCoord.y, "up");
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");

      await testSetup.mockMouse.drag(bareCoord.x, bareCoord.y, bareCoord.x + 6, bareCoord.y);
      await flushMicrotasks(25);
      expect(mockPlat.copiedTexts.at(-1)).toContain("otter.");
      clock.advance(2_000);
      await flushMicrotasks(25);

      await app.openOverlay("mcp");
      app.pushMcpAuthPrompt({
        serverId: "github",
        verificationUrl: "https://github.com/login/device",
        userCode: "ABCD-1234",
        expiresAtMs: clock.now() + 30_000,
      });
      await testSetup.renderOnce();
      const mcpFrame = testSetup.captureCharFrame();
      const mcpLinkCoord = findTextCoord(mcpFrame, "https://github.com/login/device");
      await testSetup.mockMouse.moveTo(mcpLinkCoord.x, mcpLinkCoord.y, {
        modifiers: { ctrl: true },
      });
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");

      app.pushMcpAuthPrompt(null);
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");
      testSetup.mockInput.pressEscape();
      await flushMicrotasks(25);

      await app.openOverlay("herdr");
      await testSetup.renderOnce();
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(40);
      await testSetup.renderOnce();
      const herdrFrame = testSetup.captureCharFrame();
      const herdrLinkCoord = findTextCoord(herdrFrame, "docs.amadeus.dev");
      const callsBeforeHerdr = pointerCalls.length;
      await testSetup.mockMouse.moveTo(herdrLinkCoord.x, herdrLinkCoord.y, {
        modifiers: { ctrl: true },
      });
      await testSetup.renderOnce();
      expect(pointerCalls.slice(callsBeforeHerdr)).toEqual(["pointer"]);
      expect(testSetup.captureCharFrame()).toContain("Ctrl+点击打开 https://docs.amadeus.dev/");
    } finally {
      await app.dispose();
      expect(pointerCalls.at(-1)).toBe("default");
      testSetup.renderer.destroy();
    }
  });

  test("Markdown 本机图片与文档链接支持 Ctrl 悬停显示本机路径并 Ctrl+Click 安全打开，拒绝 .exe 可执行文件", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const pointerCalls: string[] = [];
    const origSetMousePointer = testSetup.renderer.setMousePointer.bind(testSetup.renderer);
    testSetup.renderer.setMousePointer = (style) => {
      pointerCalls.push(style);
      origSetMousePointer(style);
    };

    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.history = [
      {
        id: "m-local-img",
        seq: 1,
        parentId: null,
        ts: "2026-11-27T00:00:00.000Z",
        type: "assistant_message",
        content:
          "请看截图：![blog 本地生产环境截图](C:\\Users\\alice\\Desktop\\blog_local_moment.png) 以及危险程序 [安装器](C:\\Users\\alice\\Desktop\\setup.exe)",
        stopReason: "stop",
      },
    ];
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    const findTextCoord = (frame: string, needle: string): { readonly x: number; readonly y: number } => {
      const lines = frame.split("\n");
      for (let y = 0; y < lines.length; y++) {
        const line = lines[y] ?? "";
        const idx = line.indexOf(needle);
        if (idx >= 0) {
          let x = 0;
          for (const ch of line.slice(0, idx)) {
            x += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
          }
          return { x, y };
        }
      }
      throw new Error(`Text not found in frame: ${needle}`);
    };

    try {
      await app.start();
      await testSetup.renderOnce();
      const frame = testSetup.captureCharFrame();
      const imgCoord = findTextCoord(frame, "blog 本地生产环境截图");
      await testSetup.mockMouse.moveTo(imgCoord.x, imgCoord.y, { modifiers: { ctrl: true } });
      await testSetup.renderOnce();
      expect(pointerCalls).toEqual(["pointer"]);
      expect(testSetup.captureCharFrame()).toContain(
        "Ctrl+点击打开 C:\\Users\\alice\\Desktop\\blog_local_moment.png",
      );

      await testSetup.mockMouse.click(imgCoord.x, imgCoord.y, 0, { modifiers: { ctrl: true } });
      await flushMicrotasks(25);
      expect(mockPlat.openedUrls).toEqual(["file:///C:/Users/alice/Desktop/blog_local_moment.png"]);

      const exeCoord = findTextCoord(frame, "安装器");
      await testSetup.mockMouse.click(exeCoord.x, exeCoord.y, 0, { modifiers: { ctrl: true } });
      await flushMicrotasks(25);
      expect(mockPlat.openedUrls).toEqual(["file:///C:/Users/alice/Desktop/blog_local_moment.png"]);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("拒绝打开链接");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("开屏动画粒子收束帧与稳态/退出动画大标及字标竖直行号完全重合（常规/窄屏/奇数高度零跳变）", async () => {
    const viewports = [
      { width: 120, height: 36 },
      { width: 68, height: 22 },
      { width: 100, height: 25 },
    ] as const;

    const findRow = (frame: string, needle: string): number => {
      const lines = frame.split("\n");
      return lines.findIndex((line) => line.includes(needle));
    };

    for (const vp of viewports) {
      const testSetup = await createTestRenderer({
        width: vp.width,
        height: vp.height,
        exitOnCtrlC: false,
      });
      const clock = new ManualTuiClock();
      const host = new MockSessionHost();
      const { preferencesStore, historyStore } = createMemoryStores("obsidian");
      const mockPlat = createMockPlatform();

      const app = createTuiApp({
        renderer: testSetup.renderer,
        host,
        ports: createTuiPortRegistry({}),
        tuiDataDir: "C:\\unused",
        clock,
        platform: mockPlat.platform,
        preferencesStore,
        historyStore,
        reducedMotion: false,
      });

      try {
        await app.start();
        clock.advance(2600);
        await testSetup.renderOnce();
        expect(app.getState().lifecycleStage).toBe("booting");
        const bootFrame = testSetup.captureCharFrame();
        expect(bootFrame).not.toContain("›");
        expect(bootFrame).not.toContain("amadeus · claude-sonnet-4");
        const bootLogoY = findRow(bootFrame, "▄███");
        const bootWordmarkY = findRow(bootFrame, "A M A D E U S");
        expect(bootLogoY).toBeGreaterThanOrEqual(0);
        expect(bootWordmarkY).toBeGreaterThan(bootLogoY);

        clock.advance(450);
        await testSetup.renderOnce();
        expect(app.getState().lifecycleStage).toBe("ready");
        const readyFrame = testSetup.captureCharFrame();
        expect(readyFrame).toContain("›");
        expect(readyFrame).toContain("amadeus · claude-sonnet-4");
        const readyLogoY = findRow(readyFrame, "▄███");
        const readyWordmarkY = findRow(readyFrame, "A M A D E U S");
        expect(readyLogoY - bootLogoY).toBe(0);
        expect(readyWordmarkY - bootWordmarkY).toBe(0);

        testSetup.mockInput.pressKey("c", { ctrl: true });
        await flushMicrotasks(10);
        testSetup.mockInput.pressKey("c", { ctrl: true });
        await flushMicrotasks(10);
        await testSetup.renderOnce();
        expect(app.getState().lifecycleStage).toBe("exiting");
        const exitFrame = testSetup.captureCharFrame();
        expect(exitFrame).not.toContain("›");
        expect(exitFrame).not.toContain("amadeus · claude-sonnet-4");
        const exitLogoY = findRow(exitFrame, "▄███");
        const exitWordmarkY = findRow(exitFrame, "A M A D E U S");
        expect(exitLogoY - readyLogoY).toBe(0);
        expect(exitWordmarkY - readyWordmarkY).toBe(0);

        testSetup.mockInput.pressKey("c", { ctrl: true });
        await flushMicrotasks(20);
      } finally {
        await app.dispose();
        testSetup.renderer.destroy();
      }
    }
  });

  test("开屏期间按键跳过零跳变，有历史会话开屏结束后自然切入消息流无占位残留", async () => {
    const findRow = (frame: string, needle: string): number => {
      const lines = frame.split("\n");
      return lines.findIndex((line) => line.includes(needle));
    };

    const emptySetup = await createTestRenderer({ width: 120, height: 36, exitOnCtrlC: false });
    const emptyClock = new ManualTuiClock();
    const emptyHost = new MockSessionHost();
    const emptyStores = createMemoryStores("paper");
    const emptyPlat = createMockPlatform();
    const emptyApp = createTuiApp({
      renderer: emptySetup.renderer,
      host: emptyHost,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock: emptyClock,
      platform: emptyPlat.platform,
      preferencesStore: emptyStores.preferencesStore,
      historyStore: emptyStores.historyStore,
      reducedMotion: false,
    });

    try {
      await emptyApp.start();
      emptyClock.advance(2600);
      await emptySetup.renderOnce();
      expect(emptyApp.getState().lifecycleStage).toBe("booting");
      const beforeSkip = emptySetup.captureCharFrame();
      const beforeLogoY = findRow(beforeSkip, "▄███");
      const beforeWordmarkY = findRow(beforeSkip, "A M A D E U S");

      emptySetup.mockInput.pressEnter();
      await flushMicrotasks(15);
      await emptySetup.renderOnce();
      expect(emptyApp.getState().lifecycleStage).toBe("ready");
      const afterSkip = emptySetup.captureCharFrame();
      expect(afterSkip).toContain("›");
      expect(afterSkip).toContain("amadeus · claude-sonnet-4");
      expect(findRow(afterSkip, "▄███") - beforeLogoY).toBe(0);
      expect(findRow(afterSkip, "A M A D E U S") - beforeWordmarkY).toBe(0);
    } finally {
      await emptyApp.dispose();
      emptySetup.renderer.destroy();
    }

    const histSetup = await createTestRenderer({ width: 68, height: 22, exitOnCtrlC: false });
    const histClock = new ManualTuiClock();
    const histHost = new MockSessionHost();
    histHost.history = [
      {
        id: "h-splash-1",
        seq: 1,
        parentId: null,
        ts: "2026-11-28T00:00:00.000Z",
        type: "user_message",
        channel: "cli",
        content: "历史首条消息",
      },
      {
        id: "h-splash-2",
        seq: 2,
        parentId: "h-splash-1",
        ts: "2026-11-28T00:00:01.000Z",
        type: "assistant_message",
        content: "历史回复内容",
        stopReason: "stop",
      },
    ];
    const histStores = createMemoryStores("cobalt");
    const histPlat = createMockPlatform();
    const histApp = createTuiApp({
      renderer: histSetup.renderer,
      host: histHost,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock: histClock,
      platform: histPlat.platform,
      preferencesStore: histStores.preferencesStore,
      historyStore: histStores.historyStore,
      reducedMotion: false,
    });

    try {
      await histApp.start();
      histClock.advance(2600);
      await histSetup.renderOnce();
      expect(histApp.getState().lifecycleStage).toBe("booting");
      const histBoot = histSetup.captureCharFrame();
      expect(histBoot).toContain("A M A D E U S");
      expect(histBoot).not.toContain("历史回复内容");
      expect(histBoot).not.toContain("›");

      histClock.advance(450);
      await histSetup.renderOnce();
      expect(histApp.getState().lifecycleStage).toBe("ready");
      const histReady = histSetup.captureCharFrame();
      expect(histReady).not.toContain("A M A D E U S");
      expect(histReady).toContain("历史首条消息");
      expect(histReady).toContain("历史回复内容");
      expect(histReady).toContain("›");
      expect(histReady).toContain("amadeus · claude-sonnet-4");
      expect(findRow(histReady, "amadeus · claude-sonnet-4")).toBe(21);
      expect(findRow(histReady, "›")).toBe(20);
    } finally {
      await histApp.dispose();
      histSetup.renderer.destroy();
    }
  });

  test("@ 文件联想候选项统一填充 insertText（含带空格路径引号包裹）且回车正常挂载附件", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.listRecentFiles = async () => [
      { path: "C:\\work\\notes.md", source: "tool", lastSeenSeq: 1 },
      { path: "C:\\My Docs\\design spec.md", source: "attachment", lastSeenSeq: 2 },
    ];
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();
    const platform: TuiPlatform = {
      ...mockPlat.platform,
      listWindowsRecentFiles: async () => [
        "C:\\Users\\demo\\report final.pdf",
      ],
      listPathCompletions: async () => [
        "C:\\My Docs\\sub folder\\",
        "C:\\My Docs\\brief.txt",
      ],
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.mockInput.typeText("@");
      await flushMicrotasks(30);

      const items = app.getState().suggestItems;
      expect(items.map((item) => ({ label: item.label, insertText: item.insertText }))).toEqual([
        { label: "notes.md", insertText: "@C:\\work\\notes.md" },
        { label: "design spec.md", insertText: '@"C:\\My Docs\\design spec.md"' },
        { label: "report final.pdf", insertText: '@"C:\\Users\\demo\\report final.pdf"' },
      ]);

      testSetup.mockInput.pressArrow("down");
      await flushMicrotasks(10);
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(25);

      expect(app.getState().suggestMode).toBeNull();
      expect(app.getState().attachments).toHaveLength(1);
      expect(app.getState().attachments[0]?.attachment).toEqual({
        kind: "file",
        path: "C:\\My Docs\\design spec.md",
      });

      await testSetup.mockInput.typeText("@C:\\My");
      await flushMicrotasks(30);
      const pathItems = app.getState().suggestItems;
      expect(pathItems.map((item) => ({ label: item.label, insertText: item.insertText }))).toEqual([
        { label: "sub folder\\", insertText: '@"C:\\My Docs\\sub folder\\"' },
        { label: "brief.txt", insertText: '@"C:\\My Docs\\brief.txt"' },
      ]);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("Markdown 表格与正文渲染 <br> 换行、圆圈数字防重叠、去邮箱误高亮且保护行内与围栏代码块", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 32, exitOnCtrlC: false });
    const pointerCalls: string[] = [];
    const origSetMousePointer = testSetup.renderer.setMousePointer.bind(testSetup.renderer);
    testSetup.renderer.setMousePointer = (style) => {
      pointerCalls.push(style);
      origSetMousePointer(style);
    };

    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.history = [
      {
        id: "m-md-render-fix",
        seq: 1,
        parentId: null,
        ts: "2026-11-28T00:00:00.000Z",
        type: "assistant_message",
        content: [
          "| 分类 | 内容 |",
          "| --- | --- |",
          "| 档案 | ①林知远，邮箱 alice@example.com，Google AI Ultra<br>②工作方式：派给 agent<br/>③模型取向：codex |",
          "| 环境 | ①技术环境：Windows<br />②主要项目：Amadeus |",
          "",
          "正文第一行<br>正文第二行，联系 alice.ai@example.net，查看 example.com/docs，行内代码 `code<br>①`。",
          "",
          "<br>",
          "",
          "```html",
          "<p>①保留<br>alice@example.com</p>",
          "```",
        ].join("\n"),
        stopReason: "stop",
      },
    ];
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    const findTextCoord = (frame: string, needle: string): { readonly x: number; readonly y: number } => {
      const lines = frame.split("\n");
      for (let y = 0; y < lines.length; y++) {
        const line = lines[y] ?? "";
        const idx = line.indexOf(needle);
        if (idx >= 0) {
          let x = 0;
          for (const ch of line.slice(0, idx)) {
            x += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
          }
          return { x, y };
        }
      }
      throw new Error(`Text not found in frame: ${needle}`);
    };

    try {
      await app.start();
      await testSetup.renderOnce();
      const frame = testSetup.captureCharFrame();
      const lines = frame.split("\n");

      const item1Row = lines.findIndex((l) => l.includes("(1)林知远"));
      const item2Row = lines.findIndex((l) => l.includes("(2)工作方式：派给 agent"));
      const item3Row = lines.findIndex((l) => l.includes("(3)模型取向：codex"));
      expect(item1Row).toBeGreaterThanOrEqual(0);
      expect(item2Row).toBeGreaterThan(item1Row);
      expect(item3Row).toBeGreaterThan(item2Row);

      const env1Row = lines.findIndex((l) => l.includes("(1)技术环境：Windows"));
      const env2Row = lines.findIndex((l) => l.includes("(2)主要项目：Amadeus"));
      expect(env1Row).toBeGreaterThan(item3Row);
      expect(env2Row).toBeGreaterThan(env1Row);

      const prose1Row = lines.findIndex((l) => l.includes("正文第一行"));
      const prose2Row = lines.findIndex((l) => l.includes("正文第二行"));
      expect(prose1Row).toBeGreaterThan(env2Row);
      expect(prose2Row).toBeGreaterThan(prose1Row);

      const nonCodeLines = lines.filter(
        (l) => !l.includes("code<br>①") && !l.includes("<p>①保留<br>alice@example.com</p>"),
      );
      expect(nonCodeLines.join("\n")).not.toContain("<br");
      expect(nonCodeLines.join("\n")).not.toContain("①");
      expect(nonCodeLines.join("\n")).not.toContain("②");
      expect(nonCodeLines.join("\n")).not.toContain("③");

      expect(frame).toContain("code<br>①");
      expect(frame).toContain("<p>①保留<br>alice@example.com</p>");

      const captured = testSetup.captureSpans();
      const tableEmailSpan = captured.lines[item1Row]?.spans.find((s) =>
        s.text.includes("alice@example.com"),
      );
      expect(tableEmailSpan).toBeDefined();
      expect(tableEmailSpan!.attributes & TextAttributes.UNDERLINE).toBe(0);
      expect(tableEmailSpan!.fg.b).toBeLessThan(tableEmailSpan!.fg.r + 0.15);

      const proseEmailSpan = captured.lines[prose2Row]?.spans.find((s) =>
        s.text.includes("alice.ai@example.net"),
      );
      expect(proseEmailSpan).toBeDefined();
      expect(proseEmailSpan!.attributes & TextAttributes.UNDERLINE).toBe(0);
      expect(proseEmailSpan!.fg.b).toBeLessThan(proseEmailSpan!.fg.r + 0.15);

      const emailCoord = findTextCoord(frame, "alice@example.com");
      await testSetup.mockMouse.moveTo(emailCoord.x + 2, emailCoord.y, {
        modifiers: { ctrl: true },
      });
      await testSetup.renderOnce();
      expect(pointerCalls).not.toContain("pointer");
      await testSetup.mockMouse.click(emailCoord.x + 2, emailCoord.y, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(25);
      expect(mockPlat.openedUrls).toHaveLength(0);
      expect(testSetup.captureCharFrame()).not.toContain("拒绝打开链接");

      const realLinkSpan = captured.lines[prose2Row]?.spans.find((s) =>
        s.text.includes("example.com/docs"),
      );
      expect(realLinkSpan).toBeDefined();
      expect(realLinkSpan!.attributes & TextAttributes.UNDERLINE).toBe(TextAttributes.UNDERLINE);
      expect(realLinkSpan!.fg.b).toBeGreaterThan(realLinkSpan!.fg.r + 0.15);

      const linkCoord = findTextCoord(frame, "example.com/docs");
      await testSetup.mockMouse.moveTo(linkCoord.x + 2, linkCoord.y, {
        modifiers: { ctrl: true },
      });
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");
      await testSetup.mockMouse.click(linkCoord.x + 2, linkCoord.y, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(25);
      expect(mockPlat.openedUrls).toEqual(["https://example.com/docs"]);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("工具组折叠与展开态在连续调用、思考流式输出及多帧动画推进中保持子节点原地复用零闪烁", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24 });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: false,
    });

    try {
      await app.start();
      clock.advance(3100);
      await testSetup.renderOnce();

      host.status = "running";
      host.emit({ type: "state_changed", prev: "ready", next: "running" });
      host.emit({ type: "turn_started", turnId: "t-flicker", channel: "cli" });
      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "text_delta",
          text: Array.from({ length: 24 }, (_, idx) => `历史铺屏行 ${idx + 1}`).join("\n"),
        },
      });
      clock.advance(50);
      await testSetup.renderOnce();

      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "tool_exec_start",
          call: { id: "c1", name: "herdr_spawn_agent", argumentsJson: '{"task":"a"}' },
        },
      });
      await testSetup.renderOnce();
      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "tool_exec_end",
          callId: "c1",
          name: "herdr_spawn_agent",
          output: "spawned",
          isError: false,
          durationMs: 12,
        },
      });
      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "tool_exec_start",
          call: { id: "c2", name: "herdr_read_agent", argumentsJson: '{"target":"a"}' },
        },
      });
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("tool use · herdr_read_agent (2/2)");

      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "tool_exec_end",
          callId: "c2",
          name: "herdr_read_agent",
          output: "working",
          isError: false,
          durationMs: 8,
        },
      });
      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "tool_exec_start",
          call: { id: "c3", name: "herdr_wait_agent", argumentsJson: '{"target":"a"}' },
        },
      });
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("tool use · herdr_wait_agent (3/3)");

      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "tool_exec_end",
          callId: "c3",
          name: "herdr_wait_agent",
          output: "done",
          isError: false,
          durationMs: 25,
        },
      });
      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: { type: "turn_start", iteration: 2 },
      });
      await testSetup.renderOnce();

      const streamBox = testSetup.renderer.root.findDescendantById("tui-stream");
      expect(streamBox).toBeDefined();
      const findToolBox = () =>
        streamBox!.getChildren().find((child) => child.id.startsWith("tool-group-"));
      const initialBox = findToolBox();
      expect(initialBox).toBeDefined();
      const initialSummaryChild = initialBox!.getChildren()[0];
      expect(initialSummaryChild).toBeDefined();
      const initialSummaryContent = (initialSummaryChild as { content?: unknown }).content;
      const initialFrameLines = testSetup.captureCharFrame().split("\n");
      const initialSummaryRow = initialFrameLines.findIndex((line) =>
        line.includes("✓ 3 tools · herdr_spawn_agent, herdr_read_agent, herdr_wait_agent"),
      );
      const initialThinkingRow = initialFrameLines.findIndex((line) => line.includes("思考中"));
      expect(initialSummaryRow).toBeGreaterThanOrEqual(0);
      expect(initialThinkingRow).toBeGreaterThan(initialSummaryRow);

      for (let step = 0; step < 6; step++) {
        host.emit({
          type: "plugin_event",
          source: "herdr",
          topic: "herdr.terminal_updated",
          payload: { step },
        });
        host.emit({
          type: "loop_event",
          turnId: "t-flicker",
          channel: "cli",
          event: { type: "reasoning_delta", text: `继续分析步骤 ${step}` },
        });
        clock.advance(80);
        await testSetup.renderOnce();

        const currentBox = findToolBox();
        expect(currentBox).toBe(initialBox);
        expect(currentBox!.getChildren()).toHaveLength(1);
        expect(currentBox!.getChildren()[0]).toBe(initialSummaryChild);
        expect((currentBox!.getChildren()[0] as { content?: unknown }).content).toBe(
          initialSummaryContent,
        );

        const lines = testSetup.captureCharFrame().split("\n");
        const rowNow = lines.findIndex((line) =>
          line.includes("✓ 3 tools · herdr_spawn_agent, herdr_read_agent, herdr_wait_agent"),
        );
        expect(rowNow).toBe(initialSummaryRow);
      }

      for (let step = 0; step < 4; step++) {
        host.emit({
          type: "loop_event",
          turnId: "t-flicker",
          channel: "cli",
          event: { type: "text_delta", text: `正文流式输出片段 ${step}\n` },
        });
        clock.advance(45);
        await testSetup.renderOnce();
        const currentBox = findToolBox();
        expect(currentBox).toBe(initialBox);
        expect(currentBox!.getChildren()[0]).toBe(initialSummaryChild);
        expect((currentBox!.getChildren()[0] as { content?: unknown }).content).toBe(
          initialSummaryContent,
        );
      }

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      const expandedBox = findToolBox();
      expect(expandedBox).toBe(initialBox);
      const item0Node = expandedBox!.getChildren().find((c) => c.id.endsWith("-item-0"));
      const item1Node = expandedBox!.getChildren().find((c) => c.id.endsWith("-item-1"));
      const item2Node = expandedBox!.getChildren().find((c) => c.id.endsWith("-item-2"));
      expect(item0Node).toBeDefined();
      expect(item1Node).toBeDefined();
      expect(item2Node).toBeDefined();

      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "tool_exec_start",
          call: { id: "c4", name: "read_file", argumentsJson: '{"path":"a.ts"}' },
        },
      });
      await testSetup.renderOnce();
      const findLastToolBox = () =>
        streamBox!
          .getChildren()
          .filter((child) => child.id.startsWith("tool-group-"))
          .at(-1);
      const secondToolBox = findLastToolBox();
      expect(secondToolBox).toBeDefined();
      expect(secondToolBox).not.toBe(expandedBox);
      const secondItem0Node = secondToolBox!.getChildren().find((c) => c.id.endsWith("-item-0"));
      expect(secondItem0Node).toBeDefined();
      for (let frame = 0; frame < 4; frame++) {
        clock.advance(95);
        await testSetup.renderOnce();
        expect(expandedBox!.getChildren().find((c) => c.id.endsWith("-item-0"))).toBe(item0Node);
        expect(expandedBox!.getChildren().find((c) => c.id.endsWith("-item-1"))).toBe(item1Node);
        expect(expandedBox!.getChildren().find((c) => c.id.endsWith("-item-2"))).toBe(item2Node);
        expect(secondToolBox!.getChildren().find((c) => c.id.endsWith("-item-0"))).toBe(
          secondItem0Node,
        );
      }
      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "tool_exec_end",
          callId: "c4",
          name: "read_file",
          output: "content",
          isError: false,
          durationMs: 10,
        },
      });
      clock.advance(50);
      await testSetup.renderOnce();
      expect(expandedBox!.getChildren().find((c) => c.id.endsWith("-item-0"))).toBe(item0Node);
      expect(expandedBox!.getChildren().find((c) => c.id.endsWith("-item-1"))).toBe(item1Node);
      expect(expandedBox!.getChildren().find((c) => c.id.endsWith("-item-2"))).toBe(item2Node);
      expect(secondToolBox!.getChildren().find((c) => c.id.endsWith("-item-0"))).toBe(
        secondItem0Node,
      );

      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "server_tool_activity",
          activity: {
            id: "srv-switch-1",
            tool: "web_search",
            phase: "started",
            query: "docs",
            sources: [{ title: "Docs", url: "https://example.com/a" }],
          },
        },
      });
      await testSetup.renderOnce();
      expect(secondToolBox!.getChildren().find((c) => c.id.endsWith("-item-0"))).toBe(
        secondItem0Node,
      );
      const srvLinkNode = secondToolBox!
        .getChildren()
        .find((c) => c.id.includes("-src-link-"));
      expect(srvLinkNode).toBeDefined();
      host.emit({
        type: "loop_event",
        turnId: "t-flicker",
        channel: "cli",
        event: {
          type: "server_tool_activity",
          activity: {
            id: "srv-switch-1",
            tool: "web_search",
            phase: "completed",
            query: "docs",
            sources: [{ title: "Plain", url: "http://plain.example.com/b" }],
          },
        },
      });
      await testSetup.renderOnce();
      expect(secondToolBox!.getChildren().find((c) => c.id.endsWith("-item-0"))).toBe(
        secondItem0Node,
      );
      const srvPlainNode = secondToolBox!
        .getChildren()
        .find((c) => c.id.includes("-src-plain-"));
      expect(srvPlainNode).toBeDefined();
      expect(srvPlainNode).not.toBe(srvLinkNode);
      const plainFrame = testSetup.captureCharFrame();
      const plainLines = plainFrame.split("\n");
      const plainRow = plainLines.findIndex((line) => line.includes("http://plain.example.com/b"));
      if (plainRow >= 0) {
        const plainCol = plainLines[plainRow]!.indexOf("http://plain.example.com/b");
        await testSetup.mockMouse.click(plainCol + 4, plainRow, MouseButtons.LEFT, {
          modifiers: { ctrl: true },
        });
        await flushMicrotasks(20);
      }
      expect(mockPlat.openedUrls).toHaveLength(0);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("Herdr 外部助手运行中轮询刷新与动画推进期间工具组与状态脚原地复用零重建", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24 });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    let loadOlderCount = 0;
    const releaseHolder: { fn: (() => void) | null } = { fn: null };
    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        machines: [{ name: "local", connected: true }],
        terminals: [
          {
            address: "dev-1",
            terminalInstanceId: "inst-1",
            machine: "local",
            name: "codex-dev",
            agent: "codex",
            status: "working",
            state: "live",
            turn: 3,
            managedByCurrentSession: true,
            chatTranscriptSupported: true,
          },
        ],
      }),
      readChat: async (_target, options) => {
        if (options && (options.beforeIndex !== undefined || (options.limit ?? 40) > 40)) {
          loadOlderCount += 1;
          if (loadOlderCount === 1) {
            await new Promise<void>((resolve) => {
              releaseHolder.fn = resolve;
            });
          }
          return {
            address: "dev-1",
            terminalInstanceId: "inst-1",
            available: true,
            hasMore: true,
            startIndex: 5,
            messages: [
              { id: `hm-old-${loadOlderCount}`, role: "user", text: `更早消息 ${loadOlderCount}`, toolCalls: [] },
              { id: "hm-1", role: "user", text: "检查工程", toolCalls: [] },
              {
                id: "hm-2",
                role: "assistant",
                text: "",
                toolCalls: [
                  { name: "read_file", summary: "a.ts", resultSummary: "ok", isError: false },
                  { name: "grep", summary: "foo", resultSummary: "2 hits", isError: false },
                ],
              },
            ],
          };
        }
        return {
          address: "dev-1",
          terminalInstanceId: "inst-1",
          available: true,
          hasMore: true,
          startIndex: 10,
          messages: [
            { id: "hm-1", role: "user", text: "检查工程", toolCalls: [] },
            {
              id: "hm-2",
              role: "assistant",
              text: "",
              toolCalls: [
                { name: "read_file", summary: "a.ts", resultSummary: "ok", isError: false },
                { name: "grep", summary: "foo", resultSummary: "2 hits", isError: false },
              ],
            },
          ],
        };
      },
      readBlockedPrompt: async () => ({
        address: "dev-1",
        terminalInstanceId: "inst-1",
        turn: 3,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      sendMessage: async () => ({ sent: true }),
      interrupt: async () => undefined,
      focus: async () => ({ focused: true }),
      close: async () => undefined,
      reconnect: async () => true,
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: false,
    });

    try {
      await app.start();
      clock.advance(3100);
      await testSetup.renderOnce();

      await testSetup.mockInput.typeText("/herdr");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(60);
      await testSetup.renderOnce();

      const herdrStream = testSetup.renderer.root.findDescendantById("tui-herdr-stream");
      expect(herdrStream).toBeDefined();
      const toolBox0 = herdrStream!.getChildren().find((c) => c.id.startsWith("tool-group-"));
      const toolChild0 = toolBox0?.getChildren()[0];
      const header0 = herdrStream!.getChildren().find((c) => c.id === "herdr-load-older-box");
      const working0 = herdrStream!.getChildren().find((c) => c.id === "herdr-working-note");
      expect(toolBox0).toBeDefined();
      expect(toolChild0).toBeDefined();
      expect(header0).toBeDefined();
      expect(working0).toBeDefined();
      const toolContent0 = (toolChild0 as { content?: unknown }).content;

      for (let i = 0; i < 4; i++) {
        host.emit({
          type: "plugin_event",
          source: "herdr",
          topic: "herdr.terminal_updated",
          payload: { tick: i },
        });
        await flushMicrotasks(40);
        clock.advance(90);
        await testSetup.renderOnce();

        const toolBoxNow = herdrStream!.getChildren().find((c) => c.id.startsWith("tool-group-"));
        expect(toolBoxNow).toBe(toolBox0);
        expect(toolBoxNow!.getChildren()[0]).toBe(toolChild0);
        expect((toolBoxNow!.getChildren()[0] as { content?: unknown }).content).toBe(toolContent0);
        expect(herdrStream!.getChildren().find((c) => c.id === "herdr-load-older-box")).toBe(
          header0,
        );
        expect(herdrStream!.getChildren().find((c) => c.id === "herdr-working-note")).toBe(
          working0,
        );
      }

      testSetup.mockInput.pressKey("p", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.mockInput.typeText("/theme cobalt");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("正在加载更早消息");

      releaseHolder.fn?.();
      await flushMicrotasks(40);
      await testSetup.renderOnce();
      const loadOlderLines = testSetup.captureCharFrame().split("\n");
      const loadOlderRow = loadOlderLines.findIndex((line) => line.includes("加载更早消息"));
      expect(loadOlderRow).toBeGreaterThanOrEqual(0);
      await testSetup.mockMouse.click(6, loadOlderRow);
      await flushMicrotasks(40);
      expect(loadOlderCount).toBe(2);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("/mode 切换权限模式并持久化到 preferences.json，非法参数与宿主报错不落盘且保留其他偏好字段", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-tui-mode-ctrl-"));
    const testSetup = await createTestRenderer({ width: 100, height: 28, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const fileStore = createFilePreferencesStore(tmpDir);
    await fileStore.save({
      themeId: "cobalt",
      hasSavedTheme: true,
      desktopNotifications: false,
      lastModelProfileId: "claude-main",
      lastReasoningEffort: "high",
    });

    let writeCount = 0;
    const preferencesStore: TuiPreferencesStore = {
      load: () => fileStore.load(),
      save: async (prefs) => {
        writeCount += 1;
        await fileStore.save(prefs);
      },
      update: async (patch) => {
        writeCount += 1;
        return fileStore.update!(patch);
      },
      flush: () => fileStore.flush!(),
    };
    const { historyStore } = createMemoryStores("cobalt");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: tmpDir,
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();
      expect(writeCount).toBe(0);
      expect(app.getState().permissionMode).toBe("default");

      await testSetup.mockInput.typeText("/mode");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      expect(app.getState().permissionMode).toBe("full_access");
      expect(writeCount).toBe(1);
      expect(await createFilePreferencesStore(tmpDir).load()).toEqual({
        themeId: "cobalt",
        hasSavedTheme: true,
        desktopNotifications: false,
        lastModelProfileId: "claude-main",
        lastReasoningEffort: "high",
        permissionMode: "full_access",
      });

      await testSetup.mockInput.typeText("/mode default");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      expect(app.getState().permissionMode).toBe("default");
      expect(writeCount).toBe(2);
      expect((await createFilePreferencesStore(tmpDir).load()).permissionMode).toBe("default");

      await testSetup.mockInput.typeText("/mode full_access");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      expect(app.getState().permissionMode).toBe("full_access");
      expect(writeCount).toBe(3);
      expect((await createFilePreferencesStore(tmpDir).load()).permissionMode).toBe("full_access");

      await testSetup.mockInput.typeText("/mode invalid");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      expect(app.getState().permissionMode).toBe("full_access");
      expect(writeCount).toBe(3);

      host.setPermissionMode = () => {
        throw new Error("mode switch denied");
      };
      await testSetup.mockInput.typeText("/mode default");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      expect(app.getState().permissionMode).toBe("full_access");
      expect(writeCount).toBe(3);
      expect(
        app.getState().messages.some((m) => m.kind === "error" && m.summary.includes("mode switch denied")),
      ).toBe(true);
      expect((await createFilePreferencesStore(tmpDir).load()).permissionMode).toBe("full_access");

      host.permissionMode = "default";
      host.emit({
        type: "command_result",
        command: "mode",
        channel: "cli",
        result: { ok: true, output: "Permission mode switched to default." },
      });
      await flushMicrotasks(30);
      expect(app.getState().permissionMode).toBe("default");
      expect(writeCount).toBe(4);
      expect((await createFilePreferencesStore(tmpDir).load()).permissionMode).toBe("default");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("/mode 在仅实现 load/save 的 fallback 偏好存储下合并保存 permissionMode 且不丢失已有字段", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 28, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    let saved: TuiPreferences = {
      themeId: "obsidian",
      hasSavedTheme: true,
      desktopNotifications: false,
      lastModelProfileId: "deepseek-r",
      lastReasoningEffort: "on",
    };
    let saveCalls = 0;
    const preferencesStore: TuiPreferencesStore = {
      load: async () => saved,
      save: async (next) => {
        saveCalls += 1;
        saved = next;
      },
    };
    const { historyStore } = createMemoryStores("obsidian");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();
      expect(saveCalls).toBe(0);

      await testSetup.mockInput.typeText("/mode full_access");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      expect(saveCalls).toBe(1);
      expect(saved).toEqual({
        themeId: "obsidian",
        hasSavedTheme: true,
        desktopNotifications: false,
        lastModelProfileId: "deepseek-r",
        lastReasoningEffort: "on",
        permissionMode: "full_access",
      });
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("/mode 持久化 full_access 后在 AMADEUS_PERMISSION_MODE=default 环境下重启仍保留 full_access", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-tui-mode-restart-"));
    try {
      const store1 = createFilePreferencesStore(tmpDir);
      const setup1 = await createTestRenderer({ width: 100, height: 28, exitOnCtrlC: false });
      const clock1 = new ManualTuiClock();
      const host1 = new MockSessionHost();
      const { historyStore: history1 } = createMemoryStores("obsidian");
      const mockPlat1 = createMockPlatform();
      const app1 = createTuiApp({
        renderer: setup1.renderer,
        host: host1,
        ports: createTuiPortRegistry({}),
        tuiDataDir: tmpDir,
        clock: clock1,
        platform: mockPlat1.platform,
        preferencesStore: store1,
        historyStore: history1,
        reducedMotion: true,
      });

      try {
        await app1.start();
        await setup1.renderOnce();
        expect(app1.getState().permissionMode).toBe("default");

        await setup1.mockInput.typeText("/mode full_access");
        setup1.mockInput.pressEnter();
        await flushMicrotasks(30);
        expect(app1.getState().permissionMode).toBe("full_access");
      } finally {
        await app1.dispose();
        setup1.renderer.destroy();
      }

      const store2 = createFilePreferencesStore(tmpDir);
      const savedPrefs = await store2.load();
      expect(savedPrefs.permissionMode).toBe("full_access");
      const restoredMode = resolveInitialPermissionMode("default", savedPrefs.permissionMode);
      expect(restoredMode).toBe("full_access");

      const setup2 = await createTestRenderer({ width: 100, height: 28, exitOnCtrlC: false });
      const clock2 = new ManualTuiClock();
      const host2 = new MockSessionHost();
      host2.permissionMode = restoredMode;
      const { historyStore: history2 } = createMemoryStores("obsidian");
      const mockPlat2 = createMockPlatform();
      const app2 = createTuiApp({
        renderer: setup2.renderer,
        host: host2,
        ports: createTuiPortRegistry({}),
        tuiDataDir: tmpDir,
        clock: clock2,
        platform: mockPlat2.platform,
        preferencesStore: store2,
        historyStore: history2,
        reducedMotion: true,
      });

      try {
        await app2.start();
        await setup2.renderOnce();
        expect(app2.getState().permissionMode).toBe("full_access");
        expect(host2.permissionMode).toBe("full_access");
      } finally {
        await app2.dispose();
        setup2.renderer.destroy();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("/notify test 补全、开启与关闭状态诊断回显及错误码透明展示", async () => {
    const testSetup = await createTestRenderer({ width: 110, height: 30, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore, historyStore } = createMemoryStores("obsidian");
    const mockPlat = createMockPlatform();
    const testCalls: Array<{ readonly title: string; readonly body?: string }> = [];
    let nextDiagOutcome = {
      ok: true,
      terminalBellSent: true,
      summary: "已发送测试桌面通知",
      detail: "已通过 Windows 原生 WinRT 通道投递测试通知（AUMID: Amadeus.PersonalAgent，系统通知权限: enabled）。",
    };
    let shouldRejectDiag = false;
    const customPlatform: TuiPlatform = {
      ...mockPlat.platform,
      testDesktopNotification: async (params) => {
        testCalls.push(params);
        if (shouldRejectDiag) {
          throw new Error("boom_diag_rejected");
        }
        return nextDiagOutcome;
      },
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: customPlatform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();

      await testSetup.mockInput.typeText("/notify ");
      await flushMicrotasks(20);
      const suggestLabels = app.getState().suggestItems.map((item) => item.label);
      expect(suggestLabels).toEqual(["on", "off", "test"]);

      await testSetup.mockInput.typeText("test");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      expect(testCalls).toHaveLength(1);
      const okFrame = testSetup.captureCharFrame();
      expect(okFrame).toContain("已发送测试桌面通知");
      expect(okFrame.replace(/\s+/g, "")).toContain("Amadeus.PersonalAgent");

      nextDiagOutcome = {
        ok: false,
        terminalBellSent: true,
        summary: "桌面通知投递失败（0x80070005）",
        detail: "WinRT 桌面通知在步骤 show_toast 返回错误码 0x80070005（原因: show_toast:0x80070005）。",
      };
      await testSetup.mockInput.typeText("/notify test");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      expect(testCalls).toHaveLength(2);
      const errFrame = testSetup.captureCharFrame();
      expect(errFrame).toContain("桌面通知投递失败（0x80070005）");
      expect(errFrame).toContain("show_toast");

      shouldRejectDiag = true;
      await testSetup.mockInput.typeText("/notify test");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      expect(testCalls).toHaveLength(3);
      const rejectedFrame = testSetup.captureCharFrame();
      expect(rejectedFrame).toContain("桌面通知诊断异常");
      expect(rejectedFrame).toContain("boom_diag_rejected");
      shouldRejectDiag = false;

      await testSetup.mockInput.typeText("/notify off");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(20);
      expect(app.getState().desktopNotificationsEnabled).toBe(false);

      await testSetup.mockInput.typeText("/notify test");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(30);
      await testSetup.renderOnce();
      expect(testCalls).toHaveLength(3);
      const offFrame = testSetup.captureCharFrame();
      expect(offFrame).toContain("桌面通知当前已关闭");
      expect(offFrame).toContain("/notify on");

      await testSetup.mockInput.typeText("/notify invalid_sub");
      testSetup.mockInput.pressEnter();
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("/notify [on|off|test]");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }

    const setupOnlyTerminal = await createTestRenderer({ width: 110, height: 24, exitOnCtrlC: false });
    let rejectTerminalFallback = false;
    const fallbackPlatform: TuiPlatform = {
      ...mockPlat.platform,
      notifyTerminalAttention: async (params) => {
        mockPlat.attentionAlerts.push(params);
        if (rejectTerminalFallback) {
          throw new Error("async_terminal_attention_rejected");
        }
      },
    };
    const appOnlyTerminal = createTuiApp({
      renderer: setupOnlyTerminal.renderer,
      host: new MockSessionHost(),
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock: new ManualTuiClock(),
      platform: fallbackPlatform,
      preferencesStore: createMemoryStores("obsidian").preferencesStore,
      historyStore: createMemoryStores("obsidian").historyStore,
      reducedMotion: true,
    });
    try {
      await appOnlyTerminal.start();
      await setupOnlyTerminal.mockInput.typeText("/notify test");
      setupOnlyTerminal.mockInput.pressEnter();
      await flushMicrotasks(30);
      await setupOnlyTerminal.renderOnce();
      expect(setupOnlyTerminal.captureCharFrame()).toContain("未获得桌面通知投递回执");

      rejectTerminalFallback = true;
      await setupOnlyTerminal.mockInput.typeText("/notify test");
      setupOnlyTerminal.mockInput.pressEnter();
      await flushMicrotasks(30);
      await setupOnlyTerminal.renderOnce();
      const fallbackErrFrame = setupOnlyTerminal.captureCharFrame();
      expect(fallbackErrFrame).toContain("桌面通知诊断异常");
      expect(fallbackErrFrame).toContain("async_terminal_attention_rejected");
    } finally {
      await appOnlyTerminal.dispose();
      setupOnlyTerminal.renderer.destroy();
    }

    const setupNoChannel = await createTestRenderer({ width: 110, height: 24, exitOnCtrlC: false });
    const barePlatform: TuiPlatform = {
      openUrl: async () => true,
      listWindowsRecentFiles: async () => [],
      listPathCompletions: async () => [],
      extractDroppedPaths: async () => [],
      readClipboard: async () => ({}),
      writeClipboardText: async () => true,
    };
    const appNoChannel = createTuiApp({
      renderer: setupNoChannel.renderer,
      host: new MockSessionHost(),
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock: new ManualTuiClock(),
      platform: barePlatform,
      preferencesStore: createMemoryStores("obsidian").preferencesStore,
      historyStore: createMemoryStores("obsidian").historyStore,
      reducedMotion: true,
    });
    try {
      await appNoChannel.start();
      await setupNoChannel.mockInput.typeText("/notify test");
      setupNoChannel.mockInput.pressEnter();
      await flushMicrotasks(30);
      await setupNoChannel.renderOnce();
      expect(setupNoChannel.captureCharFrame()).toContain("当前平台未接入通知通道");
    } finally {
      await appNoChannel.dispose();
      setupNoChannel.renderer.destroy();
    }
  });

  test("选区与 Ctrl+Click 零冲突且先停鼠标再按 Ctrl 立即激活预览与指针（覆盖网页链接、本机文件链接、MCP 弹窗与无 keyrelease 兜底）", async () => {
    const testSetup = await createTestRenderer({ width: 110, height: 26, exitOnCtrlC: false });
    const pointerCalls: string[] = [];
    const origSetMousePointer = testSetup.renderer.setMousePointer.bind(testSetup.renderer);
    testSetup.renderer.setMousePointer = (style) => {
      pointerCalls.push(style);
      origSetMousePointer(style);
    };

    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    host.history = [
      {
        id: "m-ctrl-link-regression",
        seq: 1,
        parentId: null,
        ts: "2026-11-29T00:00:00.000Z",
        type: "assistant_message",
        content:
          "SELECTED_SNIPPET_ALPHA 与 普通尾段\n\n查阅网页 [官方文档](https://docs.example.dev/guide) 与截图 ![本地预览图](C:\\Users\\alice\\Desktop\\report_preview.png)",
        stopReason: "stop",
      },
    ];
    const { preferencesStore, historyStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: "C:\\unused",
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    const findTextCoord = (frame: string, needle: string): { readonly x: number; readonly y: number } => {
      const lines = frame.split("\n");
      for (let y = 0; y < lines.length; y++) {
        const line = lines[y] ?? "";
        const idx = line.indexOf(needle);
        if (idx >= 0) {
          let x = 0;
          for (const ch of line.slice(0, idx)) {
            x += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
          }
          return { x, y };
        }
      }
      throw new Error(`Text not found in frame: ${needle}`);
    };

    const makeCtrlKeyEvent = (
      name: string,
      eventType: "press" | "release",
      ctrl: boolean,
    ): KeyEvent =>
      ({
        name,
        ctrl,
        meta: false,
        shift: false,
        option: false,
        sequence: "",
        raw: "",
        eventType,
        source: "kitty",
        number: false,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault: () => {},
        stopPropagation: () => {},
      }) as KeyEvent;

    try {
      await app.start();
      await testSetup.renderOnce();
      const frame = testSetup.captureCharFrame();
      const snippetCoord = findTextCoord(frame, "SELECTED_SNIPPET_ALPHA");
      const webLinkCoord = findTextCoord(frame, "官方文档");
      const localLinkCoord = findTextCoord(frame, "本地预览图");
      const tailCoord = findTextCoord(frame, "普通尾段");

      await testSetup.mockMouse.drag(
        snippetCoord.x,
        snippetCoord.y,
        snippetCoord.x + 16,
        snippetCoord.y,
      );
      await flushMicrotasks(25);
      await testSetup.renderOnce();
      expect(testSetup.renderer.hasSelection).toBe(false);
      expect(mockPlat.copiedTexts.length).toBe(1);
      const copiedAfterFirstDrag = mockPlat.copiedTexts[0] ?? "";
      expect(copiedAfterFirstDrag).toContain("SELECTED_SNIPPET");

      await testSetup.mockMouse.click(webLinkCoord.x + 1, webLinkCoord.y, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(25);
      expect(mockPlat.openedUrls).toEqual(["https://docs.example.dev/guide"]);
      expect(testSetup.renderer.hasSelection).toBe(false);
      expect(mockPlat.copiedTexts.length).toBe(1);
      expect(mockPlat.copiedTexts[0]).toBe(copiedAfterFirstDrag);

      await testSetup.mockMouse.drag(
        snippetCoord.x,
        snippetCoord.y,
        snippetCoord.x + 16,
        snippetCoord.y,
      );
      await flushMicrotasks(25);
      expect(testSetup.renderer.hasSelection).toBe(false);
      const copiedCountBeforeDirectLocal = mockPlat.copiedTexts.length;
      const copiedSnapshotBeforeDirectLocal = mockPlat.copiedTexts.at(-1);

      await testSetup.mockMouse.click(localLinkCoord.x + 1, localLinkCoord.y, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(25);
      expect(mockPlat.openedUrls).toEqual([
        "https://docs.example.dev/guide",
        "file:///C:/Users/alice/Desktop/report_preview.png",
      ]);
      expect(testSetup.renderer.hasSelection).toBe(false);
      expect(mockPlat.copiedTexts.length).toBe(copiedCountBeforeDirectLocal);
      expect(mockPlat.copiedTexts.at(-1)).toBe(copiedSnapshotBeforeDirectLocal);

      await testSetup.mockInput.typeText("draft-safe");
      await flushMicrotasks(20);
      await testSetup.mockMouse.drag(
        snippetCoord.x,
        snippetCoord.y,
        snippetCoord.x + 16,
        snippetCoord.y,
      );
      await flushMicrotasks(25);
      await testSetup.renderOnce();
      expect(testSetup.renderer.hasSelection).toBe(false);
      const copiedCountBeforeHoverCtrlC = mockPlat.copiedTexts.length;
      const copiedSnapshotBeforeHoverCtrlC = mockPlat.copiedTexts.at(-1);

      await testSetup.mockMouse.moveTo(webLinkCoord.x + 1, webLinkCoord.y);
      testSetup.renderer.keyInput.emit("keypress", makeCtrlKeyEvent("leftctrl", "press", true));
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(25);
      await testSetup.renderOnce();
      expect(app.getState().exitArmedUntilMs).toBeNull();
      expect(mockPlat.copiedTexts.length).toBe(copiedCountBeforeHoverCtrlC + 1);
      expect(mockPlat.copiedTexts.at(-1)).toBe(copiedSnapshotBeforeHoverCtrlC);
      expect(testSetup.captureCharFrame()).toContain("draft-safe");
      testSetup.renderer.keyInput.emit(
        "keyrelease",
        makeCtrlKeyEvent("leftctrl", "release", false),
      );
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).not.toContain("draft-safe");

      await testSetup.mockMouse.click(tailCoord.x, tailCoord.y, MouseButtons.LEFT);
      await flushMicrotasks(25);
      expect(testSetup.renderer.hasSelection).toBe(true);
      expect(testSetup.renderer.getSelection()?.getSelectedText() ?? "").toBe("");

      clock.advance(600);
      await flushMicrotasks(20);
      expect(testSetup.renderer.hasSelection).toBe(false);

      const copiedCountBeforeDirectSingleClick = mockPlat.copiedTexts.length;
      const openedCountBeforeDirectSingleClick = mockPlat.openedUrls.length;
      await testSetup.mockMouse.click(tailCoord.x, tailCoord.y, MouseButtons.LEFT);
      await flushMicrotasks(20);
      expect(testSetup.renderer.hasSelection).toBe(true);
      await testSetup.mockMouse.click(webLinkCoord.x + 1, webLinkCoord.y, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(25);
      expect(mockPlat.openedUrls.length).toBe(openedCountBeforeDirectSingleClick + 1);
      expect(mockPlat.openedUrls.at(-1)).toBe("https://docs.example.dev/guide");
      expect(testSetup.renderer.hasSelection).toBe(false);
      expect(mockPlat.copiedTexts.length).toBe(copiedCountBeforeDirectSingleClick);

      const copiedCountBeforeMultiClick = mockPlat.copiedTexts.length;
      await testSetup.mockMouse.click(snippetCoord.x + 2, snippetCoord.y, MouseButtons.LEFT);
      await testSetup.mockMouse.click(snippetCoord.x + 2, snippetCoord.y, MouseButtons.LEFT);
      await flushMicrotasks(25);
      expect(mockPlat.copiedTexts.length).toBe(copiedCountBeforeMultiClick + 1);
      expect(mockPlat.copiedTexts.at(-1)).toBe("SELECTED_SNIPPET_ALPHA");

      await testSetup.mockMouse.click(snippetCoord.x + 2, snippetCoord.y, MouseButtons.LEFT);
      await flushMicrotasks(25);
      expect(mockPlat.copiedTexts.length).toBe(copiedCountBeforeMultiClick + 2);
      expect(mockPlat.copiedTexts.at(-1)).toContain("SELECTED_SNIPPET_ALPHA");
      expect(mockPlat.copiedTexts.at(-1)).toContain("普通尾段");
      expect(testSetup.renderer.hasSelection).toBe(false);

      await testSetup.mockMouse.click(snippetCoord.x + 2, snippetCoord.y, MouseButtons.LEFT);
      await testSetup.mockMouse.click(snippetCoord.x + 2, snippetCoord.y, MouseButtons.LEFT);
      await flushMicrotasks(25);
      expect(testSetup.renderer.hasSelection).toBe(true);
      const copiedCountAfterWordSelect = mockPlat.copiedTexts.length;
      const copiedWordSnapshot = mockPlat.copiedTexts.at(-1);
      const openedCountBeforeWordCtrlClick = mockPlat.openedUrls.length;
      await testSetup.mockMouse.click(localLinkCoord.x + 1, localLinkCoord.y, MouseButtons.LEFT, {
        modifiers: { ctrl: true },
      });
      await flushMicrotasks(25);
      expect(mockPlat.openedUrls.length).toBe(openedCountBeforeWordCtrlClick + 1);
      expect(mockPlat.openedUrls.at(-1)).toBe("file:///C:/Users/alice/Desktop/report_preview.png");
      expect(testSetup.renderer.hasSelection).toBe(false);
      expect(mockPlat.copiedTexts.length).toBe(copiedCountAfterWordSelect);
      expect(mockPlat.copiedTexts.at(-1)).toBe(copiedWordSnapshot);

      await testSetup.mockMouse.click(tailCoord.x, tailCoord.y, MouseButtons.LEFT);
      await flushMicrotasks(20);
      expect(testSetup.renderer.hasSelection).toBe(true);
      const openedCountBeforeSplitChunk = mockPlat.openedUrls.length;
      const splitDownSeq = `\x1b[<16;${webLinkCoord.x + 2};${webLinkCoord.y + 1}M`;
      const splitUpSeq = `\x1b[<16;${webLinkCoord.x + 2};${webLinkCoord.y + 1}m`;
      testSetup.renderer.stdin.emit("data", Buffer.from(splitDownSeq.slice(0, 5)));
      testSetup.renderer.stdin.emit("data", Buffer.from(splitDownSeq.slice(5) + splitUpSeq));
      await flushMicrotasks(25);
      expect(mockPlat.openedUrls.length).toBe(openedCountBeforeSplitChunk + 1);
      expect(mockPlat.openedUrls.at(-1)).toBe("https://docs.example.dev/guide");
      expect(testSetup.renderer.hasSelection).toBe(false);

      await testSetup.mockMouse.moveTo(localLinkCoord.x + 1, localLinkCoord.y);
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");

      testSetup.renderer.keyInput.emit("keypress", makeCtrlKeyEvent("leftctrl", "press", true));
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");
      expect(testSetup.captureCharFrame()).toContain(
        "↗ Ctrl+点击打开 C:\\Users\\alice\\Desktop\\report_preview.png",
      );

      testSetup.renderer.keyInput.emit(
        "keyrelease",
        makeCtrlKeyEvent("leftctrl", "release", false),
      );
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");
      clock.advance(2_600);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("amadeus · claude-sonnet-4");

      testSetup.renderer.keyInput.emit("keypress", makeCtrlKeyEvent("rightctrl", "press", false));
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");
      expect(testSetup.captureCharFrame()).toContain(
        "↗ Ctrl+点击打开 C:\\Users\\alice\\Desktop\\report_preview.png",
      );

      await testSetup.mockInput.typeText("a");
      await flushMicrotasks(20);
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");
      expect(testSetup.captureCharFrame()).toContain("amadeus · claude-sonnet-4");
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flushMicrotasks(20);

      await testSetup.mockMouse.moveTo(webLinkCoord.x + 1, webLinkCoord.y);
      testSetup.renderer.keyInput.emit("keypress", makeCtrlKeyEvent("control", "press", true));
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");
      expect(testSetup.captureCharFrame()).toContain(
        "↗ Ctrl+点击打开 https://docs.example.dev/guide",
      );

      await testSetup.mockMouse.moveTo(tailCoord.x, tailCoord.y);
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");
      expect(testSetup.captureCharFrame()).toContain("amadeus · claude-sonnet-4");

      await app.openOverlay("mcp");
      app.pushMcpAuthPrompt({
        serverId: "github",
        verificationUrl: "https://github.com/login/device",
        userCode: "WXYZ-5678",
        expiresAtMs: clock.now() + 30_000,
      });
      await testSetup.renderOnce();
      const mcpFrame = testSetup.captureCharFrame();
      const mcpLinkCoord = findTextCoord(mcpFrame, "https://github.com/login/device");
      const mcpTitleCoord = findTextCoord(mcpFrame, "授权引导");

      await testSetup.mockMouse.moveTo(mcpLinkCoord.x + 2, mcpLinkCoord.y);
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");

      testSetup.renderer.keyInput.emit("keypress", makeCtrlKeyEvent("leftctrl", "press", true));
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");
      expect(testSetup.captureCharFrame()).toContain(
        "↗ Ctrl+点击打开 https://github.com/login/device",
      );

      await testSetup.mockMouse.click(mcpTitleCoord.x, mcpTitleCoord.y, MouseButtons.LEFT);
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");
      expect(testSetup.captureCharFrame()).toContain("amadeus · claude-sonnet-4");

      await testSetup.mockMouse.moveTo(mcpLinkCoord.x + 2, mcpLinkCoord.y);
      testSetup.renderer.keyInput.emit("keypress", makeCtrlKeyEvent("leftctrl", "press", true));
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");

      await testSetup.mockMouse.scroll(mcpLinkCoord.x + 2, mcpLinkCoord.y, "down");
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");
      expect(testSetup.captureCharFrame()).toContain("amadeus · claude-sonnet-4");

      await testSetup.mockMouse.moveTo(mcpLinkCoord.x + 2, mcpLinkCoord.y);
      testSetup.renderer.keyInput.emit("keypress", makeCtrlKeyEvent("leftctrl", "press", true));
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");
      expect(testSetup.captureCharFrame()).toContain(
        "↗ Ctrl+点击打开 https://github.com/login/device",
      );

      app.pushMcpAuthPrompt({
        serverId: "github",
        verificationUrl: "https://github.com/login/device",
        userCode: "WXYZ-5678",
        expiresAtMs: clock.now() + 29_000,
      });
      await testSetup.renderOnce();
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");
      expect(testSetup.captureCharFrame()).toContain(
        "↗ Ctrl+点击打开 https://github.com/login/device",
      );

      testSetup.renderer.keyInput.emit(
        "keyrelease",
        makeCtrlKeyEvent("leftctrl", "release", false),
      );
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");

      await testSetup.mockMouse.moveTo(mcpLinkCoord.x + 2, mcpLinkCoord.y, {
        modifiers: { ctrl: true },
      });
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");

      testSetup.renderer.keyInput.emit(
        "keyrelease",
        makeCtrlKeyEvent("leftctrl", "release", false),
      );
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");

      app.pushMcpAuthPrompt({
        serverId: "github",
        verificationUrl: "https://github.com/login/device",
        userCode: "WXYZ-5678",
        expiresAtMs: clock.now() + 28_000,
      });
      await testSetup.renderOnce();
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("default");
      expect(testSetup.captureCharFrame()).toContain("amadeus · claude-sonnet-4");

      await testSetup.mockMouse.moveTo(mcpLinkCoord.x + 2, mcpLinkCoord.y, {
        modifiers: { ctrl: true },
      });
      await testSetup.renderOnce();
      expect(pointerCalls.at(-1)).toBe("pointer");

      app.pushMcpAuthPrompt({
        serverId: "github",
        verificationUrl: "https://github.com/login/device",
        userCode:
          "WXYZ 5678 ALPHA BETA GAMMA DELTA EPSILON ZETA ETA THETA IOTA KAPPA LAMBDA MU NU XI OMICRON PI RHO SIGMA TAU UPSILON PHI CHI PSI OMEGA WRAP1 WRAP2 WRAP3 WRAP4",
        expiresAtMs: clock.now() + 27_000,
      });
      await testSetup.renderOnce();
      const shiftedMcpLinkCoord = findTextCoord(
        testSetup.captureCharFrame(),
        "https://github.com/login/device",
      );
      expect(shiftedMcpLinkCoord.y).not.toBe(mcpLinkCoord.y);
      expect(pointerCalls.at(-1)).toBe("default");
      expect(testSetup.captureCharFrame()).toContain("amadeus · claude-sonnet-4");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("输入框自动折行与显式换行按视觉行数自动伸缩不吞首行，且折行内上方向键不误触历史记录", async () => {
    const testSetup = await createTestRenderer({ width: 46, height: 18, exitOnCtrlC: false });
    const clock = new ManualTuiClock();
    const host = new MockSessionHost();
    const { preferencesStore } = createMemoryStores("paper");
    const mockPlat = createMockPlatform();
    const historyEntries = ["PREVIOUS_HISTORY_ENTRY"];
    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({}),
      tuiDataDir: os.tmpdir(),
      clock,
      platform: mockPlat.platform,
      preferencesStore,
      historyStore: {
        load: async () => historyEntries,
        save: async () => {},
      },
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.renderOnce();

      const editorNode = testSetup.renderer.root.findDescendantById("tui-editor");
      expect(editorNode).toBeInstanceOf(TextareaRenderable);
      if (!(editorNode instanceof TextareaRenderable)) {
        throw new Error("Expected tui-editor to be a TextareaRenderable");
      }

      await testSetup.mockInput.typeText("FIRST_SEG_1111111111 SECOND_SEG_2222222222 THIRD_SEG");
      await testSetup.renderOnce();
      const wrapFrame = testSetup.captureCharFrame();
      expect(editorNode.height).toBe(2);
      expect(editorNode.editorView.getViewport().offsetY).toBe(0);
      expect(wrapFrame).toContain("FIRST_SEG_1111111111");
      expect(wrapFrame).toContain("THIRD_SEG");

      expect(editorNode.visualCursor.visualRow).toBe(1);
      testSetup.mockInput.pressArrow("up");
      await testSetup.renderOnce();
      expect(editorNode.plainText).toContain("FIRST_SEG_1111111111");
      expect(editorNode.visualCursor.visualRow).toBe(0);

      testSetup.mockInput.pressArrow("down");
      await testSetup.renderOnce();
      testSetup.mockInput.pressKey("j", { ctrl: true });
      await testSetup.renderOnce();
      await testSetup.mockInput.typeText("EXPLICIT_NEXT_LINE");
      await testSetup.renderOnce();
      const hybridFrame = testSetup.captureCharFrame();
      expect(editorNode.height).toBe(3);
      expect(editorNode.editorView.getViewport().offsetY).toBe(0);
      expect(hybridFrame).toContain("FIRST_SEG_1111111111");
      expect(hybridFrame).toContain("THIRD_SEG");
      expect(hybridFrame).toContain("EXPLICIT_NEXT_LINE");

      editorNode.setText("L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8");
      await testSetup.renderOnce();
      expect(editorNode.height).toBe(6);

      editorNode.setText("KEEP_TOP\nKEEP_SECOND");
      await testSetup.renderOnce();
      const shrunkFrame = testSetup.captureCharFrame();
      expect(editorNode.height).toBe(2);
      expect(editorNode.editorView.getViewport().offsetY).toBe(0);
      expect(shrunkFrame).toContain("KEEP_TOP");
      expect(shrunkFrame).toContain("KEEP_SECOND");

      editorNode.setText("");
      await testSetup.renderOnce();
      expect(editorNode.height).toBe(1);
      expect(editorNode.editorView.getViewport().offsetY).toBe(0);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });
});
