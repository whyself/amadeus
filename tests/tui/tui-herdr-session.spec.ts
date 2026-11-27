import { describe, expect, test } from "bun:test";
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
import { bindHerdrPort, createTuiApp, createTuiPortRegistry } from "../../src/tui/app.ts";
import { arbitrateKeyPress } from "../../src/tui/control/arbiter.ts";
import {
  HERDR_COMPENSATION_POLL_MS,
  HerdrSessionController,
} from "../../src/tui/control/herdr-session-controller.ts";
import type { TuiThemeId } from "../../src/tui/design/tokens.ts";
import type {
  HerdrBlockedPromptSnapshot,
  HerdrChatEntry,
  HerdrChatPage,
  HerdrPort,
  HerdrTerminalItem,
  TuiClock,
  TuiHistoryStore,
  TuiPlatform,
  TuiPreferences,
  TuiPreferencesStore,
} from "../../src/tui/ports/types.ts";
import {
  buildHerdrClipboardFilename,
  canRenderFullHerdrBlockedPrompt,
  formatHerdrMessageWithUploadedPaths,
  formatHerdrToolSummary,
  mergeOlderHerdrMessages,
  mergeRefreshedHerdrTail,
  sortHerdrTerminals,
} from "../../src/tui/state/herdr-session.ts";
import { getTuiTheme } from "../../src/tui/design/tokens.ts";
import { hasLinkHostMismatch } from "../../src/tui/state/sanitize.ts";
import { linkifyMarkdownInlineSpans } from "../../src/tui/ui/primitives.ts";
import {
  createInitialTuiState,
  reduceLocalAction,
  selectFooterViewModel,
} from "../../src/tui/state/reducer.ts";

class ManualClock implements TuiClock {
  private currentMs = 20_000;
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

  activeTimerCount(): number {
    return this.timers.size;
  }

  advanceBy(ms: number): void {
    const target = this.currentMs + ms;
    while (true) {
      let nextEntry:
        | { readonly id: number; readonly fn: () => void; readonly everyMs: number | null; nextAt: number }
        | null = null;
      for (const [id, entry] of this.timers) {
        if (entry.nextAt <= target && (!nextEntry || entry.nextAt < nextEntry.nextAt)) {
          nextEntry = { id, ...entry };
        }
      }
      if (!nextEntry) break;
      this.currentMs = nextEntry.nextAt;
      if (nextEntry.everyMs === null) {
        this.timers.delete(nextEntry.id);
      } else {
        const cur = this.timers.get(nextEntry.id);
        if (cur) cur.nextAt += nextEntry.everyMs;
      }
      nextEntry.fn();
    }
    this.currentMs = target;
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
  plugins: PluginMeta[] = [];
  readonly sentMessages: SendMessageInput[] = [];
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
    return { turnId: `t-${this.sentMessages.length}`, queued: false };
  }

  async enqueueTrigger(_input: EnqueueTriggerInput): Promise<TriggerDeliveryReceipt> {
    return { deliveryId: "d1", disposition: "buffered_for_coalesce" };
  }

  cancelPendingTriggers(): number {
    return 0;
  }

  abort(): void {
    this.status = "ready";
    this.emit({ type: "state_changed", prev: "running", next: "ready" });
  }

