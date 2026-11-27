import { describe, expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import type { PressureReliefResult } from "../../src/context/compaction.ts";
import { emptyUsage } from "../../src/core/types.ts";
import type {
  ApprovalRequestView,
  CommandMeta,
  CommandResult,
  EnqueueTriggerInput,
  HostEvent,
  HostLifecycleStatus,
  HostPlugin,
  HostState,
  HostSubscription,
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
import type { ApprovalResponse, PermissionMode } from "../../src/runtime/types.ts";
import type { SessionEvent, SessionMetrics } from "../../src/session/types.ts";
import { createTuiApp, createTuiPortRegistry } from "../../src/tui/app.ts";
import { TUI_THEME_IDS } from "../../src/tui/design/tokens.ts";
import type { TuiThemeId } from "../../src/tui/design/tokens.ts";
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

function createMockPlatform(): { readonly platform: TuiPlatform; readonly openedUrls: string[] } {
  const openedUrls: string[] = [];
  return {
    openedUrls,
    platform: {
      openUrl: async (url) => {
        openedUrls.push(url);
        return true;
      },
      listWindowsRecentFiles: async () => [],
      listPathCompletions: async () => [],
      extractDroppedPaths: async () => [],
      readClipboard: async () => ({}),
    },
  };
}

async function flushMicrotasks(waitMs = 15): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, waitMs));
}

describe("TUI 离线五态渲染与交互闭环 (@opentui/core/testing)", () => {
  test("S1 空会话启动页在三套主题下均可渲染大标与弱化底注", async () => {
    for (const themeId of TUI_THEME_IDS) {
      const testSetup = await createTestRenderer({ width: 100, height: 30 });
      const clock = new ManualTuiClock();
      const host = new MockSessionHost();
      const { preferencesStore, historyStore } = createMemoryStores(themeId);
      const { platform } = createMockPlatform();

      const app = createTuiApp({
        renderer: testSetup.renderer,
        host,
        ports: createTuiPortRegistry({}),
        tuiDataDir: "C:\\unused",
        nativeWebSearch: true,
        clock,
        platform,
        preferencesStore,
        historyStore,
      });

      try {
        await app.start();
        clock.advance(800);
        await testSetup.renderOnce();
        const frame = testSetup.captureCharFrame();
        expect(frame).toContain("A M A D E U S");
        expect(frame).toContain("claude-sonnet-4");
        expect(frame).toContain("联网");
        expect(frame).toContain("确认模式");
      } finally {
        await app.dispose();
        testSetup.renderer.destroy();
      }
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
      expect(s2Frame).toContain("read_file");
      expect(s2Frame).toContain("write_file");
      expect(s2Frame).toContain("permission denied");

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
      await app.openOverlay("herdr");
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
      await app.openOverlay("herdr");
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
        text: [
          "permissioncheckwordone permissioncheckwordtwo permissioncheckwordthree permissioncheckwordfour permissioncheckwordfive",
          "secondlinewordone secondlinewordtwo secondlinewordthree secondlinewordfour secondlinewordfive",
          "thirdlinewordone thirdlinewordtwo thirdlinewordthree thirdlinewordfour TAIL_END_MARKER",
        ].join("\n"),
        screenFingerprint: "fp-wordwrap",
        complete: true,
      };
      await app.openOverlay("herdr");
      await testSetup.renderOnce();
      const wrapFrame = testSetup.captureCharFrame();
      if (!wrapFrame.includes("TAIL_END_MARKER")) {
        expect(wrapFrame).toContain("超出当前窗口显示范围");
        testSetup.mockInput.pressKey("y");
        await flushMicrotasks();
        expect(respondCalls).toHaveLength(1);
      }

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
      await app.openOverlay("herdr");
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
      await app.openOverlay("herdr");
      testSetup.mockInput.pressKey("b");
      await flushMicrotasks();
      expect(app.getState().overlay?.inputMode).toBe("herdr_blocked_reply");
      expect(app.getState().overlay?.herdrReplyTarget?.screenFingerprint).toBe("fp-A");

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
      expect(app.getState().overlay?.inputMode).toBeNull();
      expect(app.getState().overlay?.herdrReplyTarget).toBeNull();
      expect(respondCalls).toHaveLength(1);

      await app.openOverlay("herdr");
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
      expect(frame).toContain("输入消息");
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
      expect(runningFrame).toContain("记忆整理中 · [██░░] 第 2/4 批");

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
      expect(extFrame).toContain("正在核对外部历史…");
      expect(extFrame).not.toContain("第 2/4 批");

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
});