  async compact(): Promise<PressureReliefResult> {
    return { action: "none" };
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  async runCommand(name: string): Promise<CommandResult> {
    return { ok: true, output: name };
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

  async setPluginEnabled(): Promise<boolean> {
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

function makeTerminal(overrides: Partial<HerdrTerminalItem> & { readonly address: string }): HerdrTerminalItem {
  return {
    machine: "local",
    name: overrides.address,
    agent: "codex",
    status: "idle",
    state: "live",
    turn: 1,
    managedByCurrentSession: true,
    chatTranscriptSupported: true,
    ...overrides,
  };
}

async function flush(waitMs = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, waitMs));
}

describe("Herdr 全屏会话纯函数与按键仲裁", () => {
  test("按 blocked > working > error > done > idle 稳定排序并格式化工具摘要", () => {
    const items: readonly HerdrTerminalItem[] = [
      makeTerminal({ address: "t-idle", status: "idle" }),
      makeTerminal({ address: "t-done", status: "done" }),
      makeTerminal({ address: "t-err", status: "error" }),
      makeTerminal({ address: "t-work", status: "working" }),
      makeTerminal({ address: "t-block-1", status: "blocked" }),
      makeTerminal({ address: "t-block-2", status: "blocked" }),
    ];
    expect(sortHerdrTerminals(items).map((t) => t.address)).toEqual([
      "t-block-1",
      "t-block-2",
      "t-work",
      "t-err",
      "t-done",
      "t-idle",
    ]);

    expect(
      formatHerdrToolSummary({
        name: "read_file",
        summary: '{"path":"src/tui/app.ts"}',
        resultSummary: "ok",
        isError: false,
      }),
    ).toEqual({
      name: "read_file",
      detail: '{"path":"src/tui/app.ts"}',
    });

    expect(
      formatHerdrToolSummary({
        name: "run_tests",
        summary: "bun test",
        resultSummary: "1 failed",
        isError: true,
      }),
    ).toEqual({
      name: "run_tests",
      detail: "bun test",
      errorLine: "1 failed",
    });
  });

  test("分页拼接去重、尾部刷新保留已加载历史与 blocked 视口校验", () => {
    const older: readonly HerdrChatEntry[] = [
      { id: "m1", role: "user", text: "old-1", toolCalls: [] },
      { id: "m2", role: "assistant", text: "old-2", toolCalls: [] },
    ];
    const current: readonly HerdrChatEntry[] = [
      { id: "m2", role: "assistant", text: "old-2", toolCalls: [] },
      { id: "m3", role: "user", text: "cur-3", toolCalls: [] },
    ];
    const combined = mergeOlderHerdrMessages(older, current);
    expect(combined.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);

    const latestTail: readonly HerdrChatEntry[] = [
      { id: "m3", role: "user", text: "cur-3", toolCalls: [] },
      { id: "m4", role: "assistant", text: "new-4", toolCalls: [] },
    ];
    const refreshed = mergeRefreshedHerdrTail(combined, latestTail, true);
    expect(refreshed.preservedPrefix).toBe(true);
    expect(refreshed.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);

    const disjointTail: readonly HerdrChatEntry[] = [
      { id: "m90", role: "user", text: "far-90", toolCalls: [] },
      { id: "m91", role: "assistant", text: "far-91", toolCalls: [] },
    ];
    const disjoint = mergeRefreshedHerdrTail(combined, disjointTail, true);
    expect(disjoint.preservedPrefix).toBe(false);
    expect(disjoint.messages.map((m) => m.id)).toEqual(["m90", "m91"]);

    expect(canRenderFullHerdrBlockedPrompt("Proceed? [y/N]", 100, 30)).toBe(true);
    expect(canRenderFullHerdrBlockedPrompt("   ", 100, 30)).toBe(false);
    expect(
      canRenderFullHerdrBlockedPrompt(
        Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n"),
        100,
        30,
      ),
    ).toBe(false);
    expect(canRenderFullHerdrBlockedPrompt("Proceed? [y/N]", 30, 10)).toBe(false);
  });

  test("Herdr 视角按键仲裁与主会话草稿无损保存恢复", () => {
    const hostState = new MockHost().getState();
    let state = createInitialTuiState({ hostState });
    state = reduceLocalAction(state, {
      type: "herdr_session",
      action: {
        type: "enter_session",
        terminal: makeTerminal({ address: "dev-1", name: "codex-a", status: "working" }),
        savedMainComposer: {
          text: "main draft",
          foldedPastes: [],
          inputHistoryCursor: 0,
          inputHistoryStash: "unsent stash",
        },
      },
    });

    const footer = selectFooterViewModel(state, 1000);
    expect(footer.herdrSessionLabel).toBe("herdr · codex-a · 运行中 · Esc 打断 · Alt+B 返回");
    expect(footer.brandTone).toBe("running");

    expect(
      arbitrateKeyPress(
        { name: "b", ctrl: false, meta: true, shift: false },
        {
          state,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "herdr_exit_session" });

    expect(
      arbitrateKeyPress(
        { name: "escape", ctrl: false, meta: false, shift: false },
        {
          state,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "abort_turn" });

    state = reduceLocalAction(state, {
      type: "herdr_session",
      action: {
        type: "sync_terminal",
        terminal: makeTerminal({ address: "dev-1", name: "codex-a", status: "idle" }),
      },
    });
    expect(
      arbitrateKeyPress(
        { name: "escape", ctrl: false, meta: false, shift: false },
        {
          state,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "herdr_exit_session" });

    state = reduceLocalAction(state, {
      type: "herdr_session",
      composerEmpty: true,
      action: {
        type: "set_blocked_prompt",
        prompt: {
          address: "dev-1",
          terminalInstanceId: "inst-1",
          turn: 1,
          blocked: true,
          text: "1) Allow once\n2) Allow all",
          screenFingerprint: "fp-menu",
          complete: true,
        },
      },
    });
    expect(state.focusLayer).toBe("herdr_blocked");
    expect(
      arbitrateKeyPress(
        { name: "2", ctrl: false, meta: false, shift: false, sequence: "2" },
        {
          state,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "herdr_blocked_quick_key", key: "2" });

    state = reduceLocalAction(state, {
      type: "herdr_session",
      action: {
        type: "apply_chat_refresh",
        page: {
          address: "dev-1",
          sessionId: "sess-a",
          available: true,
          messages: [
            { id: "codex_1", role: "user", text: "old-1", toolCalls: [] },
            { id: "codex_2", role: "assistant", text: "old-2", toolCalls: [] },
          ],
          hasMore: false,
          startIndex: 0,
        },
        blockedPrompt: null,
        loadedLimit: 40,
      },
    });
    state = reduceLocalAction(state, {
      type: "herdr_session",
      action: {
        type: "apply_chat_refresh",
        page: {
          address: "dev-1",
          sessionId: "sess-b",
          available: true,
          messages: [{ id: "codex_2", role: "assistant", text: "new-2", toolCalls: [] }],
          hasMore: true,
          startIndex: 10,
        },
        blockedPrompt: null,
        loadedLimit: 40,
      },
    });
    expect(state.herdrSession?.transcriptSessionId).toBe("sess-b");
    expect(state.herdrSession?.messages.map((m) => m.text)).toEqual(["new-2"]);
    expect(state.herdrSession?.hasMore).toBe(true);
    expect(state.herdrSession?.oldestIndex).toBe(10);

    state = reduceLocalAction(state, {
      type: "herdr_session",
      action: { type: "exit_session" },
    });
    expect(state.herdrSession).toBeNull();
    expect(state.savedMainComposer).toBeNull();
  });
});

describe("Herdr 全屏沉浸式会话流离线渲染与交互闭环", () => {
  test("轻量选择器排序切入全屏流、Markdown 无截断渲染、上滑分页加载与远端提示", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30 });
    const clock = new ManualClock();
    const host = new MockHost();
    const { preferencesStore, historyStore } = makeStores("paper");
    const platform = makePlatform();

    const longMarkdownTail = "LONG_MARKDOWN_TAIL_ANCHOR_OVER_300_CHARS";
    const longAssistantText = `${"这是一段完整的助手分析说明，不会在 240 字符处被硬截断。".repeat(12)}\n\n- 要点一\n- ${longMarkdownTail}`;

    const allMessages: readonly HerdrChatEntry[] = [
      { id: "h-1", role: "user", text: "EARLIEST_HISTORY_PROMPT", toolCalls: [] },
      { id: "h-2", role: "assistant", text: "EARLIEST_HISTORY_REPLY", toolCalls: [] },
      { id: "h-3", role: "user", text: "最新问题", toolCalls: [] },
      {
        id: "h-4",
        role: "assistant",
        thinking: "先核对工具返回结果再组织回复",
        toolCalls: [
          { name: "read_file", summary: "src/tui/control/controller.ts", isError: false },
        ],
        text: longAssistantText,
      },
    ];

    const readChatCalls: Array<{ readonly target: string; readonly limit?: number; readonly beforeIndex?: number }> = [];
    const focusCalls: string[] = [];

    const terminals: HerdrTerminalItem[] = [
      makeTerminal({ address: "idle-1", name: "idle-worker", status: "idle" }),
      makeTerminal({
        address: "remote-1",
        machine: "gpu-box",
        name: "remote-worker",
        status: "done",
        chatTranscriptSupported: false,
      }),
      makeTerminal({ address: "block-1", name: "blocked-worker", status: "blocked", turn: 3 }),
    ];

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        machines: [
          { name: "local", connected: true },
          { name: "gpu-box", connected: true },
        ],
        terminals,
      }),
      readChat: async (target, options): Promise<HerdrChatPage> => {
        readChatCalls.push({
          target,
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
          ...(options?.beforeIndex !== undefined ? { beforeIndex: options.beforeIndex } : {}),
        });
        if (target === "remote-1") {
          return {
            address: target,
            available: false,
            reason: "remote_terminal",
            messages: [],
            hasMore: false,
          };
        }
        if (options?.beforeIndex === 2) {
          return {
            address: target,
            available: true,
            messages: allMessages.slice(0, 2),
            hasMore: false,
            startIndex: 0,
          };
        }
        return {
          address: target,
          available: true,
          messages: allMessages.slice(2),
          hasMore: true,
          startIndex: 2,
        };
      },
      readBlockedPrompt: async (target): Promise<HerdrBlockedPromptSnapshot> => ({
        address: target,
        terminalInstanceId: "inst-b1",
        turn: 3,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      sendMessage: async () => undefined,
      interrupt: async () => undefined,
      focus: async (target) => {
        focusCalls.push(target);
        return { focused: true };
      },
      close: async () => undefined,
      reconnect: async () => true,
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await app.openOverlay("herdr");
      await testSetup.renderOnce();
      const selectorFrame = testSetup.captureCharFrame();
      expect(selectorFrame).toContain("调度核心已连接");
      expect(selectorFrame).toContain("gpu-box");
      expect(selectorFrame.indexOf("blocked-worker")).toBeLessThan(
        selectorFrame.indexOf("remote-worker"),
      );
      expect(selectorFrame.indexOf("remote-worker")).toBeLessThan(
        selectorFrame.indexOf("idle-worker"),
      );

      testSetup.mockInput.pressEnter();
      await flush(40);
      await testSetup.renderOnce();
      const sessionFrame = testSetup.captureCharFrame();
      expect(app.getState().overlay).toBeNull();
      expect(app.getState().herdrSession?.address).toBe("block-1");
      expect(sessionFrame).toContain("herdr · blocked-worker");
      expect(sessionFrame).toContain("Esc 返回");
      expect(sessionFrame).not.toContain("/back");
      expect(sessionFrame).not.toContain("▲ herdr");
      expect(sessionFrame).toContain(longMarkdownTail);
      expect(sessionFrame).toContain("1 tool · read_file");
      expect(sessionFrame).not.toContain("src/tui/control/controller.ts");
      expect(sessionFrame).not.toContain("思考 ·");

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flush(30);
      await testSetup.renderOnce();
      const expandedFrame = testSetup.captureCharFrame();
      expect(expandedFrame).toContain("思考过程");
      expect(expandedFrame).toContain("先核对工具返回结果再组织回复");
      expect(expandedFrame).toContain("src/tui/control/controller.ts");

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flush(30);
      await testSetup.renderOnce();
      const collapsedAgainFrame = testSetup.captureCharFrame();
      expect(collapsedAgainFrame).not.toContain("先核对工具返回结果再组织回复");
      expect(collapsedAgainFrame).not.toContain("src/tui/control/controller.ts");

      testSetup.mockInput.pressKey("p", { ctrl: true });
      await flush(40);
      await testSetup.renderOnce();
      expect(readChatCalls.some((c) => c.beforeIndex === 2)).toBe(true);
      expect(app.getState().herdrSession?.messages.map((m) => m.id)).toEqual([
        "h-1",
        "h-2",
        "h-3",
        "h-4",
      ]);
      expect(app.getState().herdrSession?.hasMore).toBe(false);

      await app.openOverlay("herdr");
      testSetup.mockInput.pressArrow("down");
      await flush();
      testSetup.mockInput.pressEnter();
      await flush(40);
      await testSetup.renderOnce();
      const remoteFrame = testSetup.captureCharFrame();
      expect(remoteFrame).toContain("远端机器");
      expect(remoteFrame).toContain("Alt+G");

      testSetup.mockInput.pressKey("g", { meta: true });
      await flush();
      expect(focusCalls).toEqual(["remote-1"]);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("原位 blocked 数字键 1~9 快捷响应、working 排队/取回/自动投递/打断发送与切回主会话无损恢复", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    host.history = [
      {
        id: "e1",
        parentId: null,
        seq: 1,
        ts: "2026-11-27T00:00:00.000Z",
        type: "user_message",
        channel: "cli",
        content: "MAIN_SESSION_USER_MSG",
      },
      {
        id: "e2",
        parentId: "e1",
        seq: 2,
        ts: "2026-11-27T00:00:01.000Z",
        type: "assistant_message",
        content: "MAIN_SESSION_REPLY_MSG",
        stopReason: "stop",
      },
    ];

    const { preferencesStore, historyStore } = makeStores("paper");
    const platform = makePlatform();

    let terminalStatus: "blocked" | "working" | "done" = "blocked";
    const respondCalls: Array<{ readonly keys?: readonly string[]; readonly text?: string }> = [];
    const sentToHerdr: string[] = [];
    const interruptedAddrs: string[] = [];

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        machines: [{ name: "local", connected: true }],
        terminals: [
          makeTerminal({
            address: "dev-9",
            name: "codex-9",
            status: terminalStatus,
            turn: 4,
          }),
        ],
      }),
      readChat: async () => ({
        address: "dev-9",
        available: true,
        messages: [{ id: "m1", role: "assistant", text: "请选择操作", toolCalls: [] }],
        hasMore: false,
        startIndex: 0,
      }),
      readBlockedPrompt: async () => ({
        address: "dev-9",
        terminalInstanceId: "inst-9",
        turn: 4,
        foregroundPid: 404,
        foregroundProgram: "codex",
        blocked: terminalStatus === "blocked",
        text: "Select action:\n1) Run tests\n2) Apply patch\n3) Cancel",
        screenFingerprint: "fp-choice",
        complete: true,
      }),
      respondBlocked: async (_target, params) => {
        respondCalls.push({
          ...(params.keys ? { keys: params.keys } : {}),
          ...(params.text ? { text: params.text } : {}),
        });
        terminalStatus = "working";
        return { responded: true, screenFingerprint: params.expectedScreenFingerprint };
      },
      sendMessage: async (_target, text) => {
        sentToHerdr.push(text);
      },
      interrupt: async (target) => {
        interruptedAddrs.push(target);
      },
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
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.mockInput.typeText("主会话未发草稿");
      await flush();

      await app.openOverlay("herdr");
      testSetup.mockInput.pressEnter();
      await flush(40);
      await testSetup.renderOnce();
      expect(app.getState().focusLayer).toBe("herdr_blocked");

      testSetup.mockInput.pressKey("2");
      await flush(40);
      expect(respondCalls).toEqual([{ keys: ["2", "Enter"] }]);
      expect(app.getState().herdrSession?.status).toBe("working");

      await testSetup.mockInput.typeText("queued-step-1");
      testSetup.mockInput.pressEnter();
      await flush();
      expect(app.getState().herdrQueues["local:dev-9"]).toHaveLength(1);
      expect(sentToHerdr).toHaveLength(0);

      testSetup.mockInput.pressArrow("up");
      await flush();
      expect(app.getState().herdrQueues["local:dev-9"]).toBeUndefined();
      await testSetup.mockInput.typeText("-edited");
      testSetup.mockInput.pressEnter();
      await flush();
      expect(app.getState().herdrQueues["local:dev-9"]?.[0]?.text).toBe("queued-step-1-edited");

      terminalStatus = "done";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(60);
      expect(sentToHerdr).toEqual(["queued-step-1-edited"]);
      expect(app.getState().herdrQueues["local:dev-9"]).toBeUndefined();

      terminalStatus = "working";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(40);
      await testSetup.mockInput.typeText("urgent-override");
      testSetup.mockInput.pressKey("g", { ctrl: true });
      await flush(40);
      expect(interruptedAddrs).toEqual(["dev-9"]);
      expect(sentToHerdr).toEqual(["queued-step-1-edited", "urgent-override"]);

      await testSetup.mockInput.typeText("queued-before-esc");
      testSetup.mockInput.pressEnter();
      await flush();
      expect(app.getState().herdrQueues["local:dev-9"]).toHaveLength(1);
      testSetup.mockInput.pressEscape();
      await flush(120);
      expect(interruptedAddrs).toEqual(["dev-9", "dev-9"]);
      expect(app.getState().herdrQueues["local:dev-9"]).toHaveLength(1);
      expect(app.getState().herdrQueues["local:dev-9"]?.[0]?.text).toBe("queued-before-esc");

      terminalStatus = "done";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(60);
      expect(sentToHerdr).toEqual(["queued-step-1-edited", "urgent-override", "queued-before-esc"]);
      expect(app.getState().herdrQueues["local:dev-9"]).toBeUndefined();
      testSetup.mockInput.pressEscape();
      await flush(120);
      await testSetup.renderOnce();
      expect(app.getState().herdrSession).toBeNull();
      const restoredFrame = testSetup.captureCharFrame();
      expect(restoredFrame).toContain("MAIN_SESSION_USER_MSG");
      expect(restoredFrame).toContain("MAIN_SESSION_REPLY_MSG");
      expect(restoredFrame).toContain("主会话未发草稿");
      expect(restoredFrame).toContain("amadeus · claude-sonnet-4");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("Codex 复审回归：确认卡滚出视口禁响应、实例变更隔离旧队列、发拒不丢队列与 Tab/Ctrl+C/历史游标隔离", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    const { preferencesStore, historyStore } = makeStores("paper");
    await historyStore.save(["main-history-entry"]);
    const platform = makePlatform();

    let instanceId = "inst-old";
    let status: "blocked" | "working" | "done" = "blocked";
    let rejectNextSend = true;
    const respondCalls: string[] = [];
    const sentMessages: Array<{ readonly text: string; readonly expectedInstanceId?: string }> = [];

    const manyMessages: readonly HerdrChatEntry[] = Array.from({ length: 30 }, (_, i) => ({
      id: `long-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `History line ${i + 1}: detail context for scroll verification`,
      toolCalls: [],
    }));

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        machines: [{ name: "local", connected: true }],
        terminals: [
          makeTerminal({
            address: "dev-r",
            terminalInstanceId: instanceId,
            name: "codex-r",
            status,
            turn: 2,
          }),
        ],
      }),
      readChat: async () => ({
        address: "dev-r",
        available: true,
        messages: manyMessages,
        hasMore: false,
        startIndex: 0,
      }),
      readBlockedPrompt: async () => ({
        address: "dev-r",
        terminalInstanceId: instanceId,
        turn: 2,
        blocked: status === "blocked",
        text: "Confirm deploy? [y/N]",
        screenFingerprint: "fp-scroll-guard",
        complete: true,
      }),
      respondBlocked: async (_target, params) => {
        respondCalls.push(params.keys?.join("+") ?? params.text ?? "");
        return { responded: true, screenFingerprint: params.expectedScreenFingerprint };
      },
      sendMessage: async (_target, text, _signal, options) => {
        if (rejectNextSend) {
          return { sent: false, reason: "busy right now" };
        }
        sentMessages.push({
          text,
          ...(options?.expectedTerminalInstanceId
            ? { expectedInstanceId: options.expectedTerminalInstanceId }
            : {}),
        });
        return { sent: true };
      },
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
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.mockInput.typeText("main-unsent-secret");
      testSetup.mockInput.pressArrow("up");
      await flush();

      await app.openOverlay("herdr");
      testSetup.mockInput.pressEnter();
      await flush(40);
      await testSetup.renderOnce();
      expect(app.getState().focusLayer).toBe("herdr_blocked");
      expect(app.getState().inputHistoryCursor).toBe(-1);

      testSetup.mockInput.pressKey("HOME", { ctrl: true });
      await flush();
      expect(app.getState().herdrSession?.scrollPinnedBottom).toBe(false);
      testSetup.mockInput.pressKey("y");
      await flush();
      expect(respondCalls).toHaveLength(0);

      testSetup.mockInput.pressKey("END", { ctrl: true });
      await flush();
      expect(app.getState().herdrSession?.scrollPinnedBottom).toBe(true);

      testSetup.mockInput.pressKey("b");
      await flush();
      await testSetup.mockInput.typeText("partial-reply");
      await flush();
      expect(app.getState().herdrSession?.blockedReplyDraft).toBe("partial-reply");
      testSetup.mockInput.pressKey("c", { ctrl: true });
      await flush();
      expect(app.getState().herdrSession?.blockedReplyDraft).toBe("");
      expect(app.getState().exitArmedUntilMs).toBeNull();
      testSetup.mockInput.pressEscape();
      await flush(120);
      expect(app.getState().focusLayer).toBe("herdr_blocked");

      testSetup.mockInput.pressTab();
      await flush();
      expect(app.getState().focusLayer).toBe("composer");
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(40);
      expect(app.getState().focusLayer).toBe("composer");

      testSetup.mockInput.pressArrow("down");
      await flush();
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).not.toContain("main-unsent-secret");

      status = "working";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(40);
      await testSetup.mockInput.typeText("must-not-drop");
      testSetup.mockInput.pressEnter();
      await flush();
      expect(app.getState().herdrQueues["inst-old"]).toHaveLength(1);

      status = "done";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(60);
      expect(sentMessages).toHaveLength(0);
      expect(app.getState().herdrQueues["inst-old"]?.[0]?.text).toBe("must-not-drop");

      rejectNextSend = false;
      await testSetup.mockInput.typeText("second-in-order");
      testSetup.mockInput.pressEnter();
      await flush(60);
      expect(sentMessages.map((m) => m.text)).toEqual(["must-not-drop", "second-in-order"]);

      status = "working";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(40);
      await testSetup.mockInput.typeText("stale-for-old-instance");
      testSetup.mockInput.pressEnter();
      await flush();

      instanceId = "inst-reused-new";
      status = "done";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(60);
      expect(app.getState().herdrSession?.exited).toBe(true);
      expect(sentMessages.map((m) => m.text)).toEqual(["must-not-drop", "second-in-order"]);

      testSetup.mockInput.pressEscape();
      await flush(120);
      expect(app.getState().herdrSession).toBeNull();
      expect(app.getState().inputHistoryCursor).toBe(0);
      expect(app.getState().inputHistoryStash).toBe("main-unsent-secret");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("HerdrSessionController 发送消息后补偿轮询捕捉延迟落盘回复并在稳定后与退出视图时销毁定时器", async () => {
    const clock = new ManualClock();
    const host = new MockHost();
    let state = createInitialTuiState({ hostState: host.getState() });
    let status: "idle" | "working" | "done" = "idle";
    let turn = 6;
    let chatMessages: HerdrChatEntry[] = [
      { id: "m1", role: "user", text: "旧问题", toolCalls: [] },
      { id: "m2", role: "assistant", text: "旧回复", toolCalls: [] },
    ];
    let readCount = 0;
    let disposed = false;
    let seq = 0;

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        localMachineName: "amadeus",
        machines: [{ name: "amadeus", connected: true, isLocal: true }],
        spaces: [],
        terminals: [
          makeTerminal({
            address: "t6q",
            terminalInstanceId: "inst-t6q",
            name: "t6q",
            agent: "codex",
            status,
            turn,
          }),
        ],
      }),
      readChat: async () => {
        readCount += 1;
        return {
          address: "t6q",
          terminalInstanceId: "inst-t6q",
          sessionId: "sess-t6q",
          available: true,
          messages: [...chatMessages],
          hasMore: false,
          startIndex: 0,
        };
      },
      readBlockedPrompt: async () => ({
        address: "t6q",
        terminalInstanceId: "inst-t6q",
        turn,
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

    const controller = new HerdrSessionController({
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      getState: () => state,
      dispatchLocal: (action) => {
        state = reduceLocalAction(state, action);
      },
      setTransientNote: () => {},
      nextSeq: (prefix) => `${prefix}-${++seq}`,
      getEditorText: () => "",
      setEditorText: () => {},
      clearEditor: () => {},
      getViewportSize: () => ({ width: 120, height: 32 }),
      isBlockedCardVisible: () => true,
      isDisposed: () => disposed,
      clock,
    });

    await controller.enterSession(
      makeTerminal({
        address: "t6q",
        terminalInstanceId: "inst-t6q",
        name: "t6q",
        agent: "codex",
        status: "idle",
        turn: 6,
      }),
    );
    expect(readCount).toBe(1);
    expect(clock.activeTimerCount()).toBe(0);

    await controller.handleSubmit("你好", "你好", [], false);
    expect(state.herdrSession?.optimisticMessages.map((m) => m.text)).toEqual(["你好"]);
    expect(clock.activeTimerCount()).toBe(1);

    status = "working";
    clock.advanceBy(HERDR_COMPENSATION_POLL_MS);
    await flush(10);
    expect(state.herdrSession?.status).toBe("working");
    expect(clock.activeTimerCount()).toBe(1);

    status = "done";
    turn = 7;
    chatMessages = [
      ...chatMessages,
      { id: "m3", role: "user", text: "你好", toolCalls: [] },
      {
        id: "codex_tools_1",
        role: "assistant",
        text: "",
        toolCalls: [{ name: "read_file", summary: "README.md" }],
      },
    ];
    clock.advanceBy(HERDR_COMPENSATION_POLL_MS);
    await flush(10);
    expect(state.herdrSession?.status).toBe("done");
    expect(state.herdrSession?.turn).toBe(7);
    expect(clock.activeTimerCount()).toBe(1);

    chatMessages = [
      ...chatMessages,
      { id: "m4", role: "assistant", text: "正在核对结果…", toolCalls: [] },
    ];
    clock.advanceBy(HERDR_COMPENSATION_POLL_MS);
    await flush(10);
    expect(state.herdrSession?.messages.map((m) => m.text)).toContain("正在核对结果…");
    expect(clock.activeTimerCount()).toBe(1);

    chatMessages = [
      ...chatMessages,
      { id: "m5", role: "assistant", text: "你好！有什么需要我帮忙的？", toolCalls: [] },
    ];
    clock.advanceBy(HERDR_COMPENSATION_POLL_MS);
    await flush(10);
    expect(state.herdrSession?.optimisticMessages).toHaveLength(0);
    expect(state.herdrSession?.messages.map((m) => m.text)).toContain("你好！有什么需要我帮忙的？");
    expect(clock.activeTimerCount()).toBe(1);

    clock.advanceBy(HERDR_COMPENSATION_POLL_MS);
    await flush(10);
    expect(clock.activeTimerCount()).toBe(0);

    status = "working";
    controller.handlePluginSignal();
    await flush(10);
    expect(clock.activeTimerCount()).toBe(1);

    controller.exitSession();
    expect(clock.activeTimerCount()).toBe(0);
    disposed = true;
    controller.dispose();
  });

  test("HerdrSessionController 旧会话在途轮询不取消新会话定时器，且轮询发现结束状态保留 4 秒尾随补刷窗口", async () => {
    const clock = new ManualClock();
    const host = new MockHost();
    let state = createInitialTuiState({ hostState: host.getState() });
    let statusA: "working" | "done" = "working";
    let turnA = 1;
    let statusB: "working" | "done" = "working";
    let messagesA: HerdrChatEntry[] = [{ id: "a1", role: "user", text: "问 A", toolCalls: [] }];
    let messagesB: HerdrChatEntry[] = [{ id: "b1", role: "user", text: "问 B", toolCalls: [] }];
    const slowGate: { resolve: (() => void) | null } = { resolve: null };
    let slowNextA = false;
    let seq = 0;

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        localMachineName: "amadeus",
        machines: [{ name: "amadeus", connected: true, isLocal: true }],
        spaces: [],
        terminals: [
          makeTerminal({
            address: "tA",
            terminalInstanceId: "inst-A",
            name: "tA",
            agent: "codex",
            status: statusA,
            turn: turnA,
          }),
          makeTerminal({
            address: "tB",
            terminalInstanceId: "inst-B",
            name: "tB",
            agent: "codex",
            status: statusB,
            turn: 1,
          }),
        ],
      }),
      readChat: async (target) => {
        if (target === "tA" && slowNextA) {
          slowNextA = false;
          await new Promise<void>((resolve) => {
            slowGate.resolve = resolve;
          });
        }
        return {
          address: target,
          terminalInstanceId: target === "tA" ? "inst-A" : "inst-B",
          sessionId: `sess-${target}`,
          available: true,
          messages: target === "tA" ? [...messagesA] : [...messagesB],
          hasMore: false,
          startIndex: 0,
        };
      },
      readBlockedPrompt: async () => ({
        address: "tA",
        terminalInstanceId: "inst-A",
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

    const controller = new HerdrSessionController({
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      getState: () => state,
      dispatchLocal: (action) => {
        state = reduceLocalAction(state, action);
      },
      setTransientNote: () => {},
      nextSeq: (prefix) => `${prefix}-${++seq}`,
      getEditorText: () => "",
      setEditorText: () => {},
      clearEditor: () => {},
      getViewportSize: () => ({ width: 120, height: 32 }),
      isBlockedCardVisible: () => true,
      isDisposed: () => false,
      clock,
    });

    await controller.enterSession(
      makeTerminal({
        address: "tA",
        terminalInstanceId: "inst-A",
        name: "tA",
        agent: "codex",
        status: "working",
        turn: 1,
      }),
    );
    expect(clock.activeTimerCount()).toBe(1);

    statusA = "done";
    turnA = 2;
    clock.advanceBy(HERDR_COMPENSATION_POLL_MS);
    await flush(10);
    expect(state.herdrSession?.status).toBe("done");
    expect(state.herdrSession?.turn).toBe(2);
    expect(clock.activeTimerCount()).toBe(1);

    messagesA = [
      ...messagesA,
      { id: "a2", role: "assistant", text: "延迟落盘的回复", toolCalls: [] },
    ];
    clock.advanceBy(HERDR_COMPENSATION_POLL_MS);
    await flush(10);
    expect(state.herdrSession?.messages.map((m) => m.text)).toContain("延迟落盘的回复");

    statusA = "working";
    controller.handlePluginSignal();
    await flush(10);
    slowNextA = true;
    clock.advanceBy(HERDR_COMPENSATION_POLL_MS);
    await flush(5);
    expect(slowGate.resolve).not.toBeNull();

    await controller.enterSession(
      makeTerminal({
        address: "tB",
        terminalInstanceId: "inst-B",
        name: "tB",
        agent: "codex",
        status: "working",
        turn: 1,
      }),
    );
    expect(state.herdrSession?.address).toBe("tB");
    expect(clock.activeTimerCount()).toBe(1);

    slowGate.resolve?.();
    await flush(10);
    expect(state.herdrSession?.address).toBe("tB");
    expect(state.herdrSession?.status).toBe("working");
    expect(clock.activeTimerCount()).toBe(1);

    messagesB = [...messagesB, { id: "b2", role: "assistant", text: "B 的回复", toolCalls: [] }];
    statusB = "done";
    clock.advanceBy(HERDR_COMPENSATION_POLL_MS);
    await flush(10);
    expect(state.herdrSession?.messages.map((m) => m.text)).toContain("B 的回复");

    controller.exitSession();
    expect(clock.activeTimerCount()).toBe(0);
    controller.dispose();
  });

  test("Herdr 全屏会话附件纯函数、按键仲裁、草稿隔离、纯图直发、排队带图、失败防丢稿与防跨视角污染", async () => {
    expect(buildHerdrClipboardFilename("image/png", 1)).toBe("clipboard-1.png");
    expect(buildHerdrClipboardFilename("image/jpeg", 2)).toBe("clipboard-2.jpg");
    expect(buildHerdrClipboardFilename("image/webp", 3)).toBe("clipboard-3.webp");
    expect(buildHerdrClipboardFilename("image/gif", 4)).toBe("clipboard-4.gif");
    expect(buildHerdrClipboardFilename("application/octet-stream", 5)).toBe("clipboard-5.png");
    expect(formatHerdrMessageWithUploadedPaths("纯文字", [])).toBe("纯文字");
    expect(formatHerdrMessageWithUploadedPaths("", ["/tmp/a.png", "/tmp/b.txt"])).toBe(
      "/tmp/a.png\n/tmp/b.txt",
    );
    expect(formatHerdrMessageWithUploadedPaths("请看图", ["/tmp/a.png"])).toBe(
      "请看图\n\n/tmp/a.png",
    );

    const baseHostState = new MockHost().getState();
    let arbiterState = createInitialTuiState({ hostState: baseHostState });
    arbiterState = reduceLocalAction(arbiterState, {
      type: "herdr_session",
      action: {
        type: "enter_session",
        terminal: makeTerminal({ address: "dev-att", name: "codex-att", status: "idle" }),
      },
    });
    arbiterState = reduceLocalAction(arbiterState, {
      type: "add_attachment",
      item: {
        id: "a1",
        label: "shot.png",
        kind: "image",
        attachment: { kind: "image_path", path: "C:\\tmp\\shot.png" },
      },
    });
    expect(
      arbitrateKeyPress(
        { name: "v", ctrl: false, meta: true, shift: false },
        {
          state: arbiterState,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "read_clipboard_image" });
    expect(
      arbitrateKeyPress(
        { name: "backspace", ctrl: false, meta: false, shift: false },
        {
          state: arbiterState,
          composerText: "hi",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "remove_last_attachment" });
    expect(
      arbitrateKeyPress(
        { name: "backspace", ctrl: false, meta: false, shift: false },
        {
          state: arbiterState,
          composerText: "hi",
          cursorAtStart: false,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "pass_to_editor" });

    const testSetup = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    const { preferencesStore, historyStore } = makeStores("paper");

    const delayedClipGate: {
      resolve: ((value: { readonly filePaths?: readonly string[] }) => void) | null;
    } = { resolve: null };
    let clipMode: "main_file" | "herdr_png" | "herdr_files" | "delayed_herdr_file" = "main_file";

    const platform: TuiPlatform = {
      openUrl: async () => true,
      listWindowsRecentFiles: async () => [],
      listPathCompletions: async () => [],
      extractDroppedPaths: async (text) => {
        if (text.includes("C:\\tmp\\shot.png")) {
          return ["C:\\tmp\\shot.png", "C:\\tmp\\notes.txt"];
        }
        return [];
      },
      readClipboard: async () => {
        if (clipMode === "main_file") {
          return { filePaths: ["C:\\work\\main-doc.md"] };
        }
        if (clipMode === "herdr_png") {
          return {
            image: {
              mediaType: "image/png",
              dataBase64: Buffer.from("fake-png-bytes").toString("base64"),
            },
          };
        }
        if (clipMode === "herdr_files") {
          return { filePaths: ["C:\\tmp\\shot.png", "C:\\tmp\\notes.txt"] };
        }
        return await new Promise((resolve) => {
          delayedClipGate.resolve = resolve;
        });
      },
      writeClipboardText: async () => true,
    };

    let terminalStatus: "idle" | "working" | "done" = "idle";
    let failPutFile = false;
    const putCalls: Array<{
      readonly target: string;
      readonly kind: "path" | "bytes";
      readonly localPath?: string;
      readonly filename?: string;
      readonly dataBase64?: string;
      readonly expectedTerminalInstanceId?: string;
    }> = [];
    const sentMessages: string[] = [];
    const interruptedTargets: string[] = [];
    let putSeq = 0;

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        localMachineName: "amadeus",
        machines: [{ name: "amadeus", connected: true, isLocal: true }],
        terminals: [
          makeTerminal({
            address: "dev-att",
            terminalInstanceId: "inst-att-1",
            name: "codex-att",
            status: terminalStatus,
            turn: 2,
          }),
        ],
      }),
      readChat: async () => ({
        address: "dev-att",
        terminalInstanceId: "inst-att-1",
        available: true,
        messages: [{ id: "m1", role: "assistant", text: "ready for attachments", toolCalls: [] }],
        hasMore: false,
        startIndex: 0,
      }),
      readBlockedPrompt: async () => ({
        address: "dev-att",
        terminalInstanceId: "inst-att-1",
        turn: 2,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      putFile: async (target, input) => {
        if (failPutFile) {
          throw new Error("Sensitive local path is blocked from outbound upload");
        }
        putSeq += 1;
        if (input.kind === "bytes") {
          putCalls.push({
            target,
            kind: "bytes",
            filename: input.filename,
            dataBase64: input.dataBase64,
            ...(input.expectedTerminalInstanceId
              ? { expectedTerminalInstanceId: input.expectedTerminalInstanceId }
              : {}),
          });
          return {
            address: target,
            path: `/tmp/herdr-att/${putSeq}-${input.filename}`,
            bytes: Buffer.from(input.dataBase64, "base64").length,
          };
        }
        putCalls.push({
          target,
          kind: "path",
          localPath: input.localPath,
          ...(input.expectedTerminalInstanceId
            ? { expectedTerminalInstanceId: input.expectedTerminalInstanceId }
            : {}),
        });
        const base = input.localPath.split(/[/\\]/).pop() ?? "file";
        return {
          address: target,
          path: `/tmp/herdr-att/${putSeq}-${base}`,
          bytes: 42,
        };
      },
      sendMessage: async (_target, text) => {
        sentMessages.push(text);
        return { sent: true };
      },
      interrupt: async (target) => {
        interruptedTargets.push(target);
      },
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
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await testSetup.mockInput.typeText("主会话草稿");
      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(40);
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["main-doc.md"]);

      await app.openOverlay("herdr");
      testSetup.mockInput.pressEnter();
      await flush(40);
      expect(app.getState().herdrSession?.address).toBe("dev-att");
      expect(app.getState().attachments).toHaveLength(0);

      clipMode = "herdr_png";
      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(40);
      clipMode = "herdr_files";
      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(40);
      await testSetup.renderOnce();
      expect(app.getState().attachments.map((a) => a.label)).toEqual([
        "截图 1",
        "shot.png",
        "notes.txt",
      ]);
      const attFrame = testSetup.captureCharFrame();
      expect(attFrame).toContain("[截图 1 ×]");
      expect(attFrame).toContain("[shot.png ×]");
      expect(attFrame).toContain("[notes.txt ×]");

      testSetup.mockInput.pressBackspace();
      await flush(20);
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["截图 1", "shot.png"]);

      testSetup.mockInput.pressEnter();
      await flush(50);
      expect(putCalls).toHaveLength(2);
      expect(putCalls[0]).toEqual({
        target: "dev-att",
        kind: "bytes",
        filename: "clipboard-1.png",
        dataBase64: Buffer.from("fake-png-bytes").toString("base64"),
        expectedTerminalInstanceId: "inst-att-1",
      });
      expect(putCalls[1]).toEqual({
        target: "dev-att",
        kind: "path",
        localPath: "C:\\tmp\\shot.png",
        expectedTerminalInstanceId: "inst-att-1",
      });
      expect(sentMessages).toEqual([
        "/tmp/herdr-att/1-clipboard-1.png\n/tmp/herdr-att/2-shot.png",
      ]);
      expect(app.getState().attachments).toHaveLength(0);

      terminalStatus = "working";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(40);

      clipMode = "herdr_png";
      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(40);
      await testSetup.mockInput.typeText("请看排队截图");
      testSetup.mockInput.pressEnter();
      await flush(40);
      await testSetup.renderOnce();
      expect(app.getState().herdrQueues["inst-att-1"]).toHaveLength(1);
      expect(app.getState().herdrQueues["inst-att-1"]?.[0]?.attachments?.map((a) => a.label)).toEqual([
        "截图 1",
      ]);
      expect(testSetup.captureCharFrame()).toContain("请看排队截图 [截图 1]");

      testSetup.mockInput.pressArrow("up");
      await flush(20);
      expect(app.getState().herdrQueues["inst-att-1"]).toBeUndefined();
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["截图 1"]);
      testSetup.mockInput.pressEnter();
      await flush(40);

      failPutFile = true;
      terminalStatus = "done";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(60);
      expect(sentMessages).toHaveLength(1);
      expect(app.getState().herdrQueues["inst-att-1"]).toHaveLength(1);

      failPutFile = false;
      clipMode = "herdr_png";
      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(40);
      testSetup.mockInput.pressEnter();
      await flush(80);
      expect(sentMessages).toEqual([
        "/tmp/herdr-att/1-clipboard-1.png\n/tmp/herdr-att/2-shot.png",
        "请看排队截图\n\n/tmp/herdr-att/3-clipboard-1.png",
        "/tmp/herdr-att/4-clipboard-1.png",
      ]);
      expect(app.getState().herdrQueues["inst-att-1"]).toBeUndefined();

      terminalStatus = "working";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(40);
      failPutFile = true;
      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(40);
      await testSetup.mockInput.typeText("紧急插话带图");
      testSetup.mockInput.pressKey("g", { ctrl: true });
      await flush(50);
      expect(interruptedTargets).toHaveLength(0);
      expect(sentMessages).toHaveLength(3);
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["截图 1"]);

      failPutFile = false;
      testSetup.mockInput.pressKey("g", { ctrl: true });
      await flush(60);
      expect(interruptedTargets).toEqual(["dev-att"]);
      expect(sentMessages[3]).toBe("紧急插话带图\n\n/tmp/herdr-att/5-clipboard-1.png");

      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(40);
      testSetup.mockInput.pressEnter();
      await flush(40);
      expect(app.getState().herdrQueues["inst-att-1"]).toHaveLength(1);
      testSetup.mockInput.pressEscape();
      await flush(120);
      expect(interruptedTargets).toEqual(["dev-att", "dev-att"]);
      expect(app.getState().herdrQueues["inst-att-1"]).toHaveLength(1);
      expect(app.getState().attachments).toHaveLength(0);

      testSetup.mockInput.pressArrow("up");
      await flush(40);
      expect(app.getState().herdrQueues["inst-att-1"]).toBeUndefined();
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["截图 1"]);

      clipMode = "delayed_herdr_file";
      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(20);
      expect(delayedClipGate.resolve).not.toBeNull();

      testSetup.mockInput.pressKey("b", { meta: true });
      await flush(40);
      expect(app.getState().herdrSession).toBeNull();
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["main-doc.md"]);

      await app.openOverlay("herdr");
      testSetup.mockInput.pressEnter();
      await flush(40);
      expect(app.getState().herdrSession?.address).toBe("dev-att");
      delayedClipGate.resolve?.({ filePaths: ["C:\\tmp\\late-herdr-leak.png"] });
      await flush(40);
      expect(app.getState().attachments).toHaveLength(0);

      clipMode = "herdr_png";
      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(40);
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["截图 1"]);
      const sentBeforeSlash = sentMessages.length;
      const putsBeforeSlash = putCalls.length;
      await testSetup.mockInput.typeText("/herdr");
      testSetup.mockInput.pressEnter();
      await flush(40);
      expect(app.getState().overlay?.kind).toBe("herdr");
      expect(sentMessages.length).toBe(sentBeforeSlash);
      expect(putCalls.length).toBe(putsBeforeSlash);
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["截图 1"]);
      testSetup.mockInput.pressEscape();
      await flush(120);

      testSetup.mockInput.pressKey("b", { meta: true });
      await flush(40);
      expect(app.getState().herdrSession).toBeNull();
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["main-doc.md"]);
      await testSetup.renderOnce();
      const restoredMain = testSetup.captureCharFrame();
      expect(restoredMain).toContain("主会话草稿");
      expect(restoredMain).toContain("[main-doc.md ×]");

      const forwardedPuts: Array<{ readonly target: string; readonly input: unknown }> = [];
      const boundPort = bindHerdrPort(() => ({
        getSnapshot: () => ({
          connected: true,
          machines: [],
          spaces: [],
          terminals: [],
          templates: [],
          programs: [],
          updatedAtMs: 0,
        }),
        readAgentChat: async (target) => ({
          address: target,
          terminalInstanceId: "inst-1",
          available: false,
          messages: [],
          hasMore: false,
          fetchedAtMs: 0,
        }),
        readBlockedPrompt: async (target) => ({
          address: target,
          terminalInstanceId: "inst-1",
          turn: 0,
          status: "idle",
          blocked: false,
          text: "",
          screenFingerprint: "",
          complete: true,
          fetchedAtMs: 0,
        }),
        sendToAgent: async () => ({ sent: true }),
        putFileToAgent: async (target, input) => {
          forwardedPuts.push({ target, input });
          return { address: target, path: "/tmp/bound.png", bytes: 12 };
        },
        respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
        interruptAgent: async () => {},
        focusAgent: async () => ({ focused: true }),
        closeAgent: async (target) => ({ closed: true, address: target }),
        reconnect: async () => true,
      }));
      const boundPutRes = await boundPort?.putFile?.("dev-att", {
        kind: "bytes",
        filename: "clip.png",
        dataBase64: "YWJj",
        expectedTerminalInstanceId: "inst-1",
      });
      expect(boundPutRes).toEqual({ path: "/tmp/bound.png", bytes: 12 });
      expect(forwardedPuts).toHaveLength(1);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("Codex 复审回归：直发上传失败切走不丢稿，队头上传中 Esc 撤回后中止发送", async () => {
    const clock = new ManualClock();
    const host = new MockHost();
    let state = createInitialTuiState({ hostState: host.getState() });
    let editorText = "";
    let statusA: "idle" | "working" | "done" = "idle";
    const sent: string[] = [];
    const putGate: { resolve: ((v: { readonly path: string; readonly bytes: number }) => void) | null; reject: ((e: Error) => void) | null } = {
      resolve: null,
      reject: null,
    };
    let seq = 0;

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        localMachineName: "amadeus",
        machines: [{ name: "amadeus", connected: true, isLocal: true }],
        terminals: [
          makeTerminal({
            address: "tA",
            terminalInstanceId: "inst-A",
            name: "tA",
            status: statusA,
            turn: 1,
          }),
          makeTerminal({
            address: "tB",
            terminalInstanceId: "inst-B",
            name: "tB",
            status: "idle",
            turn: 1,
          }),
        ],
      }),
      readChat: async (target) => ({
        address: target,
        terminalInstanceId: target === "tA" ? "inst-A" : "inst-B",
        available: true,
        messages: [],
        hasMore: false,
        startIndex: 0,
      }),
      readBlockedPrompt: async (target) => ({
        address: target,
        terminalInstanceId: "inst-A",
        turn: 1,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      putFile: async () =>
        await new Promise((resolve, reject) => {
          putGate.resolve = resolve;
          putGate.reject = reject;
        }),
      sendMessage: async (_target, text) => {
        sent.push(text);
        return { sent: true };
      },
      interrupt: async () => {},
      focus: async () => ({ focused: true }),
      close: async () => {},
      reconnect: async () => true,
    };

    const controller = new HerdrSessionController({
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      getState: () => state,
      dispatchLocal: (action) => {
        state = reduceLocalAction(state, action);
      },
      setTransientNote: () => {},
      nextSeq: (prefix) => `${prefix}-${++seq}`,
      getEditorText: () => editorText,
      setEditorText: (text) => {
        editorText = text;
      },
      clearEditor: () => {
        editorText = "";
      },
      getViewportSize: () => ({ width: 120, height: 32 }),
      isBlockedCardVisible: () => true,
      isDisposed: () => false,
      clock,
    });

    const sampleAtt = {
      id: "att-1",
      label: "diagram.png",
      kind: "image" as const,
      attachment: { kind: "image_path" as const, path: "C:\\tmp\\diagram.png" },
    };

    await controller.enterSession(
      makeTerminal({ address: "tA", terminalInstanceId: "inst-A", name: "tA", status: "idle", turn: 1 }),
    );
    const directSendPromise = controller.handleSubmit("失败保留草稿", "失败保留草稿", [sampleAtt], false);
    await flush(10);
    await controller.enterSession(
      makeTerminal({ address: "tB", terminalInstanceId: "inst-B", name: "tB", status: "idle", turn: 1 }),
    );
    putGate.reject?.(new Error("upload rejected"));
    await directSendPromise;
    expect(state.herdrQueues["inst-A"]).toHaveLength(1);
    expect(state.herdrQueues["inst-A"]?.[0]?.text).toBe("失败保留草稿");
    expect(state.herdrQueues["inst-A"]?.[0]?.attachments?.map((a) => a.label)).toEqual(["diagram.png"]);

    await controller.enterSession(
      makeTerminal({ address: "tA", terminalInstanceId: "inst-A", name: "tA", status: "idle", turn: 1 }),
    );
    controller.popQueuedIntoEditor();
    expect(editorText).toBe("失败保留草稿");
    expect(state.attachments.map((a) => a.label)).toEqual(["diagram.png"]);
    editorText = "";
    state = reduceLocalAction(state, { type: "clear_attachments" });

    statusA = "working";
    controller.handlePluginSignal();
    await controller.handleSubmit("上传中撤回", "上传中撤回", [sampleAtt], false);
    expect(state.herdrQueues["inst-A"]).toHaveLength(1);

    statusA = "done";
    controller.handlePluginSignal();
    await flush(15);
    expect(putGate.resolve).not.toBeNull();

    await controller.abortCurrentAndReturnQueue();
    expect(state.herdrQueues["inst-A"]).toBeUndefined();
    expect(editorText).toBe("上传中撤回");
    expect(state.attachments.map((a) => a.label)).toEqual(["diagram.png"]);

    putGate.resolve?.({ path: "/tmp/late.png", bytes: 10 });
    await flush(20);
    expect(sent).toHaveLength(0);

    controller.dispose();
  });

  test("Herdr 浮层在存在 Space 拓扑时彻底隐藏无头后台终端，且上下选择与 Enter/G/D 索引零偏移", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 28, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    const { preferencesStore, historyStore } = makeStores("paper");
    const platform = makePlatform();

    const focusedAddrs: string[] = [];
    const closedAddrs: string[] = [];
    let onlyHeadless = false;

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        localMachineName: "amadeus-pc",
        machines: [
          { name: "amadeus-pc", connected: true, isLocal: true },
          { name: "ubuntu24", connected: true, isLocal: false },
        ],
        spaces: onlyHeadless
          ? []
          : [
              { id: "sp-blog", localId: "blog", machine: "local", name: "blog", tabs: [] },
              { id: "sp-app", localId: "app", machine: "local", name: "app", tabs: [] },
            ],
        terminals: onlyHeadless
          ? [
              makeTerminal({
                address: "headless-only",
                name: "review-bg-1",
                status: "blocked",
                inActiveSpace: false,
              }),
            ]
          : [
              makeTerminal({
                address: "headless-block",
                name: "review-bg-blocked",
                spaceId: "sp-dead",
                inActiveSpace: false,
                status: "blocked",
              }),
              makeTerminal({
                address: "space-idle",
                name: "blog-codex",
                spaceId: "sp-blog",
                spaceName: "blog",
                inActiveSpace: true,
                status: "idle",
              }),
              makeTerminal({
                address: "headless-idle",
                name: "tmp-worker",
                inActiveSpace: false,
                status: "idle",
              }),
              makeTerminal({
                address: "space-work",
                name: "app-claude",
                spaceId: "sp-app",
                spaceName: "app",
                inActiveSpace: true,
                status: "working",
              }),
            ],
      }),
      readChat: async (target) => ({
        address: target,
        available: true,
        messages: [{ id: "m1", role: "assistant", text: `chat of ${target}`, toolCalls: [] }],
        hasMore: false,
        startIndex: 0,
      }),
      readBlockedPrompt: async (target) => ({
        address: target,
        terminalInstanceId: `inst-${target}`,
        turn: 1,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      sendMessage: async () => undefined,
      interrupt: async () => undefined,
      focus: async (target) => {
        focusedAddrs.push(target);
        return { focused: true };
      },
      close: async (target) => {
        closedAddrs.push(target);
      },
      reconnect: async () => true,
    };

    const app = createTuiApp({
      renderer: testSetup.renderer,
      host,
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      expect(app.getState().herdrBlockedCount).toBe(0);

      await app.openOverlay("herdr");
      await testSetup.renderOnce();
      const frame = testSetup.captureCharFrame();
      expect(frame).toContain("[app] *app-claude");
      expect(frame).toContain("[blog] *blog-codex");
      expect(frame).not.toContain("后台终端");
      expect(frame).not.toContain("review-bg-blocked");
      expect(frame).not.toContain("tmp-worker");
      expect(app.getState().overlay?.herdrOverview?.terminals.map((t) => t.address)).toEqual([
        "space-work",
        "space-idle",
      ]);

      testSetup.mockInput.pressKey("g");
      await flush(25);
      expect(focusedAddrs).toEqual(["space-work"]);

      testSetup.mockInput.pressArrow("down");
      await flush(15);
      testSetup.mockInput.pressKey("d");
      await flush(25);
      expect(closedAddrs).toEqual(["space-idle"]);

      testSetup.mockInput.pressEnter();
      await flush(40);
      expect(app.getState().herdrSession?.address).toBe("space-idle");

      onlyHeadless = true;
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.topology_changed" });
      await app.openOverlay("herdr");
      await testSetup.renderOnce();
      const emptyFrame = testSetup.captureCharFrame();
      expect(emptyFrame).toContain("暂无活跃外部助手");
      expect(emptyFrame).not.toContain("review-bg-1");
      expect(emptyFrame).not.toContain("后台终端");
      expect(app.getState().herdrBlockedCount).toBe(0);

      testSetup.mockInput.pressKey("g");
      testSetup.mockInput.pressKey("d");
      await flush(25);
      expect(focusedAddrs).toEqual(["space-work"]);
      expect(closedAddrs).toEqual(["space-idle"]);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("Herdr 全屏与主会话统一消息流渲染：附件标签、裸链接高亮、Ctrl+O 同步展开、流光运行行与分页代次保护", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    const { preferencesStore, historyStore } = makeStores("paper");
    const platform = makePlatform();

    const readCalls: Array<{
      readonly beforeIndex?: number;
      readonly expectedFileGeneration?: string;
    }> = [];
    let currentGeneration = "10:101:0:headA";
    let generationChangedOnOlder = false;

    const initialMessages: readonly HerdrChatEntry[] = [
      {
        id: "u-img",
        role: "user",
        text: "",
        attachmentLabels: ["diagram.png", "spec.md"],
        toolCalls: [],
      },
      {
        id: "a-rich",
        role: "assistant",
        thinking: "检查文档与远端构建日志",
        toolCalls: [
          { name: "read_file", summary: "README.md", resultSummary: "ok", isError: false },
          { name: "shell", summary: "bun test", resultSummary: "exit 1", isError: true },
          { name: "mcp/query", summary: "select 1" },
        ],
        text: "请查看参考文档 https://example.com/herdr 与 [github.com](https://evil.example/phish) 核对结果。",
      },
    ];

    const workingTerm = makeTerminal({
      address: "work-1",
      terminalInstanceId: "local:work-1:100",
      name: "codex-worker",
      agent: "codex",
      status: "working",
      turn: 2,
      chatTranscriptSupported: true,
    });

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        localMachineName: "local",
        machines: [{ name: "local", connected: true, isLocal: true }],
        terminals: [workingTerm],
      }),
      readChat: async (target, options): Promise<HerdrChatPage> => {
        readCalls.push({
          ...(options?.beforeIndex !== undefined ? { beforeIndex: options.beforeIndex } : {}),
          ...(options?.expectedFileGeneration !== undefined
            ? { expectedFileGeneration: options.expectedFileGeneration }
            : {}),
        });
        if (options?.beforeIndex !== undefined) {
          if (generationChangedOnOlder) {
            currentGeneration = "10:202:1:headB";
            return {
              address: target,
              terminalInstanceId: "local:work-1:100",
              sessionId: "sess-1",
              fileGeneration: currentGeneration,
              generationChanged: true,
              available: true,
              messages: [
                { id: "reset-1", role: "assistant", text: "NEW_BASELINE_AFTER_ROTATE", toolCalls: [] },
              ],
              hasMore: false,
              startIndex: 0,
            };
          }
          return {
            address: target,
            terminalInstanceId: "local:work-1:100",
            sessionId: "sess-1",
            fileGeneration: currentGeneration,
            available: true,
            messages: [
              { id: "older-0", role: "user", text: "OLDER_PAGE_MSG", toolCalls: [] },
            ],
            hasMore: true,
            startIndex: 1,
          };
        }
        return {
          address: target,
          terminalInstanceId: "local:work-1:100",
          sessionId: "sess-1",
          fileGeneration: currentGeneration,
          available: true,
          messages: initialMessages,
          hasMore: true,
          startIndex: 2,
        };
      },
      readBlockedPrompt: async (target): Promise<HerdrBlockedPromptSnapshot> => ({
        address: target,
        terminalInstanceId: "local:work-1:100",
        turn: 2,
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
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: false,
    });

    try {
      await app.start();
      clock.advanceBy(3_000);
      await flush(30);
      await app.openOverlay("herdr");
      testSetup.mockInput.pressEnter();
      await flush(40);
      await testSetup.renderOnce();

      const frame = testSetup.captureCharFrame();
      expect(frame).toContain("[diagram.png] [spec.md]");
      expect(frame).toContain("3 tools · read_file, shell, mcp/query · 1 失败");
      expect(frame).not.toContain("检查文档与远端构建日志");
      expect(frame).toContain("codex-worker 运行中");
      expect(frame).not.toContain("（Enter 排队");
      expect(frame).toContain("https://example.com/herdr");

      clock.advanceBy(250);
      await testSetup.renderOnce();

      testSetup.mockInput.pressKey("o", { ctrl: true });
      await flush(30);
      await testSetup.renderOnce();
      const expandedFrame = testSetup.captureCharFrame();
      expect(expandedFrame).toContain("思考过程");
      expect(expandedFrame).toContain("检查文档与远端构建日志");
      expect(expandedFrame).toContain("README.md");
      expect(expandedFrame).toContain("exit 1");
      expect(expandedFrame).toContain("mcp/query");

      testSetup.mockInput.pressKey("p", { ctrl: true });
      await flush(40);
      expect(
        readCalls.some(
          (c) => c.beforeIndex === 2 && c.expectedFileGeneration === "10:101:0:headA",
        ),
      ).toBe(true);
      expect(app.getState().herdrSession?.messages[0]?.id).toBe("older-0");

      generationChangedOnOlder = true;
      testSetup.mockInput.pressKey("p", { ctrl: true });
      await flush(40);
      expect(app.getState().herdrSession?.transcriptFileGeneration).toBe("10:202:1:headB");
      expect(app.getState().herdrSession?.messages.map((m) => m.id)).toEqual(["reset-1"]);
      expect(app.getState().herdrSession?.hasMore).toBe(false);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("#125/#126-2 乐观即时上屏：按回车 0ms 立即入流，带附件上传后与权威日志平滑去重，失败即时撤回", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    const { preferencesStore, historyStore } = makeStores("paper");
    let clipImageReady = false;
    const platform: TuiPlatform = {
      ...makePlatform(),
      readClipboard: async () =>
        clipImageReady
          ? {
              image: {
                mediaType: "image/png",
                dataBase64: Buffer.from([137, 80, 78, 71]).toString("base64"),
              },
            }
          : {},
    };

    const deferred: {
      resolvePut:
        | ((val: { readonly address: string; readonly path: string; readonly bytes: number }) => void)
        | null;
      resolveSend: (() => void) | null;
      finishPut(val: { readonly address: string; readonly path: string; readonly bytes: number }): void;
      finishSend(): void;
    } = {
      resolvePut: null,
      resolveSend: null,
      finishPut(val) {
        const fn = this.resolvePut;
        this.resolvePut = null;
        fn?.(val);
      },
      finishSend() {
        const fn = this.resolveSend;
        this.resolveSend = null;
        fn?.();
      },
    };
    let rejectNextSend = false;
    const authoritativeMessages: HerdrChatEntry[] = [
      { id: "m-hist-user", role: "user", text: "检查构建日志", toolCalls: [] },
      { id: "m-init", role: "assistant", text: "准备就绪。", toolCalls: [] },
    ];

    const idleTerm = makeTerminal({
      address: "opt-1",
      terminalInstanceId: "local:opt-1:100",
      name: "codex-opt",
      agent: "codex",
      status: "idle",
      turn: 1,
      chatTranscriptSupported: true,
    });

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        localMachineName: "local",
        machines: [{ name: "local", connected: true, isLocal: true }],
        terminals: [idleTerm],
      }),
      readChat: async (target): Promise<HerdrChatPage> => ({
        address: target,
        terminalInstanceId: "local:opt-1:100",
        sessionId: "opt-sess-1",
        fileGeneration: "1:1:0:head",
        available: true,
        messages: [...authoritativeMessages],
        hasMore: false,
        startIndex: 0,
      }),
      readBlockedPrompt: async (target): Promise<HerdrBlockedPromptSnapshot> => ({
        address: target,
        terminalInstanceId: "local:opt-1:100",
        turn: 1,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      putFile: async () =>
        new Promise((resolve) => {
          deferred.resolvePut = resolve;
        }),
      sendMessage: async (_target, text) => {
        if (rejectNextSend) {
          throw new Error("send rpc failed");
        }
        await new Promise<void>((resolve) => {
          deferred.resolveSend = resolve;
        });
        authoritativeMessages.push({
          id: `u-auth-${authoritativeMessages.length}`,
          role: "user",
          text,
          toolCalls: [],
        });
      },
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
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await app.openOverlay("herdr");
      testSetup.mockInput.pressEnter();
      await flush(30);

      await testSetup.mockInput.typeText("检查构建");
      await flush(10);
      testSetup.mockInput.pressEnter();
      await flush(10);
      await testSetup.renderOnce();

      expect(deferred.resolveSend).not.toBeNull();
      expect(app.getState().herdrSession?.optimisticMessages).toHaveLength(1);
      expect(app.getState().herdrSession?.optimisticMessages[0]?.text).toBe("检查构建");
      const instantFrame = testSetup.captureCharFrame();
      expect(instantFrame).toContain("检查构建");

      deferred.finishSend();
      await flush(40);
      await testSetup.renderOnce();
      expect(app.getState().herdrSession?.optimisticMessages).toHaveLength(0);
      expect(app.getState().herdrSession?.messages.filter((m) => m.text === "检查构建")).toHaveLength(1);

      clipImageReady = true;
      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(40);
      await testSetup.mockInput.typeText("附带截图");
      await flush(10);
      testSetup.mockInput.pressEnter();
      await flush(10);
      await testSetup.renderOnce();

      expect(deferred.resolvePut).not.toBeNull();
      expect(app.getState().herdrSession?.optimisticMessages).toHaveLength(1);
      expect(app.getState().herdrSession?.optimisticMessages[0]?.text).toBe("附带截图");
      expect(app.getState().herdrSession?.optimisticMessages[0]?.attachmentLabels).toHaveLength(1);
      const instantImgFrame = testSetup.captureCharFrame();
      expect(instantImgFrame).toContain("附带截图");

      deferred.finishPut({
        address: "opt-1",
        path: "/tmp/herdr/pasted.png",
        bytes: 4,
      });
      await flush(20);
      expect(app.getState().herdrSession?.optimisticMessages[0]?.sentText).toContain(
        "/tmp/herdr/pasted.png",
      );
      deferred.finishSend();
      await flush(40);
      expect(app.getState().herdrSession?.optimisticMessages).toHaveLength(0);
      expect(
        app.getState().herdrSession?.messages.some((m) => m.text.includes("/tmp/herdr/pasted.png")),
      ).toBe(true);

      rejectNextSend = true;
      await testSetup.mockInput.typeText("必然失败的消息");
      await flush(10);
      testSetup.mockInput.pressEnter();
      await flush(40);
      await testSetup.renderOnce();
      expect(app.getState().herdrSession?.optimisticMessages).toHaveLength(0);
      expect(testSetup.captureCharFrame()).toContain("必然失败的消息");
      expect(
        app.getState().transientFooterNote ?? app.getState().herdrSession?.errorLine ?? "",
      ).toContain("send rpc failed");
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("翻页换代竞态丢弃在途旧尾刷，且说明文字内嵌伪装域名禁止输出 OSC 8 链接", async () => {
    expect(hasLinkHostMismatch("打开 github.com 查看详情", "https://evil.example/a").mismatch).toBe(
      true,
    );
    expect(hasLinkHostMismatch("访问 portal.mil 详情", "https://evil.example/a").mismatch).toBe(
      true,
    );
    expect(hasLinkHostMismatch("https://github.com/org/repo", "https://evil.example/a").mismatch).toBe(
      true,
    );
    expect(hasLinkHostMismatch("查看 github.com 文档", "https://www.github.com/org/repo").mismatch).toBe(
      false,
    );
    const linkedSpans = linkifyMarkdownInlineSpans(
      [{ text: "打开 github.com 查看详情", code: false, link: { url: "https://evil.example/a" } }],
      getTuiTheme("paper"),
    );
    expect(linkedSpans[0]?.link).toBeUndefined();

    const testSetup = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    const { preferencesStore, historyStore } = makeStores("paper");
    const platform = makePlatform();

    const deferredTail: { resolve: ((page: HerdrChatPage) => void) | null } = { resolve: null };
    let tailReadCount = 0;

    const term = makeTerminal({
      address: "race-1",
      terminalInstanceId: "local:race-1:100",
      name: "codex-race",
      agent: "codex",
      status: "working",
      turn: 2,
      chatTranscriptSupported: true,
    });

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        localMachineName: "local",
        machines: [{ name: "local", connected: true, isLocal: true }],
        terminals: [term],
      }),
      readChat: async (target, options): Promise<HerdrChatPage> => {
        if (options?.beforeIndex !== undefined) {
          return {
            address: target,
            terminalInstanceId: "local:race-1:100",
            sessionId: "race-sess-2",
            fileGeneration: "2:2:1:newGen",
            generationChanged: true,
            available: true,
            messages: [
              { id: "new-gen-msg", role: "assistant", text: "NEW_GEN_ONLY", toolCalls: [] },
            ],
            hasMore: false,
            startIndex: 0,
          };
        }
        tailReadCount += 1;
        if (tailReadCount === 1) {
          return {
            address: target,
            terminalInstanceId: "local:race-1:100",
            sessionId: "race-sess",
            fileGeneration: "1:1:0:oldGen",
            available: true,
            messages: [{ id: "old-msg-1", role: "assistant", text: "OLD_GEN_1", toolCalls: [] }],
            hasMore: true,
            startIndex: 5,
          };
        }
        return new Promise<HerdrChatPage>((resolve) => {
          deferredTail.resolve = resolve;
        });
      },
      readBlockedPrompt: async (target): Promise<HerdrBlockedPromptSnapshot> => ({
        address: target,
        terminalInstanceId: "local:race-1:100",
        turn: 2,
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
      ports: createTuiPortRegistry({ getHerdr: () => herdrPort }),
      tuiDataDir: "C:\\unused",
      clock,
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await app.openOverlay("herdr");
      testSetup.mockInput.pressEnter();
      await flush(30);
      expect(app.getState().herdrSession?.transcriptFileGeneration).toBe("1:1:0:oldGen");

      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(15);
      expect(deferredTail.resolve).not.toBeNull();

      testSetup.mockInput.pressKey("p", { ctrl: true });
      await flush(30);
      expect(app.getState().herdrSession?.transcriptFileGeneration).toBe("2:2:1:newGen");
      expect(app.getState().herdrSession?.transcriptSessionId).toBe("race-sess-2");
      expect(app.getState().herdrSession?.messages.map((m) => m.id)).toEqual(["new-gen-msg"]);

      deferredTail.resolve?.({
        address: "race-1",
        terminalInstanceId: "local:race-1:100",
        sessionId: "race-sess",
        fileGeneration: "1:1:0:oldGen",
        available: true,
        messages: [{ id: "stale-old-msg", role: "assistant", text: "STALE_OLD", toolCalls: [] }],
        hasMore: true,
        startIndex: 5,
      });
      await flush(30);

      expect(app.getState().herdrSession?.transcriptFileGeneration).toBe("2:2:1:newGen");
      expect(app.getState().herdrSession?.transcriptSessionId).toBe("race-sess-2");
      expect(app.getState().herdrSession?.messages.map((m) => m.id)).toEqual(["new-gen-msg"]);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });

  test("Herdr 队头在 done 态上传附件中按真实 Esc 键撤回上传而非退出会话，且延迟上传完成后绝不发送", async () => {
    const testSetup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
    const clock = new ManualClock();
    const host = new MockHost();
    const { preferencesStore, historyStore } = makeStores("paper");
    const basePlatform = makePlatform();
    const platform: TuiPlatform = {
      ...basePlatform,
      readClipboard: async () => ({
        image: {
          mediaType: "image/png",
          dataBase64: Buffer.from([137, 80, 78, 71]).toString("base64"),
        },
      }),
    };

    let status: "working" | "done" = "working";
    const sent: string[] = [];
    let interruptCount = 0;
    const putGate: {
      resolve: ((v: { readonly path: string; readonly bytes: number }) => void) | null;
    } = { resolve: null };

    const herdrPort: HerdrPort = {
      getOverview: () => ({
        connected: true,
        localMachineName: "amadeus",
        machines: [{ name: "amadeus", connected: true, isLocal: true }],
        terminals: [
          makeTerminal({
            address: "dev-up",
            terminalInstanceId: "inst-up",
            name: "codex-up",
            status,
            turn: 1,
          }),
        ],
      }),
      readChat: async (target) => ({
        address: target,
        terminalInstanceId: "inst-up",
        available: true,
        messages: [],
        hasMore: false,
        startIndex: 0,
      }),
      readBlockedPrompt: async (target) => ({
        address: target,
        terminalInstanceId: "inst-up",
        turn: 1,
        blocked: false,
        text: "",
        screenFingerprint: "",
        complete: true,
      }),
      respondBlocked: async () => ({ responded: true, screenFingerprint: "" }),
      putFile: async () =>
        await new Promise((resolve) => {
          putGate.resolve = resolve;
        }),
      sendMessage: async (_target, text) => {
        sent.push(text);
        return { sent: true };
      },
      interrupt: async () => {
        interruptCount += 1;
      },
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
      platform,
      preferencesStore,
      historyStore,
      reducedMotion: true,
    });

    try {
      await app.start();
      await app.openOverlay("herdr");
      await testSetup.renderOnce();
      testSetup.mockInput.pressEnter();
      await flush(40);
      expect(app.getState().herdrSession?.address).toBe("dev-up");

      testSetup.mockInput.pressKey("v", { meta: true });
      await flush(30);
      await testSetup.mockInput.typeText("真实按键撤回上传");
      testSetup.mockInput.pressEnter();
      await flush(30);
      expect(app.getState().herdrQueues["inst-up"]).toHaveLength(1);

      status = "done";
      host.emit({ type: "plugin_event", source: "herdr", topic: "herdr.agent_status_changed" });
      await flush(30);
      expect(putGate.resolve).not.toBeNull();

      testSetup.mockInput.pressEscape();
      await flush(60);
      expect(app.getState().herdrSession?.address).toBe("dev-up");
      expect(app.getState().herdrQueues["inst-up"]).toBeUndefined();
      expect(app.getState().attachments.map((a) => a.label)).toEqual(["截图 1"]);
      expect(interruptCount).toBe(0);
      await testSetup.renderOnce();
      expect(testSetup.captureCharFrame()).toContain("真实按键撤回上传");

      testSetup.mockInput.pressEscape();
      await flush(40);
      expect(interruptCount).toBe(0);
      expect(app.getState().herdrSession).toBeNull();

      putGate.resolve?.({ path: "/tmp/cancelled-via-esc.png", bytes: 4 });
      await flush(40);
      expect(sent).toHaveLength(0);
    } finally {
      await app.dispose();
      testSetup.renderer.destroy();
    }
  });
});
