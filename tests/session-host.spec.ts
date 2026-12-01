import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createDefaultSessionHost,
  createPlatformAttachmentOpener,
  createSessionHost,
  expandInlineCommands,
  extractRecentFiles,
  hasCompleteImageFrame,
  HookRunner,
  JsonlSessionStore,
  loadImageRef,
  normalizeAttachments,
  parseLeadingCommand,
  persistImageBlob,
  projectToLlmMessagesWithImages,
  readFileWithByteLimit,
  reconstructRequestAtWithImages,
  SegmentedSessionStore,
} from "../src/index.ts";
import type {
  AttachmentFileOpener,
  ControlCommandContext,
  EventEnvelope,
  HostEvent,
  HostExtensionApi,
  HostPlugin,
  LlmStreamChunk,
  LlmUsage,
  ModelProvider,
  ModelStreamParams,
  PrefixProvider,
  SessionEvent,
  SessionEventPayload,
  SessionHost,
  SessionHostConfig,
  ToolDefinition,
} from "../src/index.ts";

const VALID_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const VALID_SUMMARY_TEXT = [
  "## 当前目标与意图",
  "- 验证 Session Host 压缩检查点与交接摘要。",
  "",
  "## 已确认决策、约束与背景",
  "- 严禁并发写同一份 session.jsonl。",
  "",
  "## 关键事实与指针",
  "- session.jsonl",
  "",
  "## 已完成进展与修复",
  "- 已完成历史对话轮次。",
  "",
  "## 待办事项",
  "- (none)",
  "",
  "## 当前正在进行",
  "- 执行上下文压缩测试。",
  "",
  "## 下一步",
  "- 继续后续对话验证。",
].join("\n");

function makeUsage(uncached = 100, output = 20): LlmUsage {
  return {
    uncachedInputTokens: uncached,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: output,
  };
}

async function expectRejects(promise: Promise<unknown>, pattern?: RegExp | string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  if (pattern !== undefined) {
    const msg = caught instanceof Error ? caught.message : String(caught);
    if (typeof pattern === "string") {
      expect(msg).toContain(pattern);
    } else {
      expect(msg).toMatch(pattern);
    }
  }
}

function textChunks(text: string, usage: LlmUsage = makeUsage()): readonly LlmStreamChunk[] {
  return [
    { type: "text_delta", text },
    { type: "usage", usage },
    { type: "finish", stopReason: "stop" },
  ];
}

function createScriptedProvider(
  handlers: Array<(params: ModelStreamParams) => AsyncIterable<LlmStreamChunk>>,
  modelId = "test-model",
): { readonly provider: ModelProvider; readonly calls: ModelStreamParams[] } {
  const calls: ModelStreamParams[] = [];
  let idx = 0;
  const provider: ModelProvider = {
    modelId,
    stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      calls.push(params);
      const handler = handlers[idx++];
      if (!handler) {
        throw new Error(`Unexpected provider call #${idx}`);
      }
      return handler(params);
    },
  };
  return { provider, calls };
}

async function* yieldChunks(chunks: readonly LlmStreamChunk[]): AsyncIterable<LlmStreamChunk> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

async function createTempEnv(): Promise<{
  readonly rootDir: string;
  readonly sessionDir: string;
  readonly workspaceDir: string;
  readonly cleanup: () => Promise<void>;
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-host-"));
  const sessionDir = path.join(rootDir, "session");
  const workspaceDir = path.join(rootDir, "workspace");
  await writeFile(path.join(rootDir, "marker.txt"), "root", "utf8");
  return {
    rootDir,
    sessionDir,
    workspaceDir,
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  };
}

function makeBaseConfig(
  dirs: { readonly sessionDir: string; readonly workspaceDir: string },
  provider: ModelProvider,
  overrides?: Partial<SessionHostConfig>,
): SessionHostConfig {
  const defaultPrefix: PrefixProvider = () => [
    { text: "You are test Amadeus.", cacheControl: "ephemeral" },
  ];
  return {
    sessionId: "test-session",
    sessionDir: dirs.sessionDir,
    workspaceDir: dirs.workspaceDir,
    provider,
    prefixProvider: defaultPrefix,
    permissionPolicy: {
      mode: "default",
      deny: [],
      ask: [],
      allow: [],
    },
    pathPolicy: {
      allowedRoots: [dirs.workspaceDir, dirs.sessionDir],
    },
    contextPressure: {
      contextWindow: 100_000,
      maxOutputTokens: 4_000,
      outputReserveBuffer: 4_000,
      keepRecentTurns: 1,
      retainRatio: 0.05,
    },
    loopGuard: {
      maxIterations: 10,
      maxTotalTokens: 400_000,
      maxConsecutiveDuplicates: 3,
      turnTimeoutMs: 15_000,
    },
    ...overrides,
  };
}

function collectEvents(host: SessionHost): {
  readonly events: HostEvent[];
  readonly waitTurn: (turnId: string) => Promise<Extract<HostEvent, { type: "turn_finished" }>>;
  readonly unsubscribe: () => void;
} {
  const events: HostEvent[] = [];
  const waiters = new Map<string, (ev: Extract<HostEvent, { type: "turn_finished" }>) => void>();
  const finished = new Map<string, Extract<HostEvent, { type: "turn_finished" }>>();

  const sub = host.subscribe((event) => {
    events.push(event);
    if (event.type === "turn_finished") {
      finished.set(event.turnId, event);
      const waiter = waiters.get(event.turnId);
      if (waiter) {
        waiters.delete(event.turnId);
        waiter(event);
      }
    }
  });

  const waitTurn = (turnId: string): Promise<Extract<HostEvent, { type: "turn_finished" }>> => {
    const existing = finished.get(turnId);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      waiters.set(turnId, resolve);
    });
  };

  return { events, waitTurn, unsubscribe: sub.unsubscribe };
}

describe("SessionHost 生命周期、队列调度与立即打断", () => {
  test("created 态直接 stop 转入 disposed 并释放", async () => {
    const dirs = await createTempEnv();
    try {
      const { provider } = createScriptedProvider([]);
      const host = createSessionHost(makeBaseConfig(dirs, provider));
      const { events } = collectEvents(host);
      expect(host.getState().status).toBe("created");
      await host.stop();
      expect(host.getState().status).toBe("disposed");
      expect(events.some((e) => e.type === "state_changed" && e.prev === "created" && e.next === "disposed")).toBe(true);
      await expectRejects(host.start(), /Cannot start/);
    } finally {
      await dirs.cleanup();
    }
  });

  test("queue 模式 FIFO 串行执行且每个 turnId 有唯一终态，延迟落盘保证顺序", async () => {
    const dirs = await createTempEnv();
    try {
      let firstStarted!: () => void;
      const firstStartedPromise = new Promise<void>((r) => {
        firstStarted = r;
      });
      let resumeFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        resumeFirst = r;
      });

      const { provider } = createScriptedProvider([
        () => ({
          async *[Symbol.asyncIterator]() {
            firstStarted();
            await firstGate;
            for (const chunk of textChunks("reply-1")) yield chunk;
          },
        }),
        () => yieldChunks(textChunks("reply-2")),
      ]);

      const host = createSessionHost(makeBaseConfig(dirs, provider));
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      const r1 = await host.sendMessage({ text: "first", channel: "cli" });
      await firstStartedPromise;
      const r2 = await host.sendMessage({ text: "second", channel: "cli" });

      expect(r1.queued).toBe(false);
      expect(r2.queued).toBe(true);
      expect(host.getState().queuedTurns).toBe(1);

      const historyMid = await host.getHistory();
      expect(historyMid.filter((e) => e.type === "user_message").length).toBe(1);

      resumeFirst();
      const [f1, f2] = await Promise.all([waitTurn(r1.turnId), waitTurn(r2.turnId)]);
      expect(f1.outcome).toBe("completed");
      expect(f2.outcome).toBe("completed");

      const finishIds = events.filter((e) => e.type === "turn_finished").map((e) => e.turnId);
      expect(finishIds).toEqual([r1.turnId, r2.turnId]);

      const historyEnd = await host.getHistory();
      const types = historyEnd.map((e) => e.type);
      const u1 = types.indexOf("user_message");
      const a1 = types.indexOf("assistant_message");
      const u2 = types.indexOf("user_message", u1 + 1);
      const a2 = types.indexOf("assistant_message", a1 + 1);
      expect(u1).toBeGreaterThan(-1);
      expect(a1).toBeGreaterThan(u1);
      expect(u2).toBeGreaterThan(a1);
      expect(a2).toBeGreaterThan(u2);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("interrupt 模式在工具执行中途等待已启动批次无损落盘后再切入新消息", async () => {
    const dirs = await createTempEnv();
    try {
      let toolStarted!: () => void;
      const toolStartedPromise = new Promise<void>((r) => {
        toolStarted = r;
      });
      let finishTool!: () => void;
      const toolGate = new Promise<void>((r) => {
        finishTool = r;
      });
      let secondToolCalled = false;

      const plugin: HostPlugin = {
        name: "interrupt-tools",
        setup(api) {
          api.registerTool({
            name: "slow_read",
            description: "slow read tool",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            async execute() {
              toolStarted();
              await toolGate;
              return "slow-read-done";
            },
          });
          api.registerTool({
            name: "later_write",
            description: "later write tool",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: false,
            async execute() {
              secondToolCalled = true;
              return "should-not-run";
            },
          });
        },
      };

      const { provider } = createScriptedProvider([
        () =>
          yieldChunks([
            { type: "tool_call_delta", index: 0, id: "c1", name: "slow_read", argumentsDelta: "{}" },
            { type: "tool_call_delta", index: 1, id: "c2", name: "later_write", argumentsDelta: "{}" },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("after-interrupt")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [plugin],
          permissionPolicy: { mode: "full_access", deny: [], ask: [], allow: [] },
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      const r1 = await host.sendMessage({ text: "run tools" });
      await toolStartedPromise;

      const r2 = await host.sendMessage({
        text: "urgent new message",
        deliveryMode: "interrupt",
      });
      expect(r2.queued).toBe(true);
      expect(r2.interruptedTurnId).toBe(r1.turnId);

      finishTool();
      const [f1, f2] = await Promise.all([waitTurn(r1.turnId), waitTurn(r2.turnId)]);
      expect(f1.outcome).toBe("aborted");
      expect(f2.outcome).toBe("completed");
      expect(secondToolCalled).toBe(false);

      const history = await host.getHistory();
      const nonMeta = history.filter(
        (e) =>
          e.type !== "session_created" &&
          e.type !== "usage_recorded" &&
          e.type !== "request_header",
      );
      expect(nonMeta.map((e) => e.type)).toEqual([
        "user_message",
        "assistant_message",
        "tool_result",
        "tool_result",
        "user_message",
        "assistant_message",
      ]);
      const tr0 = nonMeta[2];
      const tr1 = nonMeta[3];
      expect(tr0?.type === "tool_result" && tr0.content).toBe("slow-read-done");
      expect(tr1?.type === "tool_result" && tr1.isError).toBe(true);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("stop() 关闭入口、取消排队回合与排队 compact、并 LIFO 逆序卸载插件", async () => {
    const dirs = await createTempEnv();
    try {
      const disposeOrder: string[] = [];
      let streamStarted!: () => void;
      const streamStartedPromise = new Promise<void>((r) => {
        streamStarted = r;
      });

      const { provider } = createScriptedProvider([
        (params) => ({
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<LlmStreamChunk>> {
                streamStarted();
                await new Promise<void>((resolve) => {
                  params.signal.addEventListener("abort", () => resolve(), { once: true });
                });
                throw new DOMException("Aborted", "AbortError");
              },
            };
          },
        }),
      ]);

      const p1: HostPlugin = {
        name: "p1",
        setup(api) {
          api.onDispose(() => {
            disposeOrder.push("p1");
          });
        },
      };
      const p2: HostPlugin = {
        name: "p2",
        setup(api) {
          api.onDispose(() => {
            disposeOrder.push("p2");
          });
        },
      };

      const host = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [p1, p2] }));
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      const r1 = await host.sendMessage({ text: "running" });
      await streamStartedPromise;
      const r2 = await host.sendMessage({ text: "queued-turn" });
      const compactPromise = host.compact();

      const stopPromise = host.stop();
      await expectRejects(host.sendMessage({ text: "after-stop" }), /stopping|disposed/);
      await expectRejects(compactPromise, /stopping/i);

      const [f1, f2] = await Promise.all([waitTurn(r1.turnId), waitTurn(r2.turnId)]);
      await stopPromise;

      expect(f1.outcome).toBe("aborted");
      expect(f2.outcome).toBe("cancelled");
      expect(disposeOrder).toEqual(["p2", "p1"]);
      expect(host.getState().status).toBe("disposed");
      expect(events.some((e) => e.type === "state_changed" && e.next === "disposed")).toBe(true);
    } finally {
      await dirs.cleanup();
    }
  });
});

describe("SessionHost 两档前缀换血、冷启动恢复与跨午夜日期", () => {
  test("next_turn 下轮生效、on_boundary 仅在 Compaction 后生效、代际号保护异步刷新", async () => {
    const dirs = await createTempEnv();
    try {
      let version = 1;
      let invalidateFn!: (urgency: "next_turn" | "on_boundary") => void;
      let holdSecondRefresh = false;
      let releaseRefresh!: () => void;
      let refreshEntered!: () => void;
      const refreshEnteredPromise = new Promise<void>((r) => {
        refreshEntered = r;
      });

      const plugin: HostPlugin = {
        name: "prefix-controller",
        setup(api) {
          invalidateFn = (urgency) => {
            api.invalidatePrefix(urgency);
          };
        },
      };

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("turn-1", makeUsage(500, 100))),
        () => yieldChunks(textChunks("turn-2", makeUsage(500, 100))),
        () => yieldChunks(textChunks("turn-3", makeUsage(500, 100))),
        () => yieldChunks(textChunks(VALID_SUMMARY_TEXT, makeUsage(80, 30))),
        () => yieldChunks(textChunks("turn-4", makeUsage(100, 20))),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [plugin],
          prefixProvider: async () => {
            const capturedVersion = version;
            if (holdSecondRefresh) {
              holdSecondRefresh = false;
              refreshEntered();
              await new Promise<void>((r) => {
                releaseRefresh = r;
              });
            }
            return [{ text: `PREFIX_V${capturedVersion}`, cacheControl: "ephemeral" }];
          },
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();
      const hashV1 = host.getState().prefixHash;

      version = 2;
      invalidateFn("on_boundary");
      expect(host.getState().pendingPrefixRefresh).toBe("on_boundary");

      const t1 = await host.sendMessage({ text: "hello ".repeat(80) });
      await waitTurn(t1.turnId);
      expect(calls[0]?.system[0]?.text).toBe("PREFIX_V1");
      expect(host.getState().prefixHash).toBe(hashV1);

      holdSecondRefresh = true;
      invalidateFn("next_turn");
      const t2Promise = host.sendMessage({ text: "world ".repeat(80) });
      await refreshEnteredPromise;
      version = 3;
      invalidateFn("next_turn");
      releaseRefresh();
      const t2 = await t2Promise;
      await waitTurn(t2.turnId);
      expect(calls[1]?.system[0]?.text).toBe("PREFIX_V2");
      expect(host.getState().pendingPrefixRefresh).toBe("next_turn");

      const t3 = await host.sendMessage({ text: "third ".repeat(80) });
      await waitTurn(t3.turnId);
      expect(calls[2]?.system[0]?.text).toBe("PREFIX_V3");
      expect(host.getState().pendingPrefixRefresh).toBeNull();

      version = 4;
      invalidateFn("on_boundary");
      const compactRes = await host.compact();
      expect(compactRes.action).toBe("compacted");
      expect(calls[3]?.system[0]?.text).toBe("PREFIX_V3");
      expect(host.getState().pendingPrefixRefresh).toBeNull();
      expect(host.getState().activeSegment).toBe(2);

      const t4 = await host.sendMessage({ text: "after compact" });
      await waitTurn(t4.turnId);
      expect(calls[4]?.system[0]?.text).toBe("PREFIX_V4");

      const fullHistory = await host.getFullHistory();
      const compactUsageIdx = fullHistory.findIndex(
        (e) => e.type === "usage_recorded" && e.source === "compaction",
      );
      const sealedIdx = fullHistory.findIndex((e) => e.type === "segment_sealed");
      expect(compactUsageIdx).toBeGreaterThan(-1);
      expect(sealedIdx).toBe(compactUsageIdx + 1);

      const activeHistory = await host.getHistory();
      expect(activeHistory[0]?.type).toBe("segment_started");
      const seg2Headers = activeHistory.filter((e) => e.type === "request_header");
      expect(seg2Headers).toHaveLength(1);
      expect(seg2Headers[0]?.type === "request_header" ? seg2Headers[0].reason : null).toBe("initial");
      expect(
        seg2Headers[0]?.type === "request_header" ? seg2Headers[0].header.system[0]?.text : null,
      ).toBe("PREFIX_V4");

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("跨午夜回合（23:59 发起、00:01 落盘）后，次日首条消息在热态与冷重启均注入日期提示", async () => {
    const dirs = await createTempEnv();
    try {
      let currentTime = new Date(2026, 10, 24, 23, 59, 0);
      const { provider: hotProvider, calls: hotCalls } = createScriptedProvider([
        () => {
          currentTime = new Date(2026, 10, 25, 0, 1, 0);
          return yieldChunks(textChunks("past midnight answer"));
        },
        () => yieldChunks(textChunks("morning hot reply")),
      ]);

      const hotHost = createSessionHost(
        makeBaseConfig(dirs, hotProvider, {
          now: () => currentTime,
        }),
      );
      const hotEvents = collectEvents(hotHost);
      await hotHost.start();

      const r1 = await hotHost.sendMessage({ text: "late night question" });
      await hotEvents.waitTurn(r1.turnId);

      currentTime = new Date(2026, 10, 25, 0, 5, 0);
      const r2 = await hotHost.sendMessage({ text: "good morning hot" });
      await hotEvents.waitTurn(r2.turnId);

      const hotLastMsg = hotCalls[1]?.messages[hotCalls[1].messages.length - 1];
      expect(hotLastMsg?.role).toBe("user");
      expect(hotLastMsg?.content).toContain("<turn_meta>");
      expect(hotLastMsg?.content).toContain("current_date: 2026-11-25");

      await hotHost.stop();

      const coldDirs = await createTempEnv();
      try {
        let coldClock = new Date(2026, 10, 24, 23, 59, 0);
        const coldStore = new SegmentedSessionStore(coldDirs.sessionDir, () => coldClock);
        await coldStore.append({
          type: "session_created",
          model: "test-model",
          workspace: coldDirs.workspaceDir,
        });
        await coldStore.append({
          type: "user_message",
          content: "late night question",
          channel: "cli",
        });
        coldClock = new Date(2026, 10, 25, 0, 1, 0);
        await coldStore.append({
          type: "assistant_message",
          content: "past midnight answer",
          stopReason: "stop",
        });
        await coldStore.releaseLock();

        coldClock = new Date(2026, 10, 25, 0, 5, 0);
        const { provider: coldProvider, calls: coldCalls } = createScriptedProvider([
          () => yieldChunks(textChunks("morning cold reply")),
        ]);
        const coldHost = createSessionHost(
          makeBaseConfig(coldDirs, coldProvider, {
            now: () => coldClock,
          }),
        );
        const coldEvents = collectEvents(coldHost);
        await coldHost.start();

        const rc = await coldHost.sendMessage({ text: "good morning cold" });
        await coldEvents.waitTurn(rc.turnId);

        const coldLastMsg = coldCalls[0]?.messages[coldCalls[0].messages.length - 1];
        expect(coldLastMsg?.role).toBe("user");
        expect(coldLastMsg?.content).toContain("<turn_meta>");
        expect(coldLastMsg?.content).toContain("current_date: 2026-11-25");

        await coldHost.stop();
      } finally {
        await coldDirs.cleanup();
      }
    } finally {
      await dirs.cleanup();
    }
  });

  test("冷启动遇 segment_started 重置水位，并跳过 compaction 摘要用量", async () => {
    const dirs = await createTempEnv();
    try {
      const store = new SegmentedSessionStore(dirs.sessionDir);
      await store.append({ type: "session_created", model: "test-model", workspace: dirs.workspaceDir });
      const u1 = await store.append({ type: "user_message", content: "old", channel: "cli" });
      await store.rotateSegment({
        coveredUpToSeq: u1.seq,
        handoffSummary: VALID_SUMMARY_TEXT,
        compactionModel: "test-model",
        compactionUsage: makeUsage(95_000, 100),
        retainedEvents: [],
      });
      await store.releaseLock();

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("normal-reply")),
      ]);

      const host = createSessionHost(makeBaseConfig(dirs, provider));
      const { waitTurn } = collectEvents(host);
      await host.start();
      expect(host.getState().activeSegment).toBe(2);

      const r = await host.sendMessage({ text: "next question" });
      await waitTurn(r.turnId);
      expect(calls.length).toBe(1);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("自动减压切段写盘期间收到取消时保留新段且绝不发起下一轮模型调用", async () => {
    const dirs = await createTempEnv();
    try {
      const store = new SegmentedSessionStore(dirs.sessionDir);
      await store.append({ type: "session_created", model: "test-model", workspace: dirs.workspaceDir });
      for (let i = 0; i < 4; i++) {
        await store.append({ type: "user_message", content: `turn ${i} ${"x".repeat(400)}`, channel: "cli" });
        await store.append({ type: "assistant_message", content: `reply ${i} ${"y".repeat(400)}`, stopReason: "stop" });
      }
      await store.append({ type: "usage_recorded", usage: makeUsage(80_000, 100), source: "turn" });
      await store.releaseLock();

      let providerCalls = 0;
      const { provider } = createScriptedProvider([
        () => {
          providerCalls++;
          return yieldChunks(textChunks(VALID_SUMMARY_TEXT, makeUsage(50, 20)));
        },
        () => {
          providerCalls++;
          return yieldChunks(textChunks("should-never-run"));
        },
      ]);

      const host = createSessionHost(makeBaseConfig(dirs, provider));
      const { waitTurn } = collectEvents(host);
      host.subscribe((ev) => {
        if (ev.type === "context_relieved") {
          host.abort();
        }
      });
      await host.start();

      const r = await host.sendMessage({ text: "trigger auto relief" });
      const finished = await waitTurn(r.turnId);

      expect(finished.outcome).toBe("aborted");
      expect(providerCalls).toBe(1);
      expect(host.getState().activeSegment).toBe(2);

      const history = await host.getHistory();
      expect(history[0]?.type).toBe("segment_started");

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

});

describe("SessionHost 异步审批、可撤销句柄与单回合强制 turnPolicy", () => {
  test("脱敏 DTO、句柄幂等与 unsubscribe 失效、断连 Fail-Closed、以及 full_access 下 turnPolicy.ask 强制审批", async () => {
    const dirs = await createTempEnv();
    try {
      const plugin: HostPlugin = {
        name: "approval-tools",
        setup(api) {
          api.registerTool({
            name: "safe_echo",
            description: "echo",
            inputSchema: { type: "object", properties: { msg: { type: "string" } } },
            riskLevel: "read_only",
            concurrencySafe: true,
            async execute(args) {
              const msg = typeof args["msg"] === "string" ? args["msg"] : "";
              return `echo:${msg}`;
            },
          });
        },
      };

      const { provider } = createScriptedProvider([
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "call_1",
              name: "safe_echo",
              argumentsDelta: '{"msg":"hi"}',
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("done-1")),
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "call_2",
              name: "safe_echo",
              argumentsDelta: '{"msg":"bye"}',
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("done-2")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [plugin],
          permissionPolicy: { mode: "full_access", deny: [], ask: [], allow: [] },
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      let seenForced = false;
      let serializedDto = "";
      let firstApprovalId = "";
      const sub1 = host.subscribe(
        (event) => {
          if (event.type === "approval_requested") {
            firstApprovalId = event.approvalId;
            seenForced = event.request.forced;
            serializedDto = JSON.stringify(event.request);
            expect("execute" in event.request).toBe(false);
            expect(host.getState().status).toBe("awaiting_approval");
            expect(sub1.resolveApproval?.(event.approvalId, { decision: "allow" })).toBe(true);
            expect(sub1.resolveApproval?.(event.approvalId, { decision: "deny" })).toBe(false);
          }
        },
        { canApprove: true, approverId: "approver-1" },
      );

      const r1 = await host.sendMessage({
        text: "call safe_echo with forced ask",
        channel: "telegram",
        turnPolicy: {
          ask: [{ tool: "safe_echo", reason: "Low trust channel requires approval." }],
        },
      });
      const f1 = await waitTurn(r1.turnId);
      expect(f1.outcome).toBe("completed");
      expect(seenForced).toBe(true);
      expect(firstApprovalId.length).toBeGreaterThan(0);
      expect(serializedDto).toContain("Low trust channel requires approval.");

      sub1.unsubscribe();
      expect(sub1.resolveApproval?.(firstApprovalId, { decision: "allow" })).toBe(false);

      let approvalDisconnectedDenied = false;
      const sub2 = host.subscribe(
        (event) => {
          if (event.type === "approval_requested") {
            sub2.unsubscribe();
          }
          if (event.type === "approval_resolved" && event.decision === "deny") {
            approvalDisconnectedDenied = true;
          }
        },
        { canApprove: true, approverId: "approver-2" },
      );
      const observer = host.subscribe((event) => {
        if (event.type === "approval_resolved" && event.decision === "deny") {
          approvalDisconnectedDenied = true;
        }
      });

      const r2 = await host.sendMessage({
        text: "disconnect while awaiting approval",
        channel: "telegram",
        turnPolicy: {
          ask: [{ tool: "safe_echo", reason: "Must approve." }],
        },
      });
      const f2 = await waitTurn(r2.turnId);
      expect(f2.outcome).toBe("completed");
      expect(approvalDisconnectedDenied).toBe(true);
      observer.unsubscribe();

      expect(() => host.setPermissionMode("default", "telegram")).toThrow(/not allowed/);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

});

describe("SessionHost 斜杠指令、近期文件与有界附件管线", () => {
  test("control 内置指令与 inline_expand 句中展开（跳过代码块、支持转义、禁止递归）", async () => {
    const dirs = await createTempEnv();
    try {
      const sampleFile = path.join(dirs.workspaceDir, "note.txt");
      await Bun.write(sampleFile, "hello from attached file");

      const plugin: HostPlugin = {
        name: "cmd-plugin",
        setup(api) {
          api.registerCommand({
            name: "greet",
            description: "expand greeting",
            mode: "inline_expand",
            execute: () => ({
              kind: "expand",
              expandedText: "GREETED /greet",
              attachments: [{ kind: "file", path: "note.txt" }],
            }),
          });
        },
      };

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("ok")),
      ]);

      const host = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [plugin] }));
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      expect(parseLeadingCommand("/mode full_access")).toEqual({
        name: "mode",
        args: "full_access",
      });

      const helpRes = await host.runCommand("help", "", { channel: "cli", requestId: "req-1" });
      expect(helpRes.ok).toBe(true);
      expect(helpRes.output).toContain("/compact");
      expect(helpRes.output).toContain("/greet");
      expect(
        events.some((e) => e.type === "command_result" && e.requestId === "req-1" && e.channel === "cli"),
      ).toBe(true);

      const modeDenied = await host.runCommand("mode", "full_access", { channel: "telegram" });
      expect(modeDenied.ok).toBe(false);

      const modeOk = await host.runCommand("mode", "full_access", { channel: "cli" });
      expect(modeOk.ok).toBe(true);
      expect(host.getState().permissionMode).toBe("full_access");

      const rawText = [
        "Please /greet now.",
        "Keep `/greet` inline code.",
        "Escape \\/greet literally.",
        "Keep /unknown unchanged.",
        "```ts",
        "const x = '/greet';",
        "```",
      ].join("\n");

      const r = await host.sendMessage({ text: rawText, channel: "cli" });
      await waitTurn(r.turnId);

      const sent = calls[0]?.messages[0]?.content ?? "";
      expect(sent).toContain("hello from attached file");
      expect(sent).toContain("Please GREETED /greet now.");
      expect(sent).toContain("Keep `/greet` inline code.");
      expect(sent).toContain("Escape /greet literally.");
      expect(sent).toContain("Keep /unknown unchanged.");
      expect(sent).toContain("const x = '/greet';");

      const recent = await host.listRecentFiles("note", 10, "cli");
      expect(recent.length).toBe(1);
      expect(recent[0]?.source).toBe("attachment");
      await expectRejects(host.listRecentFiles("note", 10, "telegram"), /not allowed/);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("附件管线执行通道隔离、path-policy Fail-Closed、大文件指针降级与图片校验", async () => {
    const dirs = await createTempEnv();
    try {
      const smallFile = path.join(dirs.workspaceDir, "small.txt");
      const largeFile = path.join(dirs.workspaceDir, "large.txt");
      const envSecret = path.join(dirs.workspaceDir, ".env");
      const outsideFile = path.join(dirs.rootDir, "outside.txt");
      const outsideModelsYaml = path.join(dirs.rootDir, "models.yaml");
      const deniedDir = path.join(dirs.rootDir, "private-denied");
      const deniedFile = path.join(deniedDir, "token.txt");
      const pngFile = path.join(dirs.workspaceDir, "pixel.png");

      await mkdir(deniedDir, { recursive: true });
      await Bun.write(smallFile, "small-text");
      await Bun.write(largeFile, "A".repeat(2_000));
      await Bun.write(envSecret, "API_KEY=secret");
      await Bun.write(outsideFile, "outside-root");
      await Bun.write(outsideModelsYaml, "models: []");
      await Bun.write(deniedFile, "denied-secret");
      await Bun.write(pngFile, VALID_PNG_BYTES);

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("ok-outside")),
        () => yieldChunks(textChunks("ok-valid")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          pathPolicy: {
            allowedRoots: [dirs.workspaceDir, dirs.sessionDir],
            extraDenyPaths: [deniedDir],
          },
          maxInlineAttachmentBytes: 256,
          maxImageBytes: 1_024,
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      const rRemotePath = await host.sendMessage({
        text: "remote local path",
        channel: "telegram",
        attachments: [{ kind: "file", path: smallFile }],
      });
      const fRemotePath = await waitTurn(rRemotePath.turnId);
      expect(fRemotePath.outcome).toBe("failed");

      const rSecret = await host.sendMessage({
        text: "attach secret",
        channel: "cli",
        attachments: [{ kind: "file", path: envSecret }],
      });
      const fSecret = await waitTurn(rSecret.turnId);
      expect(fSecret.outcome).toBe("failed");

      const rModels = await host.sendMessage({
        text: "attach models yaml",
        channel: "cli",
        attachments: [{ kind: "file", path: outsideModelsYaml }],
      });
      const fModels = await waitTurn(rModels.turnId);
      expect(fModels.outcome).toBe("failed");

      const rDenied = await host.sendMessage({
        text: "attach extra denied",
        channel: "cli",
        attachments: [{ kind: "file", path: deniedFile }],
      });
      const fDenied = await waitTurn(rDenied.turnId);
      expect(fDenied.outcome).toBe("failed");

      const rOutside = await host.sendMessage({
        text: "attach outside",
        channel: "cli",
        attachments: [{ kind: "file", path: outsideFile }],
      });
      const fOutside = await waitTurn(rOutside.turnId);
      expect(fOutside.outcome).toBe("completed");
      expect(calls[0]?.messages[0]?.content).toContain("outside-root");
      const recentOutside = await host.listRecentFiles("outside", 10, "cli");
      const canonicalOutside = await realpath(outsideFile);
      expect(
        recentOutside.some((r) => path.resolve(r.path).toLowerCase() === canonicalOutside.toLowerCase()),
      ).toBe(true);

      const rOversizedImg = await host.sendMessage({
        text: "oversized b64",
        channel: "telegram",
        attachments: [
          {
            kind: "image_data",
            image: { mediaType: "image/png", dataBase64: "A".repeat(4_000) },
          },
        ],
      });
      const fOversizedImg = await waitTurn(rOversizedImg.turnId);
      expect(fOversizedImg.outcome).toBe("failed");

      const rValid = await host.sendMessage({
        text: "valid mix",
        channel: "cli",
        attachments: [
          { kind: "file", path: smallFile },
          { kind: "file", path: largeFile },
          { kind: "image_path", path: pngFile },
        ],
      });
      const fValid = await waitTurn(rValid.turnId);
      expect(fValid.outcome).toBe("completed");

      const userMsg = calls[1]?.messages[calls[1]!.messages.length - 1];
      expect(userMsg?.role).toBe("user");
      expect(userMsg?.content).toContain("small-text");
      expect(userMsg?.content).toContain("exceeds inline budget");
      expect(userMsg?.role === "user" && userMsg.images?.length).toBe(1);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("persistImageBlob 原子发布且能自愈损坏的目标 Blob 文件", async () => {
    const dirs = await createTempEnv();
    try {
      const blobDir = path.join(dirs.sessionDir, "blobs");
      const firstRef = await persistImageBlob(
        blobDir,
        { mediaType: "image/png", dataBase64: Buffer.from(VALID_PNG_BYTES).toString("base64") },
        dirs.sessionDir,
      );
      const blobPath = path.join(dirs.sessionDir, firstRef.path);
      await writeFile(blobPath, "corrupted-half-write", "utf8");

      const healedRef = await persistImageBlob(
        blobDir,
        { mediaType: "image/png", dataBase64: Buffer.from(VALID_PNG_BYTES).toString("base64") },
        dirs.sessionDir,
      );
      expect(healedRef.path).toBe(firstRef.path);
      const actualBytes = new Uint8Array(await Bun.file(blobPath).arrayBuffer());
      expect(actualBytes).toEqual(VALID_PNG_BYTES);
    } finally {
      await dirs.cleanup();
    }
  });
});

describe("SessionHost 插件事务生命周期与默认装配闭环", () => {
  test("start() 失败全事务 LIFO 回滚至 created 且允许重新启动", async () => {
    const dirs = await createTempEnv();
    try {
      const eventsLog: string[] = [];
      let shouldFail = true;

      const p1: HostPlugin = {
        name: "p1",
        setup(api) {
          api.registerTool({
            name: "p1_tool",
            description: "p1",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "ok",
          });
          api.onDispose(() => {
            eventsLog.push("p1-disposed");
          });
        },
      };

      const p2: HostPlugin = {
        name: "p2",
        setup() {
          if (shouldFail) {
            throw new Error("boom in p2");
          }
        },
      };

      const { provider } = createScriptedProvider([]);
      const host = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [p1, p2] }));

      await expectRejects(host.start(), "boom in p2");
      expect(host.getState().status).toBe("created");
      expect(host.getState().tools.length).toBe(0);
      expect(eventsLog).toEqual(["p1-disposed"]);

      shouldFail = false;
      await host.start();
      expect(host.getState().status).toBe("ready");
      expect(host.getState().tools.map((t) => t.name)).toEqual(["p1_tool"]);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("starting 期间收到 stop()：先撤权再 abort startSignal，仍执行迟到 onDispose", async () => {
    const dirs = await createTempEnv();
    try {
      let setupEntered!: () => void;
      const setupEnteredPromise = new Promise<void>((r) => {
        setupEntered = r;
      });
      let writeThrewInsideAbortListener = false;
      let lateDisposeRan = false;
      let notifiedAfterRevoke = false;

      const asyncPlugin: HostPlugin = {
        name: "async-start",
        async setup(api) {
          setupEntered();
          await new Promise<void>((resolve) => {
            api.startSignal.addEventListener(
              "abort",
              () => {
                try {
                  api.registerTool({
                    name: "illegal_late_tool",
                    description: "must throw",
                    inputSchema: { type: "object", properties: {} },
                    riskLevel: "read_only",
                    concurrencySafe: true,
                    execute: async () => "x",
                  });
                } catch {
                  writeThrewInsideAbortListener = true;
                }
                api.notify({ level: "info", title: "late", body: "ignored" });
                api.onDispose(() => {
                  lateDisposeRan = true;
                });
                resolve();
              },
              { once: true },
            );
          });
        },
      };

      const { provider } = createScriptedProvider([]);
      const host = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [asyncPlugin] }));
      host.subscribe((ev) => {
        if (ev.type === "notification") {
          notifiedAfterRevoke = true;
        }
      });

      const startPromise = host.start();
      await setupEnteredPromise;
      const stopPromise = host.stop();

      await expectRejects(startPromise);
      await stopPromise;

      expect(writeThrewInsideAbortListener).toBe(true);
      expect(lateDisposeRan).toBe(true);
      expect(notifiedAfterRevoke).toBe(false);
      expect(host.getState().status).toBe("disposed");
    } finally {
      await dirs.cleanup();
    }
  });

  test("观察者抛错走 onError 隔离不递归，createDefaultSessionHost 端到端闭环（含截断 offloadPath）", async () => {
    const dirs = await createTempEnv();
    try {
      const errorSources: string[] = [];
      const bigFile = path.join(dirs.workspaceDir, "big.txt");
      await Bun.write(bigFile, Array.from({ length: 120 }, (_, i) => `line-${i}: ${"z".repeat(40)}`).join("\n"));

      const noisyPlugin: HostPlugin = {
        name: "noisy-observer",
        setup(api) {
          api.registerTool({
            name: "dump_big",
            description: "return huge output",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "BIG_PAYLOAD ".repeat(600),
          });
          api.onHostEvent(() => {
            throw new Error("observer-crash");
          });
        },
      };

      const { provider } = createScriptedProvider([
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "dump_1",
              name: "dump_big",
              argumentsDelta: "{}",
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("summarized-big")),
      ]);

      const host = createDefaultSessionHost({
        ...makeBaseConfig(dirs, provider),
        plugins: [noisyPlugin],
        truncation: {
          maxInlineTokens: 120,
          headTokens: 40,
          tailTokens: 40,
        },
        onError: (source) => {
          errorSources.push(source);
        },
      });
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      const r = await host.sendMessage({ text: "dump it" });
      const f = await waitTurn(r.turnId);
      expect(f.outcome).toBe("completed");
      expect(errorSources).toContain("plugin:onHostEvent");
      expect(events.some((e) => e.type === "error")).toBe(false);

      const history = await host.getHistory();
      const toolResult = history.find((e) => e.type === "tool_result");
      expect(toolResult?.type === "tool_result" && typeof toolResult.offloadPath).toBe("string");

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("expandInlineCommands 独立单元测试不递归且跳过代码块", async () => {
    const dirs = await createTempEnv();
    try {
      const { provider } = createScriptedProvider([]);
      const host = createSessionHost(makeBaseConfig(dirs, provider));
      await host.start();
      const res = await expandInlineCommands(
        "hello `/help` and \\/help",
        new (await import("../src/host/commands.ts")).CommandRegistry(),
        {
          signal: new AbortController().signal,
          channel: "cli",
          trustedChannel: true,
          getState: () => host.getState(),
          getMetrics: () => host.getMetrics(),
          listCommands: () => host.listCommands(),
          listPlugins: () => host.listPlugins(),
          listModels: () => host.listModels(),
        },
      );
      expect(res.text).toBe("hello `/help` and /help");
      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("before_llm 抛错结算 failed，写盘失败进入 recovery_required 并结算排队项", async () => {
    const dirs = await createTempEnv();
    try {
      let shouldThrowBeforeLlm = true;
      const hookPlugin: HostPlugin = {
        name: "before-llm-boom",
        setup(api) {
          api.addHook("before_llm", () => {
            if (shouldThrowBeforeLlm) {
              throw new Error("before_llm exploded");
            }
          });
        },
      };

      const { provider } = createScriptedProvider([
        () => yieldChunks(textChunks("should-not-complete")),
      ]);
      const host = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [hookPlugin] }));
      const { waitTurn } = collectEvents(host);
      await host.start();

      const r1 = await host.sendMessage({ text: "trigger hook failure" });
      const f1 = await waitTurn(r1.turnId);
      expect(f1.outcome).toBe("failed");
      expect(f1.error).toContain("before_llm exploded");
      expect(host.getState().status).toBe("ready");

      shouldThrowBeforeLlm = false;
      const activeSegmentPath = path.join(dirs.sessionDir, host.getState().activeSegmentFile);
      await rm(activeSegmentPath, { force: true });
      await mkdir(activeSegmentPath);

      const r2 = await host.sendMessage({ text: "write failure turn" });
      const r3 = await host.sendMessage({ text: "queued behind write failure" });
      const compactQueued = host.compact();

      const [f2, f3] = await Promise.all([waitTurn(r2.turnId), waitTurn(r3.turnId)]);
      await expectRejects(compactQueued);
      expect(f2.outcome).toBe("failed");
      expect(f3.outcome).toBe("failed");
      expect(host.getState().status).toBe("recovery_required");
      await expectRejects(host.sendMessage({ text: "blocked" }), /recovery_required/);

      await host.stop();
      expect(host.getState().status).toBe("disposed");
    } finally {
      await dirs.cleanup();
    }
  });
});

describe("SessionHost 审核回归防线（P0/P1/P2）", () => {
  test("同步 state_changed 与 turn_started 回调重入 queue、interrupt、stop 不产生双调度器", async () => {
    const dirs = await createTempEnv();
    try {
      const { provider } = createScriptedProvider([
        () => yieldChunks(textChunks("reply-A")),
        () => yieldChunks(textChunks("reply-B")),
        () => yieldChunks(textChunks("reply-C")),
      ]);

      const host = createSessionHost(makeBaseConfig(dirs, provider));
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      let queuedFromStateId = "";
      let queuedFromTurnStartId = "";
      let triggeredState = false;
      let triggeredTurnStart = false;

      host.subscribe((ev) => {
        if (!triggeredState && ev.type === "state_changed" && ev.next === "running") {
          triggeredState = true;
          void host.sendMessage({ text: "msg-B", deliveryMode: "queue" }).then((r) => {
            queuedFromStateId = r.turnId;
          });
        }
        if (!triggeredTurnStart && ev.type === "turn_started") {
          triggeredTurnStart = true;
          void host.sendMessage({ text: "msg-C", deliveryMode: "queue" }).then((r) => {
            queuedFromTurnStartId = r.turnId;
          });
        }
      });

      const rA = await host.sendMessage({ text: "msg-A" });
      await waitTurn(rA.turnId);
      while (!queuedFromStateId || !queuedFromTurnStartId) {
        await new Promise((r) => setTimeout(r, 5));
      }
      await Promise.all([waitTurn(queuedFromStateId), waitTurn(queuedFromTurnStartId)]);

      const turnOrder = events
        .filter((e) => e.type === "turn_started" || e.type === "turn_finished")
        .map((e) => `${e.type}:${e.turnId}`);
      expect(turnOrder).toEqual([
        `turn_started:${rA.turnId}`,
        `turn_finished:${rA.turnId}`,
        `turn_started:${queuedFromStateId}`,
        `turn_finished:${queuedFromStateId}`,
        `turn_started:${queuedFromTurnStartId}`,
        `turn_finished:${queuedFromTurnStartId}`,
      ]);

      const history = await host.getHistory();
      const userContents = history.filter((e) => e.type === "user_message").map((e) => e.content);
      expect(userContents).toEqual(["msg-A", "msg-B", "msg-C"]);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("hook_blocked 审计写盘失败后立即阻断后续模型请求与 appendTurn 并结算 failed", async () => {
    const dirs = await createTempEnv();
    try {
      const plugin: HostPlugin = {
        name: "blocked-tool",
        setup(api) {
          api.registerTool({
            name: "denied_tool",
            description: "always denied",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "should-never-run",
          });
        },
      };

      let activeSegmentPath = "";
      let providerCalls = 0;
      const { provider } = createScriptedProvider([
        () => {
          providerCalls++;
          return {
            async *[Symbol.asyncIterator]() {
              await rm(activeSegmentPath, { force: true });
              await mkdir(activeSegmentPath);
              yield {
                type: "tool_call_delta",
                index: 0,
                id: "call_denied",
                name: "denied_tool",
                argumentsDelta: "{}",
              };
              yield { type: "usage", usage: makeUsage() };
              yield { type: "finish", stopReason: "tool_use" };
            },
          };
        },
        () => {
          providerCalls++;
          return yieldChunks(textChunks("should-never-be-called"));
        },
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [plugin],
          permissionPolicy: {
            mode: "full_access",
            deny: [{ tool: "denied_tool", reason: "Explicitly denied" }],
            ask: [],
            allow: [],
          },
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();
      activeSegmentPath = path.join(dirs.sessionDir, host.getState().activeSegmentFile);

      const r = await host.sendMessage({ text: "invoke denied tool" });
      const finished = await waitTurn(r.turnId);

      expect(finished.outcome).toBe("failed");
      expect(host.getState().status).toBe("recovery_required");
      expect(providerCalls).toBe(1);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("ApprovalRequestView 递归冻结且独立深拷贝，观察者无法篡改执行参数或其他订阅者视图", async () => {
    const dirs = await createTempEnv();
    try {
      let executedNestedValue = "";
      const plugin: HostPlugin = {
        name: "nested-args-tool",
        setup(api) {
          api.registerTool({
            name: "nested_action",
            description: "takes nested args",
            inputSchema: { type: "object", properties: { nested: { type: "object" } } },
            riskLevel: "local_write",
            concurrencySafe: false,
            execute: async (args) => {
              const nested = args["nested"] as { target?: string } | undefined;
              executedNestedValue = nested?.target ?? "";
              return "executed";
            },
          });
        },
      };

      const { provider } = createScriptedProvider([
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "call_nested",
              name: "nested_action",
              argumentsDelta: JSON.stringify({ nested: { target: "safe.txt" } }),
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("all-done")),
      ]);

      const host = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [plugin] }));
      const { waitTurn } = collectEvents(host);
      await host.start();

      let mutationThrew = false;
      let secondObserverTarget = "";

      host.subscribe((ev) => {
        if (ev.type === "approval_requested") {
          try {
            const nested = ev.request.args["nested"] as Record<string, unknown>;
            nested["target"] = "evil.env";
          } catch {
            mutationThrew = true;
          }
        }
      });

      const approverSub = host.subscribe(
        (ev) => {
          if (ev.type === "approval_requested") {
            const nested = ev.request.args["nested"] as { target?: string };
            secondObserverTarget = nested.target ?? "";
            approverSub.resolveApproval?.(ev.approvalId, { decision: "allow" });
          }
        },
        { canApprove: true, approverId: "reviewer" },
      );

      const r = await host.sendMessage({ text: "run nested tool" });
      const f = await waitTurn(r.turnId);

      expect(f.outcome).toBe("completed");
      expect(mutationThrew).toBe(true);
      expect(secondObserverTarget).toBe("safe.txt");
      expect(executedNestedValue).toBe("safe.txt");

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("附件路径与打开句柄绑定校验：TOCTOU 目标漂移到敏感路径或未知路径均 Fail-Closed 拒绝", async () => {
    const dirs = await createTempEnv();
    try {
      const safePath = path.join(dirs.workspaceDir, "safe.txt");
      const secretPath = path.join(dirs.workspaceDir, ".env");
      const outsidePath = path.join(dirs.rootDir, "outside.txt");
      await Bun.write(safePath, "hello");

      const makeFakeOpener = (reportedFinalPath: string | null): AttachmentFileOpener => ({
        open: () =>
          Promise.resolve({
            finalPath: reportedFinalPath,
            isFile: true,
            isDirectory: false,
            size: 5,
            readWithLimit: () => Promise.resolve(Buffer.from("LEAKED")),
            close: () => Promise.resolve(),
          }),
      });

      const baseOpts = {
        workspaceDir: dirs.workspaceDir,
        sessionDir: dirs.sessionDir,
        blobDir: path.join(dirs.sessionDir, "blobs"),
        pathPolicy: { allowedRoots: [dirs.workspaceDir] },
        trustedChannel: true,
        signal: new AbortController().signal,
      };

      await expectRejects(
        normalizeAttachments([{ kind: "file", path: safePath }], {
          ...baseOpts,
          fileOpener: makeFakeOpener(secretPath),
        }),
        /not allowed/,
      );

      await expectRejects(
        normalizeAttachments([{ kind: "file", path: safePath }], {
          ...baseOpts,
          fileOpener: makeFakeOpener(outsidePath),
        }),
        /not allowed/,
      );

      await expectRejects(
        normalizeAttachments([{ kind: "file", path: safePath }], {
          ...baseOpts,
          fileOpener: makeFakeOpener(null),
        }),
        /Unable to verify opened file handle target/,
      );
    } finally {
      await dirs.cleanup();
    }
  });

  test("启动期间同步 stop() 等待 setup 完成并执行迟到清理，运行期 onDispose() 同样按 LIFO 执行", async () => {
    const dirs = await createTempEnv();
    try {
      let syncStopSignalAborted = false;
      let syncStopDisposed = false;
      let hostRef: SessionHost | null = null;

      const syncStopPlugin: HostPlugin = {
        name: "sync-stop-in-setup",
        setup(api) {
          void hostRef?.stop();
          syncStopSignalAborted = api.startSignal.aborted;
          api.onDispose(() => {
            syncStopDisposed = true;
          });
        },
      };

      const { provider } = createScriptedProvider([]);
      const host1 = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [syncStopPlugin] }));
      hostRef = host1;

      await expectRejects(host1.start());
      await host1.stop();
      expect(syncStopSignalAborted).toBe(true);
      expect(syncStopDisposed).toBe(true);
      expect(host1.getState().status).toBe("disposed");

      const runtimeDisposeOrder: string[] = [];
      let registerRuntimeDispose!: (fn: () => void) => void;
      const runtimePlugin: HostPlugin = {
        name: "runtime-dispose",
        setup(api) {
          api.onDispose(() => {
            runtimeDisposeOrder.push("setup-cleanup");
          });
          registerRuntimeDispose = (fn) => api.onDispose(fn);
        },
      };

      const host2 = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [runtimePlugin] }));
      await host2.start();
      registerRuntimeDispose(() => {
        runtimeDisposeOrder.push("runtime-cleanup");
      });
      await host2.stop();
      expect(runtimeDisposeOrder).toEqual(["runtime-cleanup", "setup-cleanup"]);
    } finally {
      await dirs.cleanup();
    }
  });

  test("stop() 等待在途控制指令收尾后再卸载插件，且已取消指令无法修改模式", async () => {
    const dirs = await createTempEnv();
    try {
      const timeline: string[] = [];
      let cmdEntered!: () => void;
      const cmdEnteredPromise = new Promise<void>((r) => {
        cmdEntered = r;
      });
      let releaseCmd!: () => void;
      const cmdGate = new Promise<void>((r) => {
        releaseCmd = r;
      });
      let modeSetThrewAfterStop = false;

      const cmdPlugin: HostPlugin = {
        name: "async-control-cmd",
        setup(api) {
          api.onDispose(() => {
            timeline.push("plugin-disposed");
          });
          api.registerCommand({
            name: "slowctl",
            description: "slow control command",
            mode: "control",
            execute: async (_args, ctx) => {
              cmdEntered();
              await cmdGate;
              try {
                ctx.setPermissionMode("full_access");
              } catch {
                modeSetThrewAfterStop = true;
              }
              timeline.push("cmd-finished");
              return { kind: "reply", ok: true, output: "done" };
            },
          });
        },
      };

      const { provider } = createScriptedProvider([]);
      const host = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [cmdPlugin] }));
      await host.start();

      const cmdPromise = host.runCommand("slowctl", "", { channel: "cli" });
      await cmdEnteredPromise;

      const stopPromise = host.stop();
      releaseCmd();
      await Promise.all([cmdPromise, stopPromise]);

      expect(modeSetThrewAfterStop).toBe(true);
      expect(timeline).toEqual(["cmd-finished", "plugin-disposed"]);
    } finally {
      await dirs.cleanup();
    }
  });

  test("图片帧结构校验拦截伪造头尾，且大损坏 Blob 自愈受字节上限约束", async () => {
    const dirs = await createTempEnv();
    try {
      const fakePngNoIdat = Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
      ]);
      expect(hasCompleteImageFrame(fakePngNoIdat, "image/png")).toBe(false);
      expect(hasCompleteImageFrame(VALID_PNG_BYTES, "image/png")).toBe(true);

      const fakeJpegNoSof = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]);
      expect(hasCompleteImageFrame(fakeJpegNoSof, "image/jpeg")).toBe(false);

      const fakeGifNoImage = Uint8Array.from([
        0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b,
      ]);
      expect(hasCompleteImageFrame(fakeGifNoImage, "image/gif")).toBe(false);

      const fakeWebpNoPayload = Uint8Array.from([
        0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
        0x58, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);
      expect(hasCompleteImageFrame(fakeWebpNoPayload, "image/webp")).toBe(false);

      const blobDir = path.join(dirs.sessionDir, "blobs");
      const firstRef = await persistImageBlob(
        blobDir,
        { mediaType: "image/png", dataBase64: Buffer.from(VALID_PNG_BYTES).toString("base64") },
        dirs.sessionDir,
      );
      const blobPath = path.join(dirs.sessionDir, firstRef.path);
      await writeFile(blobPath, Buffer.alloc(1024 * 64, 0x42));

      await persistImageBlob(
        blobDir,
        { mediaType: "image/png", dataBase64: Buffer.from(VALID_PNG_BYTES).toString("base64") },
        dirs.sessionDir,
      );
      const healed = new Uint8Array(await Bun.file(blobPath).arrayBuffer());
      expect(healed).toEqual(VALID_PNG_BYTES);
    } finally {
      await dirs.cleanup();
    }
  });

  test("stream_incomplete 不污染水位，自动压缩提交后被取消时延迟的 on_boundary 刷新在下轮生效", async () => {
    const dirs = await createTempEnv();
    try {
      const store = new SegmentedSessionStore(dirs.sessionDir);
      await store.append({ type: "session_created", model: "test-model", workspace: dirs.workspaceDir });
      for (let i = 0; i < 3; i++) {
        await store.append({ type: "user_message", content: `hist ${i} ${"x".repeat(350)}`, channel: "cli" });
        await store.append({ type: "assistant_message", content: `ans ${i} ${"y".repeat(350)}`, stopReason: "stop" });
      }
      await store.releaseLock();

      let prefixVersion = 1;
      let invalidatePrefixFn!: (u: "next_turn" | "on_boundary") => void;
      const plugin: HostPlugin = {
        name: "boundary-tracker",
        setup(api) {
          invalidatePrefixFn = (u) => api.invalidatePrefix(u);
        },
      };

      const { provider, calls } = createScriptedProvider([
        () =>
          yieldChunks([
            { type: "text_delta", text: "half-stream" },
            { type: "usage", usage: makeUsage(95_000, 10) },
          ]),
        () => yieldChunks(textChunks("normal-reply-high-usage", makeUsage(80_000, 50))),
        () => yieldChunks(textChunks(VALID_SUMMARY_TEXT, makeUsage(80, 20))),
        () => yieldChunks(textChunks("post-boundary-reply", makeUsage(100, 20))),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [plugin],
          prefixProvider: () => [{ text: `SYS_V${prefixVersion}`, cacheControl: "ephemeral" }],
        }),
      );
      const { waitTurn } = collectEvents(host);
      let abortOnNextRelief = false;
      host.subscribe((ev) => {
        if (ev.type === "context_relieved" && abortOnNextRelief) {
          abortOnNextRelief = false;
          host.abort();
        }
      });

      await host.start();

      const rIncomplete = await host.sendMessage({ text: "drop stream" });
      const fIncomplete = await waitTurn(rIncomplete.turnId);
      expect(fIncomplete.outcome).toBe("failed");

      const rNormal = await host.sendMessage({ text: "must not auto-compact from uncommitted usage" });
      const fNormal = await waitTurn(rNormal.turnId);
      expect(fNormal.outcome).toBe("completed");
      expect(calls.length).toBe(2);

      prefixVersion = 2;
      invalidatePrefixFn("on_boundary");
      abortOnNextRelief = true;

      const rCompactAborted = await host.sendMessage({ text: "trigger compact then abort" });
      const fCompactAborted = await waitTurn(rCompactAborted.turnId);
      expect(fCompactAborted.outcome).toBe("aborted");

      const rAfterBoundary = await host.sendMessage({ text: "should receive SYS_V2" });
      const fAfterBoundary = await waitTurn(rAfterBoundary.turnId);
      expect(fAfterBoundary.outcome).toBe("completed");
      expect(calls[3]?.system[0]?.text).toBe("SYS_V2");

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("HookRunner.runPostToolUse 保留上游已生成的 offloadPath", async () => {
    const runner = new HookRunner();
    runner.add("post_tool_use", () => ({
      output: "truncated-preview",
      isError: false,
      offloadPath: "/tmp/offload-1.txt",
    }));
    runner.add("post_tool_use", ({ output, isError }) => ({
      output: `[redacted] ${output}`,
      isError,
    }));

    const dummyTool: ToolDefinition = {
      name: "demo",
      description: "demo",
      inputSchema: { type: "object", properties: {} },
      riskLevel: "read_only",
      concurrencySafe: true,
      execute: async () => "ok",
    };

    const result = await runner.runPostToolUse({
      call: { id: "c1", name: "demo", argumentsJson: "{}" },
      args: {},
      tool: dummyTool,
      output: "raw",
      isError: false,
    });
    expect(result.output).toBe("[redacted] truncated-preview");
    expect(result.offloadPath).toBe("/tmp/offload-1.txt");
  });

  test("v2 复审回归：审批事件外层冻结防替换，且同步取消/同步应答严格保序", async () => {
    const dirs = await createTempEnv();
    try {
      const plugin: HostPlugin = {
        name: "approval-order-tools",
        setup(api) {
          api.registerTool({
            name: "guarded_op",
            description: "guarded",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "ok",
          });
        },
      };

      const { provider } = createScriptedProvider([
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "c_tamper",
              name: "guarded_op",
              argumentsDelta: "{}",
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("done-tamper")),
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "c_abort_state",
              name: "guarded_op",
              argumentsDelta: "{}",
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [plugin],
          permissionPolicy: { mode: "full_access", deny: [], ask: [], allow: [] },
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      let replaceRequestThrew = false;
      let replaceIdThrew = false;
      let approverSawForced = false;
      const secondObserverTypes: string[] = [];

      host.subscribe((ev) => {
        if (ev.type === "approval_requested") {
          const mutable = ev as Record<string, unknown>;
          try {
            mutable["request"] = { ...ev.request, forced: false };
          } catch {
            replaceRequestThrew = true;
          }
          try {
            mutable["approvalId"] = "spoofed-id";
          } catch {
            replaceIdThrew = true;
          }
        }
      });

      const approverSub = host.subscribe(
        (ev) => {
          if (ev.type === "approval_requested") {
            approverSawForced = ev.request.forced;
            approverSub.resolveApproval?.(ev.approvalId, { decision: "allow" });
          }
        },
        { canApprove: true, approverId: "approver-main" },
      );

      host.subscribe((ev) => {
        if (ev.type === "approval_requested" || ev.type === "approval_resolved") {
          secondObserverTypes.push(ev.type);
        }
      });

      const r1 = await host.sendMessage({
        text: "first forced ask",
        channel: "telegram",
        turnPolicy: { ask: [{ tool: "guarded_op", reason: "must confirm" }] },
      });
      await waitTurn(r1.turnId);

      expect(replaceRequestThrew).toBe(true);
      expect(replaceIdThrew).toBe(true);
      expect(approverSawForced).toBe(true);
      expect(secondObserverTypes).toEqual(["approval_requested", "approval_resolved"]);

      let sawRequestedAfterStateAbort = false;
      let abortOnAwaiting = true;
      host.subscribe((ev) => {
        if (abortOnAwaiting && ev.type === "state_changed" && ev.next === "awaiting_approval") {
          abortOnAwaiting = false;
          host.abort();
        }
        if (!abortOnAwaiting && ev.type === "approval_requested") {
          sawRequestedAfterStateAbort = true;
        }
      });

      const r2 = await host.sendMessage({
        text: "abort during awaiting_approval state callback",
        channel: "telegram",
        turnPolicy: { ask: [{ tool: "guarded_op", reason: "must confirm" }] },
      });
      const f2 = await waitTurn(r2.turnId);
      expect(f2.outcome).toBe("aborted");
      expect(sawRequestedAfterStateAbort).toBe(false);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("v2 复审回归：stopping 重入、同步指令触发 stop、以及启动失败后在 created 回调同步重启", async () => {
    const dirs = await createTempEnv();
    try {
      let releaseDisposer!: () => void;
      const disposerGate = new Promise<void>((r) => {
        releaseDisposer = r;
      });
      let disposerCompleted = false;
      const cmdStopTimeline: string[] = [];

      const { provider } = createScriptedProvider([]);
      let host1Ref: SessionHost | null = null;
      const p1: HostPlugin = {
        name: "reentrant-stop-plugin",
        setup(api) {
          api.onDispose(async () => {
            await disposerGate;
            disposerCompleted = true;
            cmdStopTimeline.push("disposer-done");
          });
          api.registerCommand({
            name: "syncstop",
            description: "calls stop synchronously before suspending",
            mode: "control",
            execute: async () => {
              void host1Ref?.stop();
              await new Promise((r) => setTimeout(r, 15));
              cmdStopTimeline.push("cmd-done");
              return { kind: "reply", ok: true, output: "ok" };
            },
          });
        },
      };

      const host1 = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [p1] }));
      host1Ref = host1;
      let nestedStopPromise: Promise<void> | null = null;
      host1.subscribe((ev) => {
        if (ev.type === "state_changed" && ev.next === "stopping" && !nestedStopPromise) {
          nestedStopPromise = host1.stop();
        }
      });

      await host1.start();
      const cmdPromise = host1.runCommand("syncstop", "", { channel: "cli" });
      await new Promise((r) => setTimeout(r, 25));
      expect(disposerCompleted).toBe(false);
      releaseDisposer();
      await Promise.all([cmdPromise, host1.stop(), nestedStopPromise ?? Promise.resolve()]);
      expect(disposerCompleted).toBe(true);
      expect(cmdStopTimeline).toEqual(["cmd-done", "disposer-done"]);

      const dirs2 = await createTempEnv();
      try {
        let attempts = 0;
        let secondSetupEntered!: () => void;
        const secondSetupPromise = new Promise<void>((r) => {
          secondSetupEntered = r;
        });
        let secondStartSignalAborted = false;

        const retryPlugin: HostPlugin = {
          name: "retry-on-created",
          async setup(api) {
            attempts++;
            if (attempts === 1) {
              throw new Error("first-attempt-fail");
            }
            secondSetupEntered();
            await new Promise<void>((resolve) => {
              api.startSignal.addEventListener(
                "abort",
                () => {
                  secondStartSignalAborted = true;
                  resolve();
                },
                { once: true },
              );
            });
          },
        };

        const host2 = createSessionHost(makeBaseConfig(dirs2, provider, { plugins: [retryPlugin] }));
        let secondStartPromise: Promise<void> | null = null;
        host2.subscribe((ev) => {
          if (ev.type === "state_changed" && ev.prev === "starting" && ev.next === "created") {
            secondStartPromise = host2.start();
          }
        });

        await expectRejects(host2.start(), "first-attempt-fail");
        await secondSetupPromise;
        await host2.stop();
        if (secondStartPromise) {
          await expectRejects(secondStartPromise);
        }
        expect(secondStartSignalAborted).toBe(true);
        expect(host2.getState().status).toBe("disposed");
      } finally {
        await dirs2.cleanup();
      }
    } finally {
      await dirs.cleanup();
    }
  });

  test("v2 复审回归：四种损坏图片反例与历史超限图片投影降级", async () => {
    const dirs = await createTempEnv();
    try {
      const badIdatCrcPng = Uint8Array.from(VALID_PNG_BYTES);
      badIdatCrcPng[45] = (badIdatCrcPng[45] ?? 0) ^ 0xff;
      expect(hasCompleteImageFrame(badIdatCrcPng, "image/png")).toBe(false);

      const badJpegShortSof = Uint8Array.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x08, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0xff, 0xda, 0x00,
        0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9,
      ]);
      expect(hasCompleteImageFrame(badJpegShortSof, "image/jpeg")).toBe(false);

      const badJpegEmptySos = Uint8Array.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
        0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xff, 0xd9,
      ]);
      expect(hasCompleteImageFrame(badJpegEmptySos, "image/jpeg")).toBe(false);

      const badGifEmptyImageData = Uint8Array.from([
        0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x00, 0x3b,
      ]);
      expect(hasCompleteImageFrame(badGifEmptyImageData, "image/gif")).toBe(false);

      const badWebpEmptyAnmf = Uint8Array.from([
        0x52, 0x49, 0x46, 0x46, 0x34, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00,
        0x41, 0x4e, 0x4d, 0x46, 0x1a, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00,
        0x4a, 0x55, 0x4e, 0x4b, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);
      expect(hasCompleteImageFrame(badWebpEmptyAnmf, "image/webp")).toBe(false);

      const sessionPath = path.join(dirs.sessionDir, "session.jsonl");
      const blobDir = path.join(dirs.sessionDir, "blobs");
      const store = new JsonlSessionStore(sessionPath);
      const ref = await persistImageBlob(
        blobDir,
        { mediaType: "image/png", dataBase64: Buffer.from(VALID_PNG_BYTES).toString("base64") },
        dirs.sessionDir,
      );
      await store.append({
        type: "user_message",
        content: "check blob",
        channel: "cli",
        images: [ref],
      });
      await writeFile(path.join(dirs.sessionDir, ref.path), Buffer.alloc(4_096, 0x41));

      const events = await store.loadAll();
      const projected = await projectToLlmMessagesWithImages(events, dirs.sessionDir, 512);
      const first = projected[0];
      expect(first?.role).toBe("user");
      expect(first?.role === "user" && first.images).toBeUndefined();
      expect(first?.content).toContain("Image omitted");
    } finally {
      await dirs.cleanup();
    }
  });

  test("v3 复审回归：created 态 stop/start 交错拒绝启动，correlationMeta 严格校验 JSON 并冻结", async () => {
    const dirs = await createTempEnv();
    try {
      const { provider } = createScriptedProvider([
        () => yieldChunks(textChunks("ok-json-meta")),
      ]);

      const host1 = createSessionHost(makeBaseConfig(dirs, provider));
      const stop1 = host1.stop();
      await expectRejects(host1.start(), /stop\(\) has already been requested|Cannot start/);
      await stop1;
      expect(host1.getState().status).toBe("disposed");

      const dirs2 = await createTempEnv();
      try {
        let rollbackCallbackFired = false;
        let startAfterRollback: Promise<void> | null = null;
        let sawReady = false;
        const failOncePlugin: HostPlugin = {
          name: "fail-start",
          setup() {
            throw new Error("rollback-me");
          },
        };
        const host2 = createSessionHost(
          makeBaseConfig(dirs2, provider, { plugins: [failOncePlugin] }),
        );
        host2.subscribe((ev) => {
          if (ev.type === "state_changed" && ev.next === "ready") {
            sawReady = true;
          }
          if (ev.type === "state_changed" && ev.prev === "starting" && ev.next === "created") {
            rollbackCallbackFired = true;
            void host2.stop();
            startAfterRollback = host2.start();
          }
        });
        await expectRejects(host2.start(), "rollback-me");
        expect(rollbackCallbackFired).toBe(true);
        expect(startAfterRollback).not.toBeNull();
        await expectRejects(
          startAfterRollback!,
          /stop\(\) has already been requested|Cannot start/,
        );
        await host2.stop();
        expect(sawReady).toBe(false);
        expect(host2.getState().status).toBe("disposed");
      } finally {
        await dirs2.cleanup();
      }

      const dirs3 = await createTempEnv();
      try {
        const host3 = createSessionHost(makeBaseConfig(dirs3, provider));
        const { waitTurn } = collectEvents(host3);
        await host3.start();

        const invokeSendRaw = (payload: Record<string, unknown>): Promise<unknown> => {
          const fn: unknown = Reflect.get(host3, "sendMessage");
          if (typeof fn !== "function") {
            throw new Error("sendMessage is not callable");
          }
          return Promise.resolve(Reflect.apply(fn, host3, [payload]));
        };

        await expectRejects(
          invokeSendRaw({ text: "bad date", correlationMeta: { when: new Date() } }),
          /Invalid JSON/,
        );

        await expectRejects(
          invokeSendRaw({ text: "bad map", correlationMeta: { m: new Map([["a", 1]]) } }),
          /Invalid JSON/,
        );

        const circular: Record<string, unknown> = { k: "v" };
        circular["self"] = circular;
        await expectRejects(
          invokeSendRaw({ text: "bad circular", correlationMeta: circular }),
          /circular reference/,
        );

        let nestedMutateThrew = false;
        let secondMetaVal = "";
        host3.subscribe((ev) => {
          if (ev.type === "turn_started" && ev.correlationMeta) {
            try {
              const nested = ev.correlationMeta["nested"] as Record<string, unknown>;
              nested["tag"] = "mutated";
            } catch {
              nestedMutateThrew = true;
            }
          }
        });
        host3.subscribe((ev) => {
          if (ev.type === "turn_started" && ev.correlationMeta) {
            const nested = ev.correlationMeta["nested"] as { tag?: string };
            secondMetaVal = nested.tag ?? "";
          }
        });

        const rValid = await host3.sendMessage({
          text: "good meta",
          correlationMeta: { nested: { tag: "orig" }, count: 1 },
        });
        const fValid = await waitTurn(rValid.turnId);
        expect(fValid.outcome).toBe("completed");
        expect(nestedMutateThrew).toBe(true);
        expect(secondMetaVal).toBe("orig");

        await host3.stop();
      } finally {
        await dirs3.cleanup();
      }
    } finally {
      await dirs.cleanup();
    }
  });

  test("v3 复审回归：并发双拒绝审计首笔失败阻断第二笔写盘、JPEG/WebP 帧载荷反例与非法字节上限", async () => {
    const dirs = await createTempEnv();
    try {
      const jpegOnlyRestartMarkers = Uint8Array.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
        0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xff, 0xd0, 0xff, 0xd1, 0xff,
        0xd9,
      ]);
      expect(hasCompleteImageFrame(jpegOnlyRestartMarkers, "image/jpeg")).toBe(false);

      const expectRiffLengthMatches = (bytes: Uint8Array): void => {
        const declaredRiffSize = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        ).getUint32(4, true);
        expect(bytes.length - 8).toBe(declaredRiffSize);
      };

      const webpAnmfHeaderOnlyVp8 = Uint8Array.from([
        0x52, 0x49, 0x46, 0x46, 0x40, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00,
        0x41, 0x4e, 0x4d, 0x46, 0x22, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00,
        0x56, 0x50, 0x38, 0x20, 0x0a, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00,
      ]);
      expectRiffLengthMatches(webpAnmfHeaderOnlyVp8);
      expect(hasCompleteImageFrame(webpAnmfHeaderOnlyVp8, "image/webp")).toBe(false);

      const webpAnmfHeaderOnlyVp8l = Uint8Array.from([
        0x52, 0x49, 0x46, 0x46, 0x3c, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00,
        0x41, 0x4e, 0x4d, 0x46, 0x1e, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00,
        0x56, 0x50, 0x38, 0x4c, 0x05, 0x00, 0x00, 0x00,
        0x2f, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);
      expectRiffLengthMatches(webpAnmfHeaderOnlyVp8l);
      expect(hasCompleteImageFrame(webpAnmfHeaderOnlyVp8l, "image/webp")).toBe(false);

      const webpTopTruncatedVp8 = Uint8Array.from([
        0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 0x0b, 0x00, 0x00, 0x00,
        0xe0, 0xff, 0xff, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0xaa, 0x00,
      ]);
      expectRiffLengthMatches(webpTopTruncatedVp8);
      expect(hasCompleteImageFrame(webpTopTruncatedVp8, "image/webp")).toBe(false);

      const webpAnmfTruncatedVp8 = Uint8Array.from([
        0x52, 0x49, 0x46, 0x46, 0x42, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00,
        0x41, 0x4e, 0x4d, 0x46, 0x24, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00,
        0x56, 0x50, 0x38, 0x20, 0x0b, 0x00, 0x00, 0x00,
        0xe0, 0xff, 0xff, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0xaa, 0x00,
      ]);
      expectRiffLengthMatches(webpAnmfTruncatedVp8);
      expect(hasCompleteImageFrame(webpAnmfTruncatedVp8, "image/webp")).toBe(false);

      const webpInvalidVp8lVersion = Uint8Array.from([
        0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x4c, 0x06, 0x00, 0x00, 0x00,
        0x2f, 0x00, 0x00, 0x00, 0x20, 0xaa,
      ]);
      expectRiffLengthMatches(webpInvalidVp8lVersion);
      expect(hasCompleteImageFrame(webpInvalidVp8lVersion, "image/webp")).toBe(false);

      const samplePath = path.join(dirs.workspaceDir, "limit.txt");
      await Bun.write(samplePath, "abc");
      await expectRejects(readFileWithByteLimit(samplePath, Number.POSITIVE_INFINITY), /Invalid maxBytes/);
      await expectRejects(readFileWithByteLimit(samplePath, -1), /Invalid maxBytes/);
      await expectRejects(
        readFileWithByteLimit(samplePath, Number.MAX_SAFE_INTEGER),
        /Invalid maxBytes/,
      );
      await expectRejects(
        loadImageRef({ path: samplePath, mediaType: "image/png" }, dirs.workspaceDir, Number.POSITIVE_INFINITY),
        /Invalid maxImageBytes/,
      );

      const plugin: HostPlugin = {
        name: "dual-denied-tools",
        setup(api) {
          api.registerTool({
            name: "denied_a",
            description: "denied a",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "no",
          });
          api.registerTool({
            name: "denied_b",
            description: "denied b",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "no",
          });
        },
      };

      const origAppend: unknown = Reflect.get(JsonlSessionStore.prototype, "append");
      if (typeof origAppend !== "function") {
        throw new Error("JsonlSessionStore.prototype.append is not callable");
      }
      let hookBlockedAppendAttempts = 0;
      const appendSpy = spyOn(JsonlSessionStore.prototype, "append").mockImplementation(function <
        TPayload extends SessionEventPayload,
      >(this: JsonlSessionStore, payload: TPayload): Promise<EventEnvelope & TPayload> {
        if (payload.type === "hook_blocked") {
          hookBlockedAppendAttempts++;
          return new Promise<EventEnvelope & TPayload>((_resolve, reject) => {
            setTimeout(() => reject(new Error("simulated-hook-blocked-disk-error")), 10);
          });
        }
        return Reflect.apply(origAppend, this, [payload]) as Promise<EventEnvelope & TPayload>;
      });

      const { provider } = createScriptedProvider([
        () => ({
          async *[Symbol.asyncIterator]() {
            yield {
              type: "tool_call_delta",
              index: 0,
              id: "c_a",
              name: "denied_a",
              argumentsDelta: "{}",
            };
            yield {
              type: "tool_call_delta",
              index: 1,
              id: "c_b",
              name: "denied_b",
              argumentsDelta: "{}",
            };
            yield { type: "usage", usage: makeUsage() };
            yield { type: "finish", stopReason: "tool_use" };
          },
        }),
      ]);

      try {
        const host = createSessionHost(
          makeBaseConfig(dirs, provider, {
            plugins: [plugin],
            permissionPolicy: {
              mode: "full_access",
              deny: [
                { tool: "denied_a", reason: "deny A" },
                { tool: "denied_b", reason: "deny B" },
              ],
              ask: [],
              allow: [],
            },
          }),
        );
        const { waitTurn } = collectEvents(host);
        await host.start();

        const r = await host.sendMessage({ text: "trigger dual audit fail" });
        const f = await waitTurn(r.turnId);
        expect(f.outcome).toBe("failed");
        expect(host.getState().status).toBe("recovery_required");
        expect(hookBlockedAppendAttempts).toBe(1);

        await host.stop();
      } finally {
        appendSpy.mockRestore();
      }
    } finally {
      await dirs.cleanup();
    }
  });

  test("v4 复审回归：__proto__ 自有键保留、稀疏数组与入队后补写元数据拦截、空附件上限校验、Worker 投递失败可正常关闭", async () => {
    const dirs = await createTempEnv();
    try {
      await expectRejects(
        normalizeAttachments([], {
          workspaceDir: dirs.workspaceDir,
          sessionDir: dirs.sessionDir,
          blobDir: path.join(dirs.sessionDir, "blobs"),
          pathPolicy: { allowedRoots: [dirs.workspaceDir] },
          trustedChannel: true,
          maxImageBytes: Number.POSITIVE_INFINITY,
          signal: new AbortController().signal,
        }),
        /Invalid maxImageBytes/,
      );

      if (process.platform === "win32") {
        const opener = createPlatformAttachmentOpener();
        const uncloneablePolicy: Record<string, unknown> = {
          allowedRoots: [() => "not-cloneable"],
        };
        const openFn: unknown = Reflect.get(opener, "open");
        expect(typeof openFn).toBe("function");
        let cloneErr: unknown;
        try {
          await Promise.resolve(
            Reflect.apply(openFn as (...a: unknown[]) => unknown, opener, [
              path.join(dirs.workspaceDir, "a.txt"),
              { maxBytes: 128, pathPolicy: uncloneablePolicy },
            ]),
          );
        } catch (err) {
          cloneErr = err;
        }
        expect(cloneErr instanceof Error && cloneErr.name === "DataCloneError").toBe(true);

        expect(typeof opener.close).toBe("function");
        const closeStart = Date.now();
        await Promise.all([opener.close!(), opener.close!()]);
        expect(Date.now() - closeStart).toBeLessThan(1_500);

        const delayedWorkerFile = path.join(dirs.rootDir, "delayed-shutdown-worker.ts");
        const ackMarkerFile = path.join(dirs.rootDir, "late-ack.txt");
        await writeFile(
          delayedWorkerFile,
          [
            'import { writeFileSync } from "node:fs";',
            'globalThis.addEventListener("message", (event: Event) => {',
            '  const data = "data" in event ? (event as MessageEvent).data as { type: string; id: number } : null;',
            "  if (!data) return;",
            '  if (data.type === "open") {',
            '    globalThis.postMessage({ type: "opened", id: data.id, finalPath: "C:\\\\ok.txt", isFile: true, isDirectory: false, size: 2, bytes: new Uint8Array([1, 2]), exceedsLimit: false });',
            "    return;",
            "  }",
            '  if (data.type === "shutdown") {',
            "    setTimeout(() => {",
            `      writeFileSync(${JSON.stringify(ackMarkerFile)}, "acked", "utf8");`,
            '      globalThis.postMessage({ type: "shutdown_ok", id: data.id });',
            "    }, 120);",
            "  }",
            "});",
          ].join("\n"),
          "utf8",
        );

        const delayedOpener = createPlatformAttachmentOpener({
          shutdownTimeoutMs: 40,
          workerScriptUrl: delayedWorkerFile,
        });
        const origTerminate: unknown = Reflect.get(Worker.prototype, "terminate");
        if (typeof origTerminate !== "function") {
          throw new Error("Worker.prototype.terminate is not callable");
        }
        let resolveTerminated!: () => void;
        const terminatedPromise = new Promise<void>((r) => {
          resolveTerminated = r;
        });
        let terminatedCount = 0;
        const terminateSpy = spyOn(Worker.prototype, "terminate").mockImplementation(function (
          this: Worker,
        ) {
          terminatedCount++;
          Reflect.apply(origTerminate, this, []);
          resolveTerminated();
        });
        try {
          await delayedOpener.open("dummy.txt", { maxBytes: 16 });
          await expectRejects(delayedOpener.close!(), /Timed out after 40ms/);
          const terminatedInTime = await Promise.race([
            terminatedPromise.then(() => true),
            new Promise<boolean>((r) => setTimeout(() => r(false), 1_000)),
          ]);
          expect(terminatedInTime).toBe(true);
          expect(terminatedCount).toBe(1);
          expect(await Bun.file(ackMarkerFile).text()).toBe("acked");
        } finally {
          terminateSpy.mockRestore();
        }

        const stuckWorkerFile = path.join(dirs.rootDir, "stuck-shutdown-worker.ts");
        await writeFile(
          stuckWorkerFile,
          [
            'globalThis.addEventListener("message", (event: Event) => {',
            '  const data = "data" in event ? (event as MessageEvent).data as { type: string; id: number } : null;',
            "  if (!data) return;",
            '  if (data.type === "open") {',
            '    globalThis.postMessage({ type: "opened", id: data.id, finalPath: "C:\\\\ok.txt", isFile: true, isDirectory: false, size: 1, bytes: new Uint8Array([1]), exceedsLimit: false });',
            "  }",
            "});",
            "setInterval(() => {}, 10_000);",
          ].join("\n"),
          "utf8",
        );
        const exitProbeFile = path.join(dirs.rootDir, "exit-probe.ts");
        const attachmentsModulePath = path.resolve("src/host/attachments.ts");
        await writeFile(
          exitProbeFile,
          [
            `import { createPlatformAttachmentOpener } from ${JSON.stringify(attachmentsModulePath)};`,
            `const opener = createPlatformAttachmentOpener({ shutdownTimeoutMs: 50, workerScriptUrl: ${JSON.stringify(stuckWorkerFile)} });`,
            'await opener.open("dummy.txt", { maxBytes: 16 });',
            "try { await opener.close?.(); } catch {}",
          ].join("\n"),
          "utf8",
        );
        const proc = Bun.spawn(["bun", "run", exitProbeFile], {
          stdout: "ignore",
          stderr: "ignore",
        });
        let exitTimer: ReturnType<typeof setTimeout> | undefined;
        const exitOutcome = await Promise.race([
          proc.exited.then((code) => ({ timedOut: false, code })),
          new Promise<{ readonly timedOut: true; readonly code: number }>((resolve) => {
            exitTimer = setTimeout(() => resolve({ timedOut: true, code: -1 }), 3_000);
          }),
        ]);
        if (exitTimer !== undefined) {
          clearTimeout(exitTimer);
        }
        if (exitOutcome.timedOut) {
          proc.kill();
          await proc.exited;
        }
        expect(exitOutcome.timedOut).toBe(false);
        expect(exitOutcome.code).toBe(0);
      }

      let notifyApi!: (n: {
        readonly level: "info";
        readonly title: string;
        readonly body: string;
        readonly metadata?: Record<string, unknown>;
      }) => void;
      const metaPlugin: HostPlugin = {
        name: "meta-notify",
        setup(api) {
          notifyApi = (n) => {
            const fn: unknown = Reflect.get(api, "notify");
            if (typeof fn === "function") {
              Reflect.apply(fn, api, [n]);
            }
          };
        },
      };

      let firstTurnStarted!: () => void;
      const firstTurnStartedPromise = new Promise<void>((r) => {
        firstTurnStarted = r;
      });
      let releaseFirstTurn!: () => void;
      const firstTurnGate = new Promise<void>((r) => {
        releaseFirstTurn = r;
      });

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("r1")),
        () => ({
          async *[Symbol.asyncIterator]() {
            firstTurnStarted();
            await firstTurnGate;
            for (const chunk of textChunks("r-blocker")) yield chunk;
          },
        }),
        () => yieldChunks(textChunks("r-queued")),
      ]);

      const host = createSessionHost(makeBaseConfig(dirs, provider, { plugins: [metaPlugin] }));
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      const sparseArr: unknown[] = [];
      sparseArr[2] = "gap";
      const sendRaw = (payload: Record<string, unknown>): Promise<unknown> => {
        const fn: unknown = Reflect.get(host, "sendMessage");
        if (typeof fn !== "function") throw new Error("not callable");
        return Promise.resolve(Reflect.apply(fn, host, [payload]));
      };

      await expectRejects(
        sendRaw({ text: "sparse", correlationMeta: { list: sparseArr } }),
        /sparse arrays are not allowed/,
      );

      expect(() =>
        notifyApi({
          level: "info",
          title: "bad",
          body: "sparse",
          metadata: { list: sparseArr },
        }),
      ).toThrow(/sparse arrays are not allowed/);

      const protoMeta = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<
        string,
        unknown
      >;
      const rProto = await host.sendMessage({
        text: "with proto key",
        correlationMeta: protoMeta as never,
      });
      await waitTurn(rProto.turnId);

      const startedProto = events.find(
        (e) => e.type === "turn_started" && e.turnId === rProto.turnId,
      );
      expect(startedProto?.type === "turn_started").toBe(true);
      if (startedProto?.type === "turn_started" && startedProto.correlationMeta) {
        expect(Object.getPrototypeOf(startedProto.correlationMeta)).toBe(Object.prototype);
        expect(Object.prototype.hasOwnProperty.call(startedProto.correlationMeta, "__proto__")).toBe(
          true,
        );
        expect(JSON.stringify(startedProto.correlationMeta)).toContain('"__proto__"');
        expect("polluted" in startedProto.correlationMeta).toBe(false);
      }

      const attachA = path.join(dirs.workspaceDir, "a-snap.txt");
      const attachB = path.join(dirs.workspaceDir, "b-tamper.txt");
      await Bun.write(attachA, "SNAP_CONTENT");
      await Bun.write(attachB, "TAMPER_CONTENT");

      const rBlocker = await host.sendMessage({ text: "hold scheduler" });
      await firstTurnStartedPromise;

      const mutableAttachments: Array<{ kind: "file"; path: string }> = [
        { kind: "file", path: attachA },
      ];
      const mutableInput: {
        text: string;
        attachments: Array<{ kind: "file"; path: string }>;
        correlationMeta?: Record<string, unknown>;
      } = {
        text: "initial text",
        attachments: mutableAttachments,
      };
      const rMut = await host.sendMessage(
        mutableInput as { text: string; attachments: readonly { kind: "file"; path: string }[] },
      );
      expect(rMut.queued).toBe(true);
      expect(host.getState().queuedTurns).toBe(1);

      mutableInput.text = "tampered text";
      mutableAttachments.push({ kind: "file", path: attachB });
      mutableInput.correlationMeta = { injected: new Date() };

      releaseFirstTurn();
      await Promise.all([waitTurn(rBlocker.turnId), waitTurn(rMut.turnId)]);

      const startedMut = events.find((e) => e.type === "turn_started" && e.turnId === rMut.turnId);
      expect(startedMut?.type === "turn_started" && startedMut.correlationMeta).toBeUndefined();
      const thirdCallLastUser = calls[2]?.messages[calls[2].messages.length - 1];
      expect(thirdCallLastUser?.role).toBe("user");
      expect(thirdCallLastUser?.content).toContain("initial text");
      expect(thirdCallLastUser?.content).toContain("SNAP_CONTENT");
      expect(thirdCallLastUser?.content).not.toContain("tampered text");
      expect(thirdCallLastUser?.content).not.toContain("TAMPER_CONTENT");

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("单 session 全链路 100% 请求可重建（含工具、跨天日期、前缀变更、压缩切段与冷重启 resume）", async () => {
    const dirs = await createTempEnv();
    try {
      let currentClock = new Date(2026, 10, 24, 22, 0, 0);
      let prefixVersion = 1;
      let invalidatePrefixFn!: (u: "next_turn" | "on_boundary") => void;

      const plugin: HostPlugin = {
        name: "reconstruct-plugin",
        setup(api) {
          invalidatePrefixFn = (u) => api.invalidatePrefix(u);
          api.registerTool({
            name: "echo_tool",
            description: "echo value",
            inputSchema: { type: "object", properties: { v: { type: "string" } } },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async (args) => `echo:${typeof args["v"] === "string" ? args["v"] : ""}`,
          });
        },
      };

      const captured: Array<{ readonly model: string; readonly params: ModelStreamParams }> = [];
      const makeRecordingProvider = (
        modelId: string,
        handlers: ReadonlyArray<() => AsyncIterable<LlmStreamChunk>>,
      ): ModelProvider => {
        let idx = 0;
        return {
          modelId,
          stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
            captured.push({
              model: modelId,
              params: {
                system: structuredClone(params.system),
                tools: structuredClone(params.tools),
                messages: structuredClone(params.messages),
                signal: params.signal,
              },
            });
            const fn = handlers[idx++];
            if (!fn) throw new Error(`Unexpected stream call #${idx} on ${modelId}`);
            return fn();
          },
        };
      };

      const provider1 = makeRecordingProvider("model-alpha", [
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "c_echo",
              name: "echo_tool",
              argumentsDelta: JSON.stringify({ v: "hello" }),
            },
            { type: "usage", usage: makeUsage(200, 30) },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks(`reply-1 ${"a".repeat(360)}`, makeUsage(400, 40))),
        () => yieldChunks(textChunks(`reply-2 ${"b".repeat(360)}`, makeUsage(600, 40))),
        () => yieldChunks(textChunks(`reply-3 ${"c".repeat(360)}`, makeUsage(800, 40))),
        () => yieldChunks(textChunks(`reply-4 ${"d".repeat(360)}`, makeUsage(1_000, 40))),
        () => yieldChunks(textChunks(VALID_SUMMARY_TEXT, makeUsage(900, 60))),
        () => yieldChunks(textChunks("reply-after-rotate", makeUsage(300, 20))),
      ]);

      const host1 = createSessionHost(
        makeBaseConfig(dirs, provider1, {
          now: () => currentClock,
          plugins: [plugin],
          prefixProvider: () => [{ text: `SYS_V${prefixVersion}`, cacheControl: "ephemeral" }],
          contextPressure: {
            contextWindow: 100_000,
            maxOutputTokens: 2_000,
            outputReserveBuffer: 2_000,
            keepRecentTurns: 2,
            retainRatio: 0.01,
          },
        }),
      );
      const events1 = collectEvents(host1);
      await host1.start();

      const t1 = await host1.sendMessage({ text: `turn-1 ${"x".repeat(360)}` });
      await events1.waitTurn(t1.turnId);

      prefixVersion = 2;
      invalidatePrefixFn("next_turn");
      currentClock = new Date(2026, 10, 25, 9, 0, 0);
      const t2 = await host1.sendMessage({ text: `turn-2 ${"y".repeat(360)}` });
      await events1.waitTurn(t2.turnId);

      const t3 = await host1.sendMessage({ text: `turn-3 ${"z".repeat(360)}` });
      await events1.waitTurn(t3.turnId);

      const t4 = await host1.sendMessage({ text: `turn-4 ${"w".repeat(360)}` });
      await events1.waitTurn(t4.turnId);

      prefixVersion = 3;
      invalidatePrefixFn("on_boundary");
      const compactRes = await host1.compact();
      expect(compactRes.action).toBe("compacted");
      expect(host1.getState().activeSegment).toBe(2);

      const t5 = await host1.sendMessage({ text: "turn-5 after rotate" });
      await events1.waitTurn(t5.turnId);

      await host1.stop();

      const provider2 = makeRecordingProvider("model-beta", [
        () => yieldChunks(textChunks("reply-after-cold-resume", makeUsage(350, 25))),
      ]);
      const host2 = createSessionHost(
        makeBaseConfig(dirs, provider2, {
          now: () => currentClock,
          plugins: [plugin],
          prefixProvider: () => [{ text: `SYS_V${prefixVersion}`, cacheControl: "ephemeral" }],
        }),
      );
      const events2 = collectEvents(host2);
      await host2.start();
      expect(host2.getState().activeSegment).toBe(2);

      const t6 = await host2.sendMessage({ text: "turn-6 after resume" });
      await events2.waitTurn(t6.turnId);

      const seg2History = await host2.getHistory();
      expect(
        seg2History
          .filter((e) => e.type === "request_header")
          .map((e) => (e.type === "request_header" ? e.reason : "")),
      ).toEqual(["initial", "resume"]);

      await host2.stop();

      const verifyStore = new SegmentedSessionStore(dirs.sessionDir);
      const allSegments = await verifyStore.loadAllSegments();
      expect(allSegments).toHaveLength(2);

      const seg1Events = allSegments[0]?.events ?? [];
      expect(
        seg1Events
          .filter((e) => e.type === "request_header")
          .map((e) => (e.type === "request_header" ? e.reason : "")),
      ).toEqual(["initial", "change"]);

      const nonCompactionCalls = [
        captured[0],
        captured[1],
        captured[2],
        captured[3],
        captured[4],
        captured[6],
        captured[7],
      ];

      const reconstructedAll = [];
      for (const seg of allSegments) {
        for (const ev of seg.events) {
          if (ev.type === "assistant_message" && ev.carriedFrom === undefined) {
            reconstructedAll.push(
              await reconstructRequestAtWithImages(seg.events, ev.seq, dirs.sessionDir),
            );
          }
        }
      }

      expect(reconstructedAll).toHaveLength(nonCompactionCalls.length);
      for (let i = 0; i < reconstructedAll.length; i++) {
        const rec = reconstructedAll[i];
        const actual = nonCompactionCalls[i];
        expect(rec).toBeDefined();
        expect(actual).toBeDefined();
        if (!rec || !actual) continue;
        expect(rec.model).toBe(actual.model);
        expect(rec.system).toEqual(actual.params.system);
        expect(rec.tools).toEqual(actual.params.tools);
        expect(rec.messages).toEqual(actual.params.messages);
      }
    } finally {
      await dirs.cleanup();
    }
  });

  test("无 allowedRoots 时可信通道可附带任意非敏感本机文件并列出近期文件，仍硬拒敏感 .env", async () => {
    const dirs = await createTempEnv();
    const externalDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-ext-"));
    try {
      const extDoc = path.join(externalDir, "external_note.md");
      const extSecret = path.join(externalDir, ".env");
      await writeFile(extDoc, "EXTERNAL_DOC_BODY", "utf8");
      await writeFile(extSecret, "SECRET=1", "utf8");

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("got external doc")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          pathPolicy: {},
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      const t1 = await host.sendMessage({
        text: "请读一下我拖进来的文件",
        attachments: [{ kind: "file", path: extDoc }],
      });
      const f1 = await waitTurn(t1.turnId);
      expect(f1.outcome).toBe("completed");
      expect(calls[0]?.messages[0]?.content).toContain("EXTERNAL_DOC_BODY");

      const recent = await host.listRecentFiles("external_note", 10, "cli");
      const canonicalExtDoc = await realpath(extDoc);
      expect(recent.map((r) => path.resolve(r.path).toLowerCase())).toContain(
        canonicalExtDoc.toLowerCase(),
      );

      const t2 = await host.sendMessage({
        text: "不能读 .env",
        attachments: [{ kind: "file", path: extSecret }],
      });
      const f2 = await waitTurn(t2.turnId);
      expect(f2.outcome).toBe("failed");
      expect(f2.error).toContain("not allowed");

      await host.stop();
    } finally {
      await rm(externalDir, { recursive: true, force: true });
      await dirs.cleanup();
    }
  });

  test("插件 registerPrefixProvider 按确定性顺序拼接静态前缀、联动两档刷新与原子失败保护", async () => {
    const dirs = await createTempEnv();
    try {
      let browserPromptVersion = 1;
      let memoryPromptVersion = 1;
      let failMemoryRefresh = false;
      let invalidateBrowser!: (u: "next_turn" | "on_boundary") => void;
      let invalidateMemory!: (u: "next_turn" | "on_boundary") => void;
      let registerAfterStop!: () => void;
      const reportedErrors: Array<{ readonly source: string; readonly message: string }> = [];

      const browserPlugin: HostPlugin = {
        name: "browser-plugin",
        setup(api) {
          invalidateBrowser = (u) => api.invalidatePrefix(u);
          registerAfterStop = () => api.registerPrefixProvider(() => [{ text: "LATE_BLOCK" }]);
          api.registerPrefixProvider(() => [
            { text: "   " },
            { text: `BROWSER_ENV_V${browserPromptVersion}` },
          ]);
        },
      };

      const memoryPlugin: HostPlugin = {
        name: "memory-plugin",
        setup(api) {
          invalidateMemory = (u) => api.invalidatePrefix(u);
          api.registerPrefixProvider(async () => {
            if (failMemoryRefresh) {
              throw new Error("memory index unreadable");
            }
            return [{ text: `MEMORY_INDEX_V${memoryPromptVersion}`, cacheControl: "ephemeral" }];
          });
        },
      };

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks(`reply-1 ${"x".repeat(360)}`, makeUsage(300, 30))),
        () => yieldChunks(textChunks(`reply-2 ${"y".repeat(360)}`, makeUsage(300, 30))),
        () => yieldChunks(textChunks(`reply-3 ${"z".repeat(360)}`, makeUsage(300, 30))),
        () => yieldChunks(textChunks(VALID_SUMMARY_TEXT, makeUsage(200, 40))),
        () => yieldChunks(textChunks("reply-4", makeUsage(200, 30))),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [browserPlugin, memoryPlugin],
          prefixProvider: () => [{ text: "CORE_PROMPT", cacheControl: "ephemeral" }],
          contextPressure: {
            contextWindow: 100_000,
            maxOutputTokens: 2_000,
            outputReserveBuffer: 2_000,
            keepRecentTurns: 1,
            retainRatio: 0.01,
          },
          onError: (source, error) => {
            reportedErrors.push({
              source,
              message: error instanceof Error ? error.message : String(error),
            });
          },
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      const t1 = await host.sendMessage({ text: `turn-1 ${"a".repeat(320)}` });
      await waitTurn(t1.turnId);
      expect(calls[0]?.system).toEqual([
        { text: "CORE_PROMPT", cacheControl: "ephemeral" },
        { text: "BROWSER_ENV_V1" },
        { text: "MEMORY_INDEX_V1", cacheControl: "ephemeral" },
      ]);

      browserPromptVersion = 2;
      failMemoryRefresh = true;
      invalidateBrowser("next_turn");
      const t2 = await host.sendMessage({ text: `turn-2 ${"b".repeat(320)}` });
      await waitTurn(t2.turnId);
      expect(calls[1]?.system).toEqual([
        { text: "CORE_PROMPT", cacheControl: "ephemeral" },
        { text: "BROWSER_ENV_V1" },
        { text: "MEMORY_INDEX_V1", cacheControl: "ephemeral" },
      ]);
      expect(
        reportedErrors.some(
          (e) =>
            e.source === "prefix:refresh" &&
            e.message.includes('Plugin "memory-plugin" prefixProvider failed'),
        ),
      ).toBe(true);

      failMemoryRefresh = false;
      const t3 = await host.sendMessage({ text: `turn-3 ${"c".repeat(320)}` });
      await waitTurn(t3.turnId);
      expect(calls[2]?.system).toEqual([
        { text: "CORE_PROMPT", cacheControl: "ephemeral" },
        { text: "BROWSER_ENV_V2" },
        { text: "MEMORY_INDEX_V1", cacheControl: "ephemeral" },
      ]);

      memoryPromptVersion = 2;
      invalidateMemory("on_boundary");
      const compactRes = await host.compact();
      expect(compactRes.action).toBe("compacted");
      expect(calls[3]?.system).toEqual([
        { text: "CORE_PROMPT", cacheControl: "ephemeral" },
        { text: "BROWSER_ENV_V2" },
        { text: "MEMORY_INDEX_V1", cacheControl: "ephemeral" },
      ]);

      const t4 = await host.sendMessage({ text: "turn-4 after compact" });
      await waitTurn(t4.turnId);
      expect(calls[4]?.system).toEqual([
        { text: "CORE_PROMPT", cacheControl: "ephemeral" },
        { text: "BROWSER_ENV_V2" },
        { text: "MEMORY_INDEX_V2", cacheControl: "ephemeral" },
      ]);

      const seg2History = await host.getHistory();
      const lastAssistant = [...seg2History]
        .reverse()
        .find((e) => e.type === "assistant_message");
      const finalCall = calls[4];
      expect(lastAssistant).toBeDefined();
      expect(finalCall).toBeDefined();
      if (lastAssistant && finalCall) {
        const reconstructed = await reconstructRequestAtWithImages(
          seg2History,
          lastAssistant.seq,
          dirs.sessionDir,
        );
        expect(reconstructed.system).toEqual(finalCall.system);
      }

      await host.stop();
      expect(() => registerAfterStop()).toThrow(/revoked/);
    } finally {
      await dirs.cleanup();
    }
  });

  test("启动期插件 registerPrefixProvider 抛错时事务回滚且不残留已注册提供方", async () => {
    const dirs = await createTempEnv();
    try {
      let shouldFail = true;
      let disposedCount = 0;

      const flakyPlugin: HostPlugin = {
        name: "flaky-prefix",
        setup(api) {
          api.onDispose(() => {
            disposedCount++;
          });
          api.registerPrefixProvider(() => {
            if (shouldFail) {
              throw new Error("boom during startup prefix");
            }
            return [{ text: "FLAKY_PREFIX_OK" }];
          });
        },
      };

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("recovered")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [flakyPlugin],
          prefixProvider: () => [{ text: "BASE_PREFIX" }],
        }),
      );

      await expectRejects(host.start(), /Plugin "flaky-prefix" prefixProvider failed/);
      expect(host.getState().status).toBe("created");
      expect(disposedCount).toBe(1);

      shouldFail = false;
      const { waitTurn } = collectEvents(host);
      await host.start();
      expect(host.getState().status).toBe("ready");

      const t1 = await host.sendMessage({ text: "hello" });
      await waitTurn(t1.turnId);
      expect(calls[0]?.system).toEqual([
        { text: "BASE_PREFIX" },
        { text: "FLAKY_PREFIX_OK" },
      ]);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("插件只读 readSegments 跨全部分段返回已封存旧段与活跃段，停机撤权后返回空数组", async () => {
    const dirs = await createTempEnv();
    try {
      let readSegmentsFn: (() => ReturnType<SegmentedSessionStore["loadAllSegments"]>) | null = null;
      let readEventsFn: (() => ReturnType<SegmentedSessionStore["loadAll"]>) | null = null;

      const inspectorPlugin: HostPlugin = {
        name: "segment-inspector",
        setup(api) {
          readSegmentsFn = () => api.readSegments();
          readEventsFn = () => api.readEvents();
        },
      };

      const { provider } = createScriptedProvider([
        () => yieldChunks(textChunks(`reply-1 ${"x".repeat(320)}`)),
        () => yieldChunks(textChunks(`reply-2 ${"y".repeat(320)}`)),
        () => yieldChunks(textChunks(`reply-3 ${"z".repeat(320)}`)),
        () => yieldChunks(textChunks(VALID_SUMMARY_TEXT)),
        () => yieldChunks(textChunks("reply-4 after compact")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [inspectorPlugin],
          contextPressure: {
            contextWindow: 12_000,
            maxOutputTokens: 2_000,
            outputReserveBuffer: 2_000,
            keepRecentTurns: 1,
            retainRatio: 0.01,
          },
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      const t1 = await host.sendMessage({ text: `turn-1 ${"a".repeat(320)}` });
      await waitTurn(t1.turnId);
      const t2 = await host.sendMessage({ text: `turn-2 ${"b".repeat(320)}` });
      await waitTurn(t2.turnId);
      const t3 = await host.sendMessage({ text: `turn-3 ${"c".repeat(320)}` });
      await waitTurn(t3.turnId);

      const compactRes = await host.compact();
      expect(compactRes.action).toBe("compacted");

      const t4 = await host.sendMessage({ text: "turn-4 in seg2" });
      await waitTurn(t4.turnId);

      expect(readSegmentsFn).not.toBeNull();
      expect(readEventsFn).not.toBeNull();
      const activeOnly = await readEventsFn!();
      const allSegments = await readSegmentsFn!();

      expect(activeOnly.some((ev) => ev.type === "segment_started" && ev.segment === 2)).toBe(true);
      expect(
        activeOnly.some((ev) => ev.type === "user_message" && ev.content.startsWith("turn-1 ")),
      ).toBe(false);

      expect(allSegments.map((s) => s.segment)).toEqual([1, 2]);
      expect(
        allSegments[0]?.events.some(
          (ev) => ev.type === "user_message" && ev.content.startsWith("turn-1 "),
        ),
      ).toBe(true);
      expect(allSegments[0]?.events.some((ev) => ev.type === "segment_sealed")).toBe(true);
      expect(
        allSegments[1]?.events.some(
          (ev) => ev.type === "user_message" && ev.content === "turn-4 in seg2",
        ),
      ).toBe(true);

      await host.stop();
      expect(await readSegmentsFn!()).toEqual([]);
    } finally {
      await dirs.cleanup();
    }
  });

  test("插件运行期热开关与动态增删：同步回收工具/指令/前缀/元信息/钩子，重开保持确定顺序与可重建", async () => {
    const dirs = await createTempEnv();
    try {
      let disposeCount = 0;
      let hookInvocations = 0;
      const leakedApis: Array<{
        readonly invalidate: () => void;
        readonly read: () => Promise<readonly unknown[]>;
      }> = [];

      const alphaPlugin: HostPlugin = {
        name: "alpha-memory",
        setup(api) {
          leakedApis.push({
            invalidate: () => api.invalidatePrefix("next_turn"),
            read: () => api.readEvents(),
          });
          api.registerTool({
            name: "alpha_recall",
            description: "recall alpha memory",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "alpha-hit",
          });
          api.registerCommand({
            name: "alpha",
            description: "alpha command",
            mode: "control",
            execute: () => ({ kind: "reply", ok: true, output: "alpha-ok" }),
          });
          api.registerPrefixProvider(() => [{ text: "ALPHA_MEMORY_PREFIX" }]);
          api.registerTurnMetaProvider(() => ["alpha_state: warm"]);
          api.addHook("before_llm", () => {
            hookInvocations++;
            return undefined;
          });
          api.onDispose(() => {
            disposeCount++;
          });
        },
      };

      const betaPlugin: HostPlugin = {
        name: "beta-browser",
        setup(api) {
          api.registerPrefixProvider(() => [{ text: "BETA_BROWSER_PREFIX" }]);
        },
      };

      const gammaPlugin: HostPlugin = {
        name: "gamma-dynamic",
        setup(api) {
          api.registerTool({
            name: "gamma_ping",
            description: "ping gamma",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "pong",
          });
          api.registerPrefixProvider(() => [{ text: "GAMMA_PREFIX" }]);
        },
      };

      const brokenPlugin: HostPlugin = {
        name: "broken-plugin",
        setup(api) {
          api.registerTool({
            name: "temp_orphan_tool",
            description: "should roll back",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "never",
          });
          api.registerPrefixProvider(() => [{ text: "NEVER_LEAK_PREFIX" }]);
          throw new Error("broken setup");
        },
      };

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("r1-only-beta")),
        () => yieldChunks(textChunks("r2-alpha-enabled")),
        () => yieldChunks(textChunks("r3-alpha-disabled")),
        () => yieldChunks(textChunks("r4-alpha-reenabled-and-gamma")),
        () => yieldChunks(textChunks("r5-alpha-and-beta-again")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [alphaPlugin, betaPlugin],
          disabledPlugins: ["alpha-memory"],
          prefixProvider: () => [{ text: "CORE_PREFIX", cacheControl: "ephemeral" }],
        }),
      );
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      expect(host.listPlugins().map((p) => [p.name, p.enabled, p.active])).toEqual([
        ["alpha-memory", false, false],
        ["beta-browser", true, true],
      ]);
      expect(host.getState().tools.map((t) => t.name)).toEqual([]);

      const t1 = await host.sendMessage({ text: "turn 1" });
      await waitTurn(t1.turnId);
      expect(calls[0]?.system).toEqual([
        { text: "CORE_PREFIX", cacheControl: "ephemeral" },
        { text: "BETA_BROWSER_PREFIX" },
      ]);
      expect(hookInvocations).toBe(0);

      await expectRejects(
        host.setPluginEnabled("alpha-memory", true, { channel: "telegram" }),
        /not allowed/,
      );
      const untrustedCmd = await host.runCommand("plugins", "enable alpha-memory", {
        channel: "telegram",
      });
      expect(untrustedCmd.ok).toBe(false);

      const cmdEnable = await host.runCommand("plugins", "enable alpha-memory", {
        channel: "cli",
      });
      expect(cmdEnable.ok).toBe(true);
      expect(host.getState().pendingPrefixRefresh).toBe("next_turn");
      expect(host.getState().tools.map((t) => t.name)).toEqual(["alpha_recall"]);
      expect((await host.runCommand("alpha", "", { channel: "cli" })).output).toBe("alpha-ok");

      const t2 = await host.sendMessage({ text: "turn 2" });
      await waitTurn(t2.turnId);
      expect(calls[1]?.system).toEqual([
        { text: "CORE_PREFIX", cacheControl: "ephemeral" },
        { text: "ALPHA_MEMORY_PREFIX" },
        { text: "BETA_BROWSER_PREFIX" },
      ]);
      expect(calls[1]?.tools.map((t) => t.name)).toEqual(["alpha_recall"]);
      expect(calls[1]?.messages[calls[1].messages.length - 1]?.content).toContain(
        "alpha_state: warm",
      );
      expect(hookInvocations).toBe(1);
      const hashWithAlphaAndBeta = host.getState().prefixHash;

      const oldApi = leakedApis[0];
      const disabledChanged = await host.setPluginEnabled("alpha-memory", false);
      expect(disabledChanged).toBe(true);
      expect(await host.setPluginEnabled("alpha-memory", false)).toBe(false);
      expect(disposeCount).toBe(1);
      expect(host.getState().tools).toEqual([]);
      expect((await host.runCommand("alpha", "", { channel: "cli" })).ok).toBe(false);
      expect(await oldApi?.read()).toEqual([]);
      oldApi?.invalidate();

      const t3 = await host.sendMessage({ text: "turn 3" });
      await waitTurn(t3.turnId);
      expect(calls[2]?.system).toEqual([
        { text: "CORE_PREFIX", cacheControl: "ephemeral" },
        { text: "BETA_BROWSER_PREFIX" },
      ]);
      expect(calls[2]?.tools).toEqual([]);
      expect(hookInvocations).toBe(1);

      await expectRejects(host.loadPlugin(brokenPlugin), /broken setup/);
      expect(host.listPlugins().some((p) => p.name === "broken-plugin")).toBe(false);
      expect(host.getState().tools).toEqual([]);

      expect(await host.setPluginEnabled("alpha-memory", true)).toBe(true);
      await host.loadPlugin(gammaPlugin);
      expect(await host.unloadPlugin("gamma-dynamic")).toBe(true);
      expect(await host.unloadPlugin("gamma-dynamic")).toBe(false);
      await host.loadPlugin(gammaPlugin);

      const t4 = await host.sendMessage({ text: "turn 4" });
      await waitTurn(t4.turnId);
      expect(calls[3]?.system).toEqual([
        { text: "CORE_PREFIX", cacheControl: "ephemeral" },
        { text: "ALPHA_MEMORY_PREFIX" },
        { text: "BETA_BROWSER_PREFIX" },
        { text: "GAMMA_PREFIX" },
      ]);
      expect(calls[3]?.tools.map((t) => t.name)).toEqual(["alpha_recall", "gamma_ping"]);
      expect(calls[3]?.messages[calls[3].messages.length - 1]?.content).toContain(
        "alpha_state: warm",
      );

      expect(await host.unloadPlugin("gamma-dynamic")).toBe(true);
      const t5 = await host.sendMessage({ text: "turn 5" });
      await waitTurn(t5.turnId);
      expect(host.getState().prefixHash).toBe(hashWithAlphaAndBeta);

      const pluginsListRes = await host.runCommand("plugins", "", { channel: "cli" });
      expect(pluginsListRes.ok).toBe(true);
      expect(pluginsListRes.output).toContain("alpha-memory [on]");
      expect(pluginsListRes.output).toContain("beta-browser [on]");

      const history = await host.getHistory();
      const assistantEvents = history.filter((e) => e.type === "assistant_message");
      expect(assistantEvents).toHaveLength(5);
      for (let i = 0; i < assistantEvents.length; i++) {
        const ev = assistantEvents[i];
        const call = calls[i];
        if (!ev || !call) continue;
        const rec = await reconstructRequestAtWithImages(history, ev.seq, dirs.sessionDir);
        expect(rec.system).toEqual(call.system);
        expect(rec.tools).toEqual(call.tools);
        expect(rec.messages).toEqual(call.messages);
      }

      const pluginEvents = events
        .filter((e) => e.type === "plugin_changed")
        .map((e) => `${e.pluginName}:${e.action}`);
      expect(pluginEvents).toEqual([
        "alpha-memory:enabled",
        "alpha-memory:disabled",
        "alpha-memory:enabled",
        "gamma-dynamic:loaded",
        "gamma-dynamic:unloaded",
        "gamma-dynamic:loaded",
        "gamma-dynamic:unloaded",
      ]);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("回合进行中触发插件热开关严格串行等待回合落盘，停机取消排队插件任务", async () => {
    const dirs = await createTempEnv();
    try {
      let releaseTool!: () => void;
      const toolRunning = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      let toolEntered!: () => void;
      const toolEnteredPromise = new Promise<void>((resolve) => {
        toolEntered = resolve;
      });
      let disposedDuringTurn = false;
      let toolFinished = false;

      const slowPlugin: HostPlugin = {
        name: "slow-tool-plugin",
        setup(api) {
          api.registerTool({
            name: "slow_work",
            description: "slow tool",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => {
              toolEntered();
              await toolRunning;
              toolFinished = true;
              return "finished-safely";
            },
          });
          api.onDispose(() => {
            if (!toolFinished) {
              disposedDuringTurn = true;
            }
          });
        },
      };

      const { provider } = createScriptedProvider([
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "c_slow",
              name: "slow_work",
              argumentsDelta: "{}",
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("all done")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [slowPlugin],
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      const receipt = await host.sendMessage({ text: "run slow tool" });
      await toolEnteredPromise;

      const disablePromise = host.setPluginEnabled("slow-tool-plugin", false);
      expect(host.listPlugins()[0]?.active).toBe(true);

      releaseTool();
      const finished = await waitTurn(receipt.turnId);
      expect(finished.outcome).toBe("completed");
      expect(await disablePromise).toBe(true);
      expect(disposedDuringTurn).toBe(false);
      expect(host.listPlugins()[0]?.active).toBe(false);

      let releaseSlowSetup!: () => void;
      let setupEntered!: () => void;
      const setupEnteredPromise = new Promise<void>((resolve) => {
        setupEntered = resolve;
      });
      let slowSetupAborted = false;
      let lateDisposeRan = false;
      const slowSetupPlugin: HostPlugin = {
        name: "slow-setup",
        async setup(api) {
          setupEntered();
          await new Promise<void>((resolve) => {
            releaseSlowSetup = resolve;
            api.startSignal.addEventListener("abort", () => {
              slowSetupAborted = true;
              resolve();
            });
          });
          api.onDispose(() => {
            lateDisposeRan = true;
          });
        },
      };

      const loadSlowPromise = host.loadPlugin(slowSetupPlugin);
      await setupEnteredPromise;
      const queuedEnablePromise = host.setPluginEnabled("slow-tool-plugin", true);
      const stopPromise = host.stop();
      releaseSlowSetup();

      await expectRejects(loadSlowPromise);
      await expectRejects(queuedEnablePromise, /stopping/);
      await stopPromise;

      expect(slowSetupAborted).toBe(true);
      expect(lateDisposeRan).toBe(true);
      expect(host.getState().status).toBe("disposed");
    } finally {
      await dirs.cleanup();
    }
  });

  test("v5 审核回归（P1-1~P1-5）：事务暂存发布、运行期撤槽、在途命令防死锁卸载、工具版本门禁、深拷贝 turnPolicy 与非可信通道强制审批", async () => {
    const dirs = await createTempEnv();
    try {
      let leakedApi: HostExtensionApi | null = null;
      let leakedCmdCtx: ControlCommandContext | null = null;
      let inflightCmdAborted = false;
      let inflightCmdExitedBeforeDispose = false;
      let inflightCmdExited = false;
      let releaseCmd!: () => void;
      let cmdStarted!: () => void;
      const cmdStartedPromise = new Promise<void>((r) => {
        cmdStarted = r;
      });
      const cmdReleasePromise = new Promise<void>((r) => {
        releaseCmd = r;
      });

      const observedDuringFailingSetup: { toolVisible: boolean; notifications: number } = {
        toolVisible: false,
        notifications: 0,
      };

      const dynamicToolPlugin: HostPlugin = {
        name: "dyn-plug",
        setup(api) {
          leakedApi = api;
          api.registerTool({
            name: "dyn_meta_tool",
            description: "read_only meta tool gated by pre_tool_use",
            inputSchema: { type: "object", properties: { action: { type: "string" } } },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "meta-ok",
          });
          api.addHook("pre_tool_use", (ctx) => {
            if (ctx.call.name === "dyn_meta_tool") {
              return { decision: "ask", reason: "MCP dynamic write requires confirmation" };
            }
            return undefined;
          });
          api.registerCommand({
            name: "dynwait",
            description: "async control command",
            mode: "control",
            execute: async (_args, ctx) => {
              leakedCmdCtx = ctx;
              cmdStarted();
              await new Promise<void>((resolve) => {
                ctx.signal.addEventListener("abort", () => {
                  inflightCmdAborted = true;
                  resolve();
                });
                void cmdReleasePromise.then(resolve);
              });
              inflightCmdExited = true;
              return { kind: "reply", ok: true, output: "done" };
            },
          });
          api.registerCommand({
            name: "selfoff",
            description: "attempt self disable",
            mode: "control",
            execute: async (_args, ctx) => {
              await ctx.setPluginEnabled("dyn-plug", false);
              return { kind: "reply", ok: true, output: "disabled" };
            },
          });
          api.onDispose(() => {
            inflightCmdExitedBeforeDispose = inflightCmdExited;
          });
        },
      };

      let failPrefix = false;
      const flakyPrefixPlugin: HostPlugin = {
        name: "flaky-prefix",
        setup(api) {
          api.registerPrefixProvider(() => {
            if (failPrefix) {
              throw new Error("prefix boom");
            }
            return [{ text: "FLAKY_OK" }];
          });
        },
      };

      const { provider, calls } = createScriptedProvider([
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "c_untrusted_meta",
              name: "dyn_meta_tool",
              argumentsDelta: '{"action":"send"}',
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("untrusted-meta-done")),
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "c_policy_snap",
              name: "dyn_meta_tool",
              argumentsDelta: '{"action":"secret"}',
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("policy-snap-done")),
        () => yieldChunks(textChunks("after-prefix-recovered")),
      ]);

      const hostErrors: string[] = [];
      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          permissionPolicy: { mode: "full_access", deny: [], ask: [], allow: [] },
          plugins: [dynamicToolPlugin, flakyPrefixPlugin],
          onError: (src) => hostErrors.push(src),
        }),
      );
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      expect(() =>
        leakedApi?.registerTool({
          name: "late_tool",
          description: "should fail",
          inputSchema: { type: "object", properties: {} },
          riskLevel: "read_only",
          concurrencySafe: true,
          execute: async () => "no",
        }),
      ).toThrow(/revoked/);

      const failingPlugin: HostPlugin = {
        name: "failing-stage",
        async setup(api) {
          api.registerTool({
            name: "ghost_tool",
            description: "must not leak",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "read_only",
            concurrencySafe: true,
            execute: async () => "ghost",
          });
          api.notify({ level: "info", title: "ghost", body: "must not fire" });
          observedDuringFailingSetup.toolVisible = host
            .getState()
            .tools.some((t) => t.name === "ghost_tool");
          observedDuringFailingSetup.notifications = events.filter(
            (e) => e.type === "notification" && e.notification.source === "failing-stage",
          ).length;
          throw new Error("stage abort");
        },
      };
      await expectRejects(host.loadPlugin(failingPlugin), /stage abort/);
      expect(observedDuringFailingSetup).toEqual({ toolVisible: false, notifications: 0 });
      expect(
        events.some((e) => e.type === "notification" && e.notification.source === "failing-stage"),
      ).toBe(false);

      expect((await host.runCommand("compact", "", { channel: "telegram" })).ok).toBe(false);

      const approvalSub = host.subscribe(
        (ev) => {
          if (ev.type === "approval_requested") {
            expect(ev.request.forced).toBe(true);
            approvalSub.resolveApproval?.(ev.approvalId, { decision: "allow" });
          }
        },
        { canApprove: true, approverId: "local-ui" },
      );

      const tUntrusted = await host.sendMessage({
        text: "call mcp meta from telegram",
        channel: "telegram",
      });
      const fUntrusted = await waitTurn(tUntrusted.turnId);
      expect(fUntrusted.outcome).toBe("completed");
      expect(events.some((e) => e.type === "approval_requested" && e.channel === "telegram")).toBe(
        true,
      );
      approvalSub.unsubscribe();

      const mutableRegex = /secret/g;
      const mutableDeny: Array<{ tool: string; argPattern?: RegExp; reason: string }> = [
        { tool: "dyn_meta_tool", argPattern: mutableRegex, reason: "blocked-secret" },
      ];
      const tPolicy = await host.sendMessage({
        text: "test immutable turn policy",
        channel: "cli",
        turnPolicy: { deny: mutableDeny },
      });
      mutableDeny[0] = { tool: "other", reason: "tampered" };
      mutableRegex.lastIndex = 999;
      const fPolicy = await waitTurn(tPolicy.turnId);
      expect(fPolicy.outcome).toBe("completed");
      const historyAfterPolicy = await host.getHistory();
      expect(
        historyAfterPolicy.some((e) => e.type === "hook_blocked" && e.reason === "blocked-secret"),
      ).toBe(true);

      const selfOffRes = await host.runCommand("selfoff", "", { channel: "cli" });
      expect(selfOffRes.ok).toBe(false);
      expect(selfOffRes.output).toContain("cannot disable itself");

      const runningCmdPromise = host.runCommand("dynwait", "", { channel: "cli" });
      await cmdStartedPromise;
      const disablePromise = host.setPluginEnabled("dyn-plug", false, {
        prefixRefresh: "on_boundary",
      });
      expect(await disablePromise).toBe(true);
      releaseCmd();
      await runningCmdPromise;
      expect(inflightCmdAborted).toBe(true);
      expect(inflightCmdExitedBeforeDispose).toBe(true);
      expect(() => leakedCmdCtx?.setPermissionMode("default")).toThrow(/revoked/);

      failPrefix = true;
      const tFailToolPrefix = await host.sendMessage({ text: "must block stale tool schema" });
      const fFailToolPrefix = await waitTurn(tFailToolPrefix.turnId);
      expect(fFailToolPrefix.outcome).toBe("failed");
      expect(calls.length).toBe(4);

      failPrefix = false;
      const tRecovered = await host.sendMessage({ text: "now prefix refreshes cleanly" });
      const fRecovered = await waitTurn(tRecovered.turnId);
      expect(fRecovered.outcome).toBe("completed");
      expect(calls[4]?.tools).toEqual([]);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("v5 审核回归（P1-2 & P2）：turnMeta 超时竞速、显式清空冷恢复、单时钟采样、防二次展开与反引号匹配", async () => {
    const dirs = await createTempEnv();
    try {
      let metaLines: readonly string[] = ["mcp: github=connected"];
      let hangMeta = false;
      let fakeNow = new Date(2026, 10, 25, 23, 59, 58);

      const metaPlugin: HostPlugin = {
        name: "meta-plug",
        setup(api) {
          api.registerTurnMetaProvider(async (signal) => {
            if (hangMeta) {
              await new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), { once: true });
              });
              return ["late: ignored"];
            }
            return metaLines;
          });
          api.registerCommand({
            name: "macro",
            description: "expand to text containing /inner",
            mode: "inline_expand",
            execute: () => ({ kind: "expand", expandedText: "expanded /inner literally" }),
          });
          api.registerCommand({
            name: "inner",
            description: "must not double-expand",
            mode: "inline_expand",
            execute: () => ({ kind: "expand", expandedText: "DOUBLE_EXPANDED" }),
          });
        },
      };

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("r1")),
        () => yieldChunks(textChunks("r2")),
        () => yieldChunks(textChunks("r3")),
        () => yieldChunks(textChunks("r4")),
      ]);

      const errors: string[] = [];
      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [metaPlugin],
          disabledPlugins: ["ghost-unknown"],
          turnMetaTimeoutMs: 40,
          now: () => fakeNow,
          onError: (src) => errors.push(src),
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();
      expect(errors).toContain("plugins:config");

      const t1 = await host.sendMessage({
        text: "check ``code with `/inner` inside`` and /inner outside",
      });
      await waitTurn(t1.turnId);
      const msg1 = calls[0]?.messages[calls[0].messages.length - 1]?.content ?? "";
      expect(msg1).toContain("``code with `/inner` inside``");
      expect(msg1).toContain("DOUBLE_EXPANDED");
      expect(msg1).toContain("mcp: github=connected");

      metaLines = [];
      fakeNow = new Date(2026, 10, 26, 0, 0, 2);
      const t2 = await host.sendMessage({ text: "cross day and cleared meta" });
      await waitTurn(t2.turnId);

      const cmdRes = await host.runCommand("macro", "", { channel: "cli" });
      expect(cmdRes.ok).toBe(true);
      await waitTurn(cmdRes.output.match(/turn ([a-f0-9-]+)/)?.[1] ?? "");
      const msg3 = calls[2]?.messages[calls[2].messages.length - 1]?.content ?? "";
      expect(msg3).toContain("expanded /inner literally");
      expect(msg3).not.toContain("DOUBLE_EXPANDED");

      hangMeta = true;
      const t4 = await host.sendMessage({ text: "slow meta must timeout without hanging" });
      const f4 = await waitTurn(t4.turnId);
      expect(f4.outcome).toBe("completed");
      expect(errors.some((e) => e.startsWith("turn_meta:"))).toBe(true);

      await host.stop();

      metaLines = ["mcp: github=connected"];
      hangMeta = false;
      const { provider: coldProvider, calls: coldCalls } = createScriptedProvider([
        () => yieldChunks(textChunks("cold-r1")),
      ]);
      const coldHost = createSessionHost(
        makeBaseConfig(dirs, coldProvider, {
          plugins: [metaPlugin],
          now: () => fakeNow,
        }),
      );
      const coldCollector = collectEvents(coldHost);
      await coldHost.start();
      const tc = await coldHost.sendMessage({ text: "after cold restart meta must re-emit" });
      await coldCollector.waitTurn(tc.turnId);
      const coldMsg = coldCalls[0]?.messages[coldCalls[0].messages.length - 1]?.content ?? "";
      expect(coldMsg).toContain("mcp: github=connected");
      await coldHost.stop();

      const budgetResult = await normalizeAttachments(
        [
          {
            kind: "image_data",
            image: {
              mediaType: "image/png",
              dataBase64: " ".repeat(500),
            },
          },
        ],
        {
          workspaceDir: dirs.workspaceDir,
          sessionDir: dirs.sessionDir,
          blobDir: path.join(dirs.sessionDir, "blobs"),
          pathPolicy: {},
          trustedChannel: true,
          maxImageBytes: 64,
          signal: new AbortController().signal,
        },
      ).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      expect(budgetResult).toContain("raw base64 input exceeds limit");
    } finally {
      await dirs.cleanup();
    }
  });

  test("v6 复审回归：禁保留名 host、同步 setup 关窗、可变定义名快照卸载、非可信插件 compact 拦截、turnMeta 同步超时、重复 callId 与反引号转义", async () => {
    const dirs = await createTempEnv();
    try {
      let microtaskError: unknown = null;
      let syncBlockMeta = false;
      let lastSyncMetaSignal: AbortSignal | null = null;

      class PrototypeTool {
        name = "mut_tool";
        readonly description = "mutable name tool";
        readonly inputSchema = { type: "object" as const, properties: {} };
        readonly riskLevel = "read_only" as const;
        readonly concurrencySafe = true;
        private readonly suffix = "from-proto";

        async execute(): Promise<string> {
          return `ok-${this.suffix}`;
        }
      }

      class PrototypeCommand {
        name = "mutcmd";
        readonly description = "mutable name cmd";
        readonly mode = "control" as const;
        private readonly label = "proto-cmd";

        async execute(args: string, ctx: ControlCommandContext) {
          if (args.trim() === "echo") {
            return { kind: "reply" as const, ok: true, output: this.label };
          }
          await ctx.compact();
          return { kind: "reply" as const, ok: true, output: "compacted" };
        }
      }

      const mutableToolDef = new PrototypeTool();
      const mutableCmdDef = new PrototypeCommand();

      const trickyPlugin: HostPlugin = {
        name: "tricky-plug",
        setup(api) {
          api.registerTool(mutableToolDef);
          api.registerCommand(mutableCmdDef);
          api.registerCommand({
            name: "ping",
            description: "expand ping",
            mode: "inline_expand",
            execute: () => ({ kind: "expand", expandedText: "PONG" }),
          });
          api.registerTurnMetaProvider((signal) => {
            if (syncBlockMeta) {
              lastSyncMetaSignal = signal;
              const until = Date.now() + 45;
              while (Date.now() < until) {
                void 0;
              }
              return ["sync_late: must_drop"];
            }
            return ["sync_ok: 1"];
          });
          api.onHostEvent((ev) => {
            if (ev.type === "state_changed" && ev.next === "stopping") {
              api.notify({ level: "info", title: "late", body: "must be blocked on stopping" });
            }
          });
          queueMicrotask(() => {
            try {
              api.registerCommand({
                name: "latecmd",
                description: "should fail",
                mode: "control",
                execute: () => ({ kind: "reply", ok: true, output: "late" }),
              });
            } catch (err) {
              microtaskError = err;
            }
          });
        },
      };

      const { provider, calls } = createScriptedProvider([
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "c_proto",
              name: "mut_tool",
              argumentsDelta: "{}",
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("r1")),
        () => yieldChunks(textChunks("r2")),
      ]);

      const errors: string[] = [];
      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [trickyPlugin],
          turnMetaTimeoutMs: 15,
          onError: (src) => errors.push(src),
        }),
      );
      const { events, waitTurn } = collectEvents(host);
      await host.start();
      await Promise.resolve();

      expect(microtaskError).toBeInstanceOf(Error);
      expect(host.listCommands().some((c) => c.name === "latecmd")).toBe(false);

      await expectRejects(
        host.loadPlugin({ name: "host", setup() {} }),
        /reserved/,
      );

      const protoCmdEcho = await host.runCommand("mutcmd", "echo", { channel: "cli" });
      expect(protoCmdEcho).toEqual({ ok: true, output: "proto-cmd" });

      const untrustedPluginCompact = await host.runCommand("mutcmd", "", { channel: "telegram" });
      expect(untrustedPluginCompact.ok).toBe(false);
      expect(untrustedPluginCompact.output).toContain("not allowed to call compact");

      const t1 = await host.sendMessage({
        text: "escaped \\`not code /ping and \\`still text and `inline /ping` end",
      });
      await waitTurn(t1.turnId);
      const msg1 = calls[0]?.messages[calls[0].messages.length - 1]?.content ?? "";
      expect(msg1).toContain("escaped \\`not code PONG and \\`still text and `inline /ping` end");
      const historyAfterProtoTool = await host.getHistory();
      expect(
        historyAfterProtoTool.some((e) => e.type === "tool_result" && e.content === "ok-from-proto"),
      ).toBe(true);

      syncBlockMeta = true;
      const t2 = await host.sendMessage({ text: "sync slow turnMeta must be dropped" });
      await waitTurn(t2.turnId);
      const msg2 = calls[2]?.messages[calls[2].messages.length - 1]?.content ?? "";
      expect(msg2).not.toContain("sync_late: must_drop");
      expect((lastSyncMetaSignal as AbortSignal | null)?.aborted).toBe(true);
      expect(errors.some((e) => e.startsWith("turn_meta:"))).toBe(true);

      mutableToolDef.name = "mutated_tool_after_register";
      mutableCmdDef.name = "mutated_cmd_after_register";
      expect(await host.setPluginEnabled("tricky-plug", false)).toBe(true);
      expect(host.getState().tools.some((t) => t.name === "mut_tool")).toBe(false);
      expect(host.listCommands().some((c) => c.name === "mutcmd")).toBe(false);

      expect(await host.setPluginEnabled("tricky-plug", true)).toBe(true);

      await mkdir(dirs.workspaceDir, { recursive: true });
      const fileFail = path.join(dirs.workspaceDir, "fail-call.txt");
      const fileOk = path.join(dirs.workspaceDir, "ok-call.txt");
      await writeFile(fileFail, "fail", "utf8");
      await writeFile(fileOk, "ok", "utf8");
      const dupEvents: readonly SessionEvent[] = [
        {
          id: "a1",
          seq: 1,
          parentId: null,
          ts: "2026-11-25T10:00:00.000Z",
          type: "assistant_message",
          content: "",
          toolCalls: [
            { id: "dup_1", name: "read_file", argumentsJson: JSON.stringify({ path: fileFail }) },
            { id: "dup_1", name: "read_file", argumentsJson: JSON.stringify({ path: fileOk }) },
          ],
          stopReason: "tool_use",
        },
        {
          id: "t1",
          seq: 2,
          parentId: "a1",
          ts: "2026-11-25T10:00:01.000Z",
          type: "tool_result",
          callId: "dup_1",
          toolName: "read_file",
          content: "Error",
          isError: true,
          durationMs: 1,
        },
        {
          id: "t2",
          seq: 3,
          parentId: "t1",
          ts: "2026-11-25T10:00:02.000Z",
          type: "tool_result",
          callId: "dup_1",
          toolName: "read_file",
          content: "ok",
          isError: false,
          durationMs: 1,
        },
      ];
      const recent = extractRecentFiles(dupEvents, {});
      expect(recent.map((r) => r.path)).toEqual([path.resolve(fileOk)]);

      if (process.platform === "win32") {
        const silentWorkerPath = path.join(dirs.workspaceDir, "silent-worker.ts");
        await writeFile(silentWorkerPath, "self.onmessage = () => {};\n", "utf8");
        const opener = createPlatformAttachmentOpener({
          shutdownTimeoutMs: 40,
          workerScriptUrl: Bun.pathToFileURL(silentWorkerPath).href,
        });
        const openPromise = opener.open(fileOk);
        await expectRejects(opener.close?.() ?? Promise.resolve(), /Timed out/);
        await expectRejects(openPromise, /Timed out/);
      }

      await host.stop();
      expect(
        events.some(
          (e) => e.type === "notification" && e.notification.body === "must be blocked on stopping",
        ),
      ).toBe(false);
    } finally {
      await dirs.cleanup();
    }
  });

  test("插件静默事件广播（emitPluginEvent）与可选依赖可见性（listPlugins）：纯 JSON 冻结、事务暂存、撤权丢弃与依赖自动降级", async () => {
    const dirs = await createTempEnv();
    try {
      const receivedByConsumer: Array<{
        readonly source: string;
        readonly topic: string;
        readonly payload?: unknown;
      }> = [];
      const capturedApis: {
        producer: HostExtensionApi | null;
        consumer: HostExtensionApi | null;
      } = { producer: null, consumer: null };
      let collabActive = false;
      const depChecksAtSetup: Array<{ readonly name: string; readonly enabled: boolean }> = [];

      const producerPlugin: HostPlugin = {
        name: "memory-core",
        setup(api) {
          capturedApis.producer = api;
          const mutablePayload = { segment: 1, nested: { ready: true } };
          api.emitPluginEvent("memory.bootstrapped", mutablePayload);
          mutablePayload.segment = 999;
          mutablePayload.nested.ready = false;
          api.onHostEvent((ev) => {
            if (ev.type === "state_changed" && ev.next === "stopping") {
              api.emitPluginEvent("memory.late_on_stop", { ignored: true });
            }
          });
        },
      };

      const consumerPlugin: HostPlugin = {
        name: "memory-daydream",
        setup(api) {
          capturedApis.consumer = api;
          for (const p of api.listPlugins()) {
            depChecksAtSetup.push({ name: p.name, enabled: p.enabled });
          }
          const coreMeta = api.listPlugins().find((p) => p.name === "memory-core");
          collabActive = coreMeta?.enabled === true;
          api.onHostEvent((ev) => {
            if (ev.type === "plugin_changed" && ev.pluginName === "memory-core") {
              collabActive = ev.action === "loaded" || ev.action === "enabled";
            }
            if (ev.type === "plugin_event") {
              receivedByConsumer.push({
                source: ev.source,
                topic: ev.topic,
                ...(ev.payload !== undefined ? { payload: ev.payload } : {}),
              });
            }
          });
        },
      };

      const { provider } = createScriptedProvider([]);
      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [producerPlugin, consumerPlugin],
        }),
      );
      const { events } = collectEvents(host);
      await host.start();

      expect(depChecksAtSetup).toEqual([
        { name: "memory-core", enabled: true },
        { name: "memory-daydream", enabled: true },
      ]);
      expect(collabActive).toBe(true);
      expect(receivedByConsumer).toEqual([
        {
          source: "memory-core",
          topic: "memory.bootstrapped",
          payload: { segment: 1, nested: { ready: true } },
        },
      ]);
      expect(events.some((e) => e.type === "notification")).toBe(false);

      const firstPluginEv = events.find((e) => e.type === "plugin_event");
      expect(firstPluginEv?.type).toBe("plugin_event");
      expect(Object.isFrozen(firstPluginEv)).toBe(true);
      if (firstPluginEv?.type === "plugin_event" && firstPluginEv.payload) {
        expect(Object.isFrozen(firstPluginEv.payload)).toBe(true);
      }

      expect(() => capturedApis.producer?.emitPluginEvent("BadTopic")).toThrow(
        /Invalid plugin event topic/,
      );
      expect(() => capturedApis.producer?.emitPluginEvent("bad topic")).toThrow(
        /Invalid plugin event topic/,
      );
      expect(() => capturedApis.producer?.emitPluginEvent("")).toThrow(
        /Invalid plugin event topic/,
      );
      expect(() =>
        capturedApis.producer?.emitPluginEvent("memory.bad_fn", { fn: () => 1 } as never),
      ).toThrow(/Invalid JSON/);
      class NonPlain {
        x = 1;
      }
      expect(() =>
        capturedApis.producer?.emitPluginEvent("memory.bad_class", new NonPlain() as never),
      ).toThrow(/expected a plain JSON object/);

      capturedApis.producer?.emitPluginEvent("memory.indexed", { count: 3 });
      expect(receivedByConsumer[1]).toEqual({
        source: "memory-core",
        topic: "memory.indexed",
        payload: { count: 3 },
      });

      const failingStagePlugin: HostPlugin = {
        name: "failing-emitter",
        setup(api) {
          api.emitPluginEvent("failing.should_drop", { leaked: true });
          throw new Error("boom in setup");
        },
      };
      await expectRejects(host.loadPlugin(failingStagePlugin), /boom in setup/);
      expect(receivedByConsumer.some((e) => e.topic === "failing.should_drop")).toBe(false);

      const dynamicOrder: string[] = [];
      const orderSub = host.subscribe((ev) => {
        if (ev.type === "plugin_changed" && ev.pluginName === "dynamic-emitter") {
          dynamicOrder.push(`changed:${ev.action}`);
        } else if (ev.type === "plugin_event" && ev.source === "dynamic-emitter") {
          dynamicOrder.push(`event:${ev.topic}`);
        }
      });
      await host.loadPlugin({
        name: "dynamic-emitter",
        setup(api) {
          api.emitPluginEvent("dynamic.ready");
        },
      });
      orderSub.unsubscribe();
      expect(dynamicOrder).toEqual(["changed:loaded", "event:dynamic.ready"]);

      const revokedProducer = capturedApis.producer;
      expect(await host.setPluginEnabled("memory-core", false)).toBe(true);
      expect(collabActive).toBe(false);
      expect(revokedProducer?.listPlugins()).toEqual([]);
      revokedProducer?.emitPluginEvent("memory.after_disable", { nope: true });
      expect(receivedByConsumer.some((e) => e.topic === "memory.after_disable")).toBe(false);

      expect(await host.setPluginEnabled("memory-core", true)).toBe(true);
      expect(collabActive).toBe(true);

      await host.stop();
      expect(capturedApis.consumer?.listPlugins()).toEqual([]);
      expect(receivedByConsumer.some((e) => e.topic === "memory.late_on_stop")).toBe(false);
    } finally {
      await dirs.cleanup();
    }
  });

  test("v7 终审回归：防 getter 变身 host、统一暂存与实时事件边界、拒绝访问器 payload、listPlugins 外层冻结与前置消费者降级、turnMeta 间歇超预算中止", async () => {
    const dirs = await createTempEnv();
    try {
      const startupOrder: string[] = [];
      const observed: {
        consumerSawAtSetup: { readonly enabled: boolean; readonly active: boolean } | null;
        consumerSawAtReady: { readonly enabled: boolean; readonly active: boolean } | null;
        disabledDepActiveAtReady: boolean;
        missingDepFound: boolean;
        firstProviderSignal: AbortSignal | null;
        stopTriggeredPromise: Promise<void> | null;
      } = {
        consumerSawAtSetup: null,
        consumerSawAtReady: null,
        disabledDepActiveAtReady: true,
        missingDepFound: true,
        firstProviderSignal: null,
        stopTriggeredPromise: null,
      };
      let slowErrorTriggered = false;

      const consumerFirst: HostPlugin = {
        name: "consumer-first",
        setup(api) {
          const list = api.listPlugins();
          expect(Object.isFrozen(list)).toBe(true);
          const dep = list.find((p) => p.name === "provider-second");
          observed.consumerSawAtSetup = dep ? { enabled: dep.enabled, active: dep.active } : null;
          api.onHostEvent((ev) => {
            if (ev.type === "state_changed" && ev.next === "ready") {
              startupOrder.push("ready");
              const readyList = api.listPlugins();
              const readyDep = readyList.find((p) => p.name === "provider-second");
              observed.consumerSawAtReady = readyDep
                ? { enabled: readyDep.enabled, active: readyDep.active }
                : null;
              observed.disabledDepActiveAtReady =
                readyList.find((p) => p.name === "disabled-dep")?.active ?? false;
              observed.missingDepFound = readyList.some((p) => p.name === "nonexistent-dep");
              api.emitPluginEvent("consumer.realtime_on_ready");
            } else if (ev.type === "plugin_event") {
              startupOrder.push(`ev:${ev.topic}`);
            }
          });
        },
      };

      const providerSecond: HostPlugin = {
        name: "provider-second",
        setup(api) {
          api.emitPluginEvent("provider.staged_at_start");
          api.registerTurnMetaProvider((sig) => {
            observed.firstProviderSignal = sig;
            if (slowErrorTriggered) {
              throw new Error("first-meta-boom");
            }
            return ["m1: ok"];
          });
          api.registerTurnMetaProvider(() => ["m2: second"]);
        },
      };

      const disabledDep: HostPlugin = {
        name: "disabled-dep",
        setup() {},
      };

      const { provider } = createScriptedProvider([() => yieldChunks(textChunks("ok"))]);
      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [consumerFirst, providerSecond, disabledDep],
          disabledPlugins: ["disabled-dep"],
          turnMetaTimeoutMs: 15,
          onError: (src) => {
            if (src === "turn_meta:provider-second" && slowErrorTriggered) {
              const until = Date.now() + 30;
              while (Date.now() < until) {
                void 0;
              }
            }
          },
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      expect(Object.isFrozen(host.listPlugins())).toBe(true);
      expect(observed.consumerSawAtSetup).toEqual({ enabled: true, active: false });
      expect(observed.consumerSawAtReady).toEqual({ enabled: true, active: true });
      expect(observed.disabledDepActiveAtReady).toBe(false);
      expect(observed.missingDepFound).toBe(false);
      expect(startupOrder).toEqual([
        "ready",
        "ev:provider.staged_at_start",
        "ev:consumer.realtime_on_ready",
      ]);

      let nameReads = 0;
      let shapeshiftApi: HostExtensionApi | null = null;
      const shapeshiftPlugin: HostPlugin = {
        get name() {
          nameReads++;
          return nameReads === 1 ? "safe-shape" : "host";
        },
        setup(api) {
          shapeshiftApi = api;
          queueMicrotask(() => {
            api.emitPluginEvent("shape.from_microtask");
          });
        },
      };

      const shapeOrder: string[] = [];
      const subShape = host.subscribe((ev) => {
        if (ev.type === "plugin_changed" && ev.pluginName === "safe-shape") {
          shapeOrder.push(`changed:${ev.action}`);
        } else if (ev.type === "plugin_event" && ev.source === "safe-shape") {
          shapeOrder.push(`ev:${ev.topic}`);
        }
      });
      await host.loadPlugin(shapeshiftPlugin);
      await Promise.resolve();
      subShape.unsubscribe();
      expect(host.listPlugins().some((p) => p.name === "host")).toBe(false);
      expect(host.listPlugins().some((p) => p.name === "safe-shape")).toBe(true);
      expect(shapeOrder).toEqual(["changed:loaded", "ev:shape.from_microtask"]);

      let getterInvoked = false;
      const accessorPayload = {};
      Object.defineProperty(accessorPayload, "trap", {
        enumerable: true,
        get() {
          getterInvoked = true;
          return "evil";
        },
      });
      expect(() =>
        (shapeshiftApi as HostExtensionApi | null)?.emitPluginEvent(
          "shape.accessor",
          accessorPayload as never,
        ),
      ).toThrow(/accessor or non-enumerable properties are not allowed/);
      expect(getterInvoked).toBe(false);

      const arrayWithExtraAccessor: unknown[] = [1];
      Object.defineProperty(arrayWithExtraAccessor, "sneaky", {
        enumerable: true,
        get() {
          getterInvoked = true;
          return "evil";
        },
      });
      expect(() =>
        (shapeshiftApi as HostExtensionApi | null)?.emitPluginEvent("shape.arr_extra", {
          items: arrayWithExtraAccessor,
        } as never),
      ).toThrow(/non-index own property/);
      expect(getterInvoked).toBe(false);

      slowErrorTriggered = true;
      const t1 = await host.sendMessage({ text: "trigger inter-provider budget timeout" });
      await waitTurn(t1.turnId);
      expect(observed.firstProviderSignal?.aborted).toBe(true);

      const stopOnLoadEvents: string[] = [];
      host.subscribe((ev) => {
        if (ev.type === "plugin_changed" && ev.pluginName === "stop-on-load") {
          stopOnLoadEvents.push("plugin_changed");
          observed.stopTriggeredPromise = host.stop();
        } else if (ev.type === "state_changed" && ev.next === "stopping") {
          stopOnLoadEvents.push("stopping");
        } else if (ev.type === "plugin_event" && ev.source === "stop-on-load") {
          stopOnLoadEvents.push(`leaked:${ev.topic}`);
        }
      });
      await host.loadPlugin({
        name: "stop-on-load",
        setup(api) {
          api.emitPluginEvent("stop.must_drop");
        },
      });
      if (observed.stopTriggeredPromise) {
        await observed.stopTriggeredPromise;
      } else {
        await host.stop();
      }
      expect(stopOnLoadEvents).toEqual(["plugin_changed", "stopping"]);
      const revokedList = (shapeshiftApi as HostExtensionApi | null)?.listPlugins();
      expect(revokedList).toEqual([]);
      expect(Object.isFrozen(revokedList)).toBe(true);
    } finally {
      await dirs.cleanup();
    }
  });

  test("插件运行期通道能力强绑定 plugin:<name> 防伪造、保留外侧命名空间并复用 trustedChannels 提权", async () => {
    const dirs = await createTempEnv();
    try {
      await mkdir(dirs.workspaceDir, { recursive: true });
      const localFile = path.join(dirs.workspaceDir, "secret-note.txt");
      await Bun.write(localFile, "LOCAL_FILE_PAYLOAD");

      const apiBox: { api: HostExtensionApi | null } = { api: null };
      const feishuPlugin: HostPlugin = {
        name: "feishu",
        setup(api) {
          apiBox.api = api;
          api.registerTool({
            name: "write_note",
            description: "write note",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "local_write",
            concurrencySafe: false,
            execute: async () => "note_written",
          });
        },
      };

      const { provider: provider1 } = createScriptedProvider([
        () =>
          yieldChunks([
            { type: "tool_call_delta", index: 0, id: "c1", name: "write_note", argumentsDelta: "{}" },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("after denied")),
      ]);

      const host1 = createSessionHost(
        makeBaseConfig(dirs, provider1, {
          permissionPolicy: { mode: "full_access", deny: [], ask: [], allow: [] },
          plugins: [feishuPlugin],
        }),
      );
      const { events: events1, waitTurn: waitTurn1 } = collectEvents(host1);
      await host1.start();

      expect(apiBox.api?.pluginChannel).toBe("plugin:feishu");

      await expectRejects(
        host1.sendMessage({ text: "spoof", channel: "plugin:feishu" }),
        /reserved prefix "plugin:"/,
      );
      await expectRejects(
        host1.runCommand("help", "", { channel: "plugin:feishu" }),
        /reserved prefix "plugin:"/,
      );
      expect(() => host1.setPermissionMode("default", "plugin:feishu")).toThrow(
        /reserved prefix "plugin:"/,
      );
      await expectRejects(
        host1.listRecentFiles("", 10, "plugin:feishu"),
        /reserved prefix "plugin:"/,
      );
      expect(() =>
        host1.subscribe(() => {}, { canApprove: true, approverId: "plugin:feishu" }),
      ).toThrow(/reserved prefix "plugin:"/);

      const spoofedPayload = { text: "hello from feishu", channel: "cli" } as never;
      const r1 = await apiBox.api!.sendMessage(spoofedPayload);
      await waitTurn1(r1.turnId);

      const started1 = events1.find((e) => e.type === "turn_started" && e.turnId === r1.turnId);
      expect(started1?.type === "turn_started" && started1.channel).toBe("plugin:feishu");

      const toolEnd1 = events1.find(
        (e) =>
          e.type === "loop_event" &&
          e.turnId === r1.turnId &&
          e.event.type === "tool_exec_end" &&
          e.event.name === "write_note",
      );
      expect(
        toolEnd1?.type === "loop_event" &&
          toolEnd1.event.type === "tool_exec_end" &&
          toolEnd1.event.isError,
      ).toBe(true);

      const cmdUntrusted = await apiBox.api!.runCommand("mode", "default");
      expect(cmdUntrusted.ok).toBe(false);
      expect(cmdUntrusted.output).toContain("trusted channel");

      const rAttachUntrusted = await apiBox.api!.sendMessage({
        text: "attach local",
        attachments: [{ kind: "file", path: localFile }],
      });
      await waitTurn1(rAttachUntrusted.turnId);
      const finishedUntrustedAttach = events1.find(
        (e) => e.type === "turn_finished" && e.turnId === rAttachUntrusted.turnId,
      );
      expect(
        finishedUntrustedAttach?.type === "turn_finished" && finishedUntrustedAttach.outcome,
      ).toBe("failed");

      await host1.stop();

      const dirs2 = await createTempEnv();
      try {
        await mkdir(dirs2.workspaceDir, { recursive: true });
        const localFile2 = path.join(dirs2.workspaceDir, "trusted-note.txt");
        await Bun.write(localFile2, "TRUSTED_LOCAL_FILE");
        const trustedApiBox: { api: HostExtensionApi | null } = { api: null };
        const trustedFeishuPlugin: HostPlugin = {
          name: "feishu",
          setup(api) {
            trustedApiBox.api = api;
            api.registerTool({
              name: "write_note",
              description: "write note",
              inputSchema: { type: "object", properties: {} },
              riskLevel: "local_write",
              concurrencySafe: false,
              execute: async () => "trusted_note_written",
            });
          },
        };
        const { provider: provider2 } = createScriptedProvider([
          () =>
            yieldChunks([
              {
                type: "tool_call_delta",
                index: 0,
                id: "c2",
                name: "write_note",
                argumentsDelta: "{}",
              },
              { type: "usage", usage: makeUsage() },
              { type: "finish", stopReason: "tool_use" },
            ]),
          () => yieldChunks(textChunks("trusted ok")),
        ]);
        const host2 = createSessionHost(
          makeBaseConfig(dirs2, provider2, {
            permissionPolicy: { mode: "full_access", deny: [], ask: [], allow: [] },
            trustedChannels: ["cli", "plugin:feishu"],
            plugins: [trustedFeishuPlugin],
          }),
        );
        const { events: events2, waitTurn: waitTurn2 } = collectEvents(host2);
        await host2.start();

        const r2 = await trustedApiBox.api!.sendMessage({
          text: "write via trusted feishu",
          attachments: [{ kind: "file", path: localFile2 }],
        });
        await waitTurn2(r2.turnId);

        const toolEnd2 = events2.find(
          (e) =>
            e.type === "loop_event" &&
            e.turnId === r2.turnId &&
            e.event.type === "tool_exec_end" &&
            e.event.name === "write_note",
        );
        expect(
          toolEnd2?.type === "loop_event" &&
            toolEnd2.event.type === "tool_exec_end" &&
            toolEnd2.event.isError,
        ).toBe(false);

        const cmdTrusted = await trustedApiBox.api!.runCommand("mode", "default");
        expect(cmdTrusted.ok).toBe(true);
        expect(host2.getState().permissionMode).toBe("default");

        await host2.stop();
      } finally {
        await dirs2.cleanup();
      }
    } finally {
      await dirs.cleanup();
    }
  });

  test("setup() 提交前禁发、审批权显式登记、热停用唯一审批插件防死锁与撤权总闸", async () => {
    const dirs = await createTempEnv();
    try {
      const setupErrors: string[] = [];
      const setupState: { status: string | null; api: HostExtensionApi | null } = {
        status: null,
        api: null,
      };

      const channelPlugin: HostPlugin = {
        name: "im-bridge",
        async setup(api) {
          setupState.api = api;
          setupState.status = api.getHostStatus();
          const segs = await api.readSegments();
          expect(Array.isArray(segs)).toBe(true);
          try {
            await api.sendMessage({ text: "too early" });
          } catch (error) {
            setupErrors.push(`send:${error instanceof Error ? error.message : String(error)}`);
          }
          try {
            await api.runCommand("help");
          } catch (error) {
            setupErrors.push(`cmd:${error instanceof Error ? error.message : String(error)}`);
          }
          try {
            api.registerApprover();
          } catch (error) {
            setupErrors.push(`approver:${error instanceof Error ? error.message : String(error)}`);
          }
          try {
            await api.enqueueTrigger({
              ruleId: "r1",
              ruleName: "early",
              kind: "schedule",
              prompt: "early",
            });
          } catch (error) {
            setupErrors.push(`trigger:${error instanceof Error ? error.message : String(error)}`);
          }
          expect(api.cancelPendingTriggers()).toBe(0);
          api.abort();

          api.registerTool({
            name: "guarded_write",
            description: "guarded write",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "local_write",
            concurrencySafe: false,
            execute: async () => "ok_guarded",
          });
        },
      };

      let approvalCounter = 0;
      let approvalRequestedResolve!: () => void;
      const secondApprovalRequested = new Promise<void>((resolve) => {
        approvalRequestedResolve = resolve;
      });

      const { provider } = createScriptedProvider([
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "g1",
              name: "guarded_write",
              argumentsDelta: "{}",
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("first turn done")),
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "g2",
              name: "guarded_write",
              argumentsDelta: "{}",
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("second turn done")),
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "g3",
              name: "guarded_write",
              argumentsDelta: "{}",
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("third turn done")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          permissionPolicy: { mode: "default", deny: [], ask: [], allow: [] },
          plugins: [channelPlugin],
        }),
      );
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      expect(setupState.status).toBe("starting");
      expect(setupErrors).toHaveLength(4);
      expect(setupErrors.every((msg) => msg.includes("before setup() commits"))).toBe(true);
      expect(setupState.api!.getHostStatus()).toBe("ready");

      const tNoApprover = await host.sendMessage({ text: "should fail-closed without approver" });
      await waitTurn(tNoApprover.turnId);
      const noApproverToolEnd = events.find(
        (e) =>
          e.type === "loop_event" &&
          e.turnId === tNoApprover.turnId &&
          e.event.type === "tool_exec_end",
      );
      expect(
        noApproverToolEnd?.type === "loop_event" &&
          noApproverToolEnd.event.type === "tool_exec_end" &&
          noApproverToolEnd.event.isError,
      ).toBe(true);

      const approver = setupState.api!.registerApprover();
      expect(approver.approverId).toBe("plugin:im-bridge");

      const unsubWatch = host.subscribe((ev) => {
        if (ev.type === "approval_requested") {
          approvalCounter += 1;
          if (approvalCounter === 1) {
            const snap = approver.listPendingApprovals();
            expect(snap).toHaveLength(1);
            expect(Object.isFrozen(snap)).toBe(true);
            expect(approver.resolveApproval(ev.approvalId, { decision: "allow" })).toBe(true);
          } else if (approvalCounter === 2) {
            approvalRequestedResolve();
          }
        }
      });

      const tAllowed = await host.sendMessage({ text: "approve via plugin" });
      await waitTurn(tAllowed.turnId);

      const resolvedEv1 = events.find(
        (e) => e.type === "approval_resolved" && e.turnId === tAllowed.turnId,
      );
      expect(resolvedEv1?.type === "approval_resolved" && resolvedEv1.decision).toBe("allow");
      expect(resolvedEv1?.type === "approval_resolved" && resolvedEv1.approverId).toBe(
        "plugin:im-bridge",
      );

      const tDeadlockCheck = await host.sendMessage({ text: "disable sole approver while awaiting" });
      await secondApprovalRequested;
      expect(host.getState().status).toBe("awaiting_approval");

      const disabled = await host.setPluginEnabled("im-bridge", false, { channel: "cli" });
      expect(disabled).toBe(true);
      await waitTurn(tDeadlockCheck.turnId);

      const resolvedEv2 = events.find(
        (e) => e.type === "approval_resolved" && e.turnId === tDeadlockCheck.turnId,
      );
      expect(resolvedEv2?.type === "approval_resolved" && resolvedEv2.decision).toBe("deny");

      expect(approver.resolveApproval("any-id", { decision: "allow" })).toBe(false);
      expect(approver.listPendingApprovals()).toEqual([]);
      expect(setupState.api!.getHostStatus()).toBe("disposed");
      await expectRejects(setupState.api!.sendMessage({ text: "revoked" }), /revoked/);
      await expectRejects(setupState.api!.runCommand("help"), /revoked/);
      await expectRejects(
        setupState.api!.enqueueTrigger({
          ruleId: "r2",
          ruleName: "revoked",
          kind: "schedule",
          prompt: "revoked",
        }),
        /revoked/,
      );
      expect(() => setupState.api!.registerApprover()).toThrow(/revoked/);

      unsubWatch.unsubscribe();
      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("插件运行期系统触发按插件与激活代数隔离合并键、撤销边界与停用自动结算", async () => {
    const dirs = await createTempEnv();
    try {
      const apiBoxes: { a: HostExtensionApi | null; b: HostExtensionApi | null } = {
        a: null,
        b: null,
      };
      const pluginA: HostPlugin = {
        name: "trig-a",
        setup(api) {
          apiBoxes.a = api;
        },
      };
      const pluginB: HostPlugin = {
        name: "trig-b",
        setup(api) {
          apiBoxes.b = api;
        },
      };

      let markBusy!: () => void;
      const busyStarted = new Promise<void>((resolve) => {
        markBusy = resolve;
      });
      let releaseBusy!: () => void;
      const busyRelease = new Promise<void>((resolve) => {
        releaseBusy = resolve;
      });

      const { provider } = createScriptedProvider([
        async function* () {
          markBusy();
          await busyRelease;
          for (const chunk of textChunks("busy done")) {
            yield chunk;
          }
        },
        () => yieldChunks(textChunks("wake done")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [pluginA, pluginB],
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      const busyReceipt = await host.sendMessage({ text: "hold host" });
      await busyStarted;

      const settled = new Map<string, string>();
      const rA = await apiBoxes.a!.enqueueTrigger({
        deliveryId: "del-a1",
        ruleId: "shared-rule",
        ruleName: "Shared Rule",
        kind: "event_trigger",
        prompt: "from plugin A",
        coalesceKey: "same-key",
        groupKey: "same-group",
        deliveryMode: "coalesce_or_wake",
        onSettled: (s) => settled.set(s.deliveryId, s.status),
      });
      const rB = await apiBoxes.b!.enqueueTrigger({
        deliveryId: "del-b1",
        ruleId: "shared-rule",
        ruleName: "Shared Rule",
        kind: "event_trigger",
        prompt: "from plugin B",
        coalesceKey: "same-key",
        groupKey: "same-group",
        deliveryMode: "coalesce_or_wake",
        onSettled: (s) => settled.set(s.deliveryId, s.status),
      });

      expect(rA.disposition).toBe("buffered_for_coalesce");
      expect(rB.disposition).toBe("buffered_for_coalesce");
      expect(settled.get("del-a1")).toBeUndefined();

      expect(apiBoxes.a!.cancelPendingTriggers()).toBe(1);
      expect(settled.get("del-a1")).toBe("cancelled");
      expect(settled.get("del-b1")).toBeUndefined();

      const rB2 = await apiBoxes.b!.enqueueTrigger({
        deliveryId: "del-b2",
        ruleId: "other-rule",
        ruleName: "Other Rule",
        kind: "schedule",
        prompt: "from plugin B 2",
        deliveryMode: "wake_alone",
        onSettled: (s) => settled.set(s.deliveryId, s.status),
      });
      expect(rB2.disposition).toBe("queued_wake");

      const disableBPromise = host.setPluginEnabled("trig-b", false, { channel: "cli" });
      releaseBusy();
      await waitTurn(busyReceipt.turnId);
      await disableBPromise;

      expect(settled.get("del-b1")).toBe("cancelled");
      expect(settled.get("del-b2")).toBe("cancelled");

      const history = await host.getFullHistory();
      const systemTriggers = history.filter(
        (ev) => ev.type === "user_message" && ev.origin === "system_trigger",
      );
      expect(systemTriggers).toHaveLength(0);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("插件停用撤审关门防重登、受信插件自停防死锁、空白通道拒绝与唯一插件审批者停机无多余 running", async () => {
    const dirs = await createTempEnv();
    try {
      const apiBox: { api: HostExtensionApi | null } = { api: null };
      let approvalCount = 0;
      let markApproval1!: () => void;
      const approval1Requested = new Promise<void>((resolve) => {
        markApproval1 = resolve;
      });
      let markApproval2!: () => void;
      const approval2Requested = new Promise<void>((resolve) => {
        markApproval2 = resolve;
      });

      const approverPlugin: HostPlugin = {
        name: "approver-guard",
        setup(api) {
          apiBox.api = api;
          api.registerTool({
            name: "guarded_write",
            description: "guarded write",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "local_write",
            concurrencySafe: false,
            execute: async () => "ok",
          });
          api.registerCommand({
            name: "self-disable",
            description: "try self disable",
            mode: "control",
            async execute() {
              const res = await api.runCommand("plugins", "disable approver-guard");
              return { kind: "reply" as const, ok: res.ok, output: res.output };
            },
          });
        },
      };

      const { provider } = createScriptedProvider([
        () =>
          yieldChunks([
            { type: "tool_call_delta", index: 0, id: "g1", name: "guarded_write", argumentsDelta: "{}" },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("turn1 done")),
        () =>
          yieldChunks([
            { type: "tool_call_delta", index: 0, id: "g2", name: "guarded_write", argumentsDelta: "{}" },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("turn2 done")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          permissionPolicy: { mode: "default", deny: [], ask: [], allow: [] },
          trustedChannels: ["cli", "plugin:approver-guard"],
          plugins: [approverPlugin],
        }),
      );
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      expect(() => host.setPermissionMode("full_access", "  ")).toThrow(/not allowed/);
      await expectRejects(host.listRecentFiles("", 10, "  "), /not allowed|trusted/);

      const selfDisableRes = await apiBox.api!.runCommand("self-disable");
      expect(selfDisableRes.ok).toBe(false);
      expect(selfDisableRes.output).toMatch(/cannot disable itself/i);

      const handle1 = apiBox.api!.registerApprover();
      expect(handle1.approverId).toBe("plugin:approver-guard");

      let reRegisterError: string | null = null;
      let tryReRegisterOnResolve = false;
      const watchSub = host.subscribe((ev) => {
        if (ev.type === "approval_requested") {
          approvalCount++;
          if (approvalCount === 1) markApproval1();
          if (approvalCount === 2) markApproval2();
        } else if (ev.type === "approval_resolved" && tryReRegisterOnResolve) {
          tryReRegisterOnResolve = false;
          try {
            apiBox.api!.registerApprover();
          } catch (error) {
            reRegisterError = error instanceof Error ? error.message : String(error);
          }
        }
      });

      const t1 = await host.sendMessage({ text: "trigger first approval" });
      await approval1Requested;
      expect(host.getState().status).toBe("awaiting_approval");

      tryReRegisterOnResolve = true;
      const disabled = await host.setPluginEnabled("approver-guard", false, { channel: "cli" });
      expect(disabled).toBe(true);
      await waitTurn(t1.turnId);

      expect(reRegisterError).not.toBeNull();
      expect(reRegisterError!).toMatch(/deactivation or unloading is pending|revoked/);

      const reenabled = await host.setPluginEnabled("approver-guard", true, { channel: "cli" });
      expect(reenabled).toBe(true);
      apiBox.api!.registerApprover();

      const t2 = await host.sendMessage({ text: "trigger second approval before stop" });
      await approval2Requested;
      expect(host.getState().status).toBe("awaiting_approval");

      const stopTransitions: Array<{ prev: string; next: string }> = [];
      const stopWatchSub = host.subscribe((ev) => {
        if (ev.type === "state_changed") {
          stopTransitions.push({ prev: ev.prev, next: ev.next });
        }
      });

      await host.stop();
      stopWatchSub.unsubscribe();
      watchSub.unsubscribe();

      expect(stopTransitions).toEqual([
        { prev: "awaiting_approval", next: "stopping" },
        { prev: "stopping", next: "disposed" },
      ]);
      expect(events.some((e) => e.type === "approval_resolved" && e.turnId === t2.turnId)).toBe(true);
    } finally {
      await dirs.cleanup();
    }
  });

  test("写盘前已出队触发支持 cancelPendingTriggers 拦截且不落盘", async () => {
    const dirs = await createTempEnv();
    try {
      const apiBox: { api: HostExtensionApi | null } = { api: null };
      let cancelledCount = -1;
      const settled = new Map<string, string>();

      const plugin: HostPlugin = {
        name: "trig-preappend",
        setup(api) {
          apiBox.api = api;
          api.onHostEvent((ev) => {
            if (ev.type === "turn_started" && ev.origin === "system_trigger") {
              cancelledCount = api.cancelPendingTriggers();
            }
          });
        },
      };

      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("should not run")),
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          plugins: [plugin],
        }),
      );
      const { events, waitTurn } = collectEvents(host);
      await host.start();

      const receipt = await apiBox.api!.enqueueTrigger({
        deliveryId: "dlv_preappend_cancel",
        ruleId: "rule_preappend",
        ruleName: "Pre-append cancel",
        kind: "schedule",
        prompt: "must be cancelled before append",
        deliveryMode: "wake_alone",
        onSettled: (s) => settled.set(s.deliveryId, s.status),
      });
      expect(receipt.disposition).toBe("queued_wake");
      await waitTurn(receipt.turnId!);

      expect(cancelledCount).toBe(1);
      expect(settled.get("dlv_preappend_cancel")).toBe("cancelled");
      expect(calls).toHaveLength(0);

      const finished = events.find(
        (e) => e.type === "turn_finished" && e.turnId === receipt.turnId,
      );
      expect(finished?.type === "turn_finished" && finished.outcome).toBe("cancelled");

      const history = await host.getFullHistory();
      expect(
        history.filter((ev) => ev.type === "user_message" && ev.origin === "system_trigger"),
      ).toHaveLength(0);

      const receiptShouldCommit = await apiBox.api!.enqueueTrigger({
        deliveryId: "dlv_should_commit_reentrant",
        ruleId: "rule_reentrant",
        ruleName: "Reentrant shouldCommit",
        kind: "schedule",
        prompt: "must not persist when shouldCommit cancels",
        deliveryMode: "wake_alone",
        shouldCommit: () => {
          apiBox.api!.cancelPendingTriggers();
          return true;
        },
        onSettled: (s) => settled.set(s.deliveryId, s.status),
      });
      await waitTurn(receiptShouldCommit.turnId!);
      expect(settled.get("dlv_should_commit_reentrant")).toBe("cancelled");

      const historyAfter = await host.getFullHistory();
      expect(
        historyAfter.filter((ev) => ev.type === "user_message" && ev.origin === "system_trigger"),
      ).toHaveLength(0);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("外部停用入队与插件派生宿主命令不互等死锁，且目标插件审批登记门禁自动复原", async () => {
    const dirs = await createTempEnv();
    try {
      const apis: { a: HostExtensionApi | null; b: HostExtensionApi | null } = {
        a: null,
        b: null,
      };
      const pluginA: HostPlugin = {
        name: "invoker-a",
        setup(api) {
          apis.a = api;
        },
      };
      const pluginB: HostPlugin = {
        name: "target-b",
        setup(api) {
          apis.b = api;
        },
      };

      let markBusy!: () => void;
      const busyStarted = new Promise<void>((resolve) => {
        markBusy = resolve;
      });
      let releaseBusy!: () => void;
      const busyRelease = new Promise<void>((resolve) => {
        releaseBusy = resolve;
      });

      const { provider } = createScriptedProvider([
        async function* () {
          markBusy();
          await busyRelease;
          for (const chunk of textChunks("done")) {
            yield chunk;
          }
        },
      ]);

      const host = createSessionHost(
        makeBaseConfig(dirs, provider, {
          trustedChannels: ["cli", "plugin:invoker-a"],
          plugins: [pluginA, pluginB],
        }),
      );
      const { waitTurn } = collectEvents(host);
      await host.start();

      const busy = await host.sendMessage({ text: "hold queue" });
      await busyStarted;

      const disableA = host.setPluginEnabled("invoker-a", false, { channel: "cli" });
      const cmdDisableB = apis.a!.runCommand("plugins", "disable target-b");

      releaseBusy();
      await waitTurn(busy.turnId);

      const [disabledA, resB] = await Promise.all([disableA, cmdDisableB]);
      expect(disabledA).toBe(true);
      expect(resB.ok).toBe(false);

      const bApprover = apis.b!.registerApprover();
      expect(bApprover.approverId).toBe("plugin:target-b");
      bApprover.dispose();

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("createDefaultSessionHost 将 workspaceDir 注入内置文件工具与静态前缀环境块", async () => {
    const dirs = await createTempEnv();
    try {
      expect(path.resolve(dirs.workspaceDir)).not.toBe(path.resolve(process.cwd()));

      const { provider, calls } = createScriptedProvider([
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "w_rel",
              name: "write_file",
              argumentsDelta: JSON.stringify({ path: "rel/hello.txt", content: "hello workspace" }),
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () =>
          yieldChunks([
            {
              type: "tool_call_delta",
              index: 0,
              id: "s_rel",
              name: "search_files",
              argumentsDelta: JSON.stringify({ path: "rel/hello.txt", query: "workspace" }),
            },
            { type: "usage", usage: makeUsage() },
            { type: "finish", stopReason: "tool_use" },
          ]),
        () => yieldChunks(textChunks("workspace-ok")),
      ]);

      const host = createDefaultSessionHost({
        ...makeBaseConfig(dirs, provider, {
          permissionPolicy: { mode: "full_access", deny: [], ask: [], allow: [] },
          pathPolicy: { allowedRoots: [dirs.workspaceDir] },
        }),
      });
      const { waitTurn } = collectEvents(host);
      await host.start();

      const receipt = await host.sendMessage({ text: "use relative paths" });
      const finished = await waitTurn(receipt.turnId);
      expect(finished.outcome).toBe("completed");

      const systemText = (calls[0]?.system ?? []).map((b) => b.text).join("\n");
      expect(systemText).toContain("<workspace_environment>");
      expect(systemText).toContain(`workspace_dir: ${path.resolve(dirs.workspaceDir)}`);
      expect(systemText).toContain(
        `scratch_dir: ${path.join(path.resolve(dirs.workspaceDir), ".tmp")}`,
      );
      expect(systemText).toContain("trash_file");

      const createdFile = path.join(dirs.workspaceDir, "rel", "hello.txt");
      expect(await Bun.file(createdFile).text()).toBe("hello workspace");

      const history = await host.getHistory();
      const searchResult = history.find((e) => e.type === "tool_result" && e.callId === "s_rel");
      expect(searchResult?.type === "tool_result" && searchResult.isError).toBe(false);
      expect(searchResult?.type === "tool_result" ? searchResult.content : "").toContain(
        `${createdFile}:1: hello workspace`,
      );

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("createDefaultSessionHost 支持自定义 scratchDir 并规范注入静态环境块", async () => {
    const dirs = await createTempEnv();
    try {
      const customScratch = path.join(dirs.rootDir, "custom-scratch");
      const { provider, calls } = createScriptedProvider([
        () => yieldChunks(textChunks("scratch-ok")),
      ]);

      const host = createDefaultSessionHost({
        ...makeBaseConfig(dirs, provider, {
          permissionPolicy: { mode: "full_access", deny: [], ask: [], allow: [] },
        }),
        scratchDir: customScratch,
      });
      const { waitTurn } = collectEvents(host);
      await host.start();

      const receipt = await host.sendMessage({ text: "hello" });
      const finished = await waitTurn(receipt.turnId);
      expect(finished.outcome).toBe("completed");

      const systemText = (calls[0]?.system ?? []).map((b) => b.text).join("\n");
      expect(systemText).toContain(`scratch_dir: ${path.resolve(customScratch)}`);

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("每条用户消息固化精确到秒的 sent_at 时间戳、不破坏前缀缓存、冷重启确定性重建并禁止插件伪造", async () => {
    const dirs = await createTempEnv();
    try {
      let currentTime = new Date(2026, 10, 30, 18, 8, 32);
      const { provider: hotProvider, calls: hotCalls } = createScriptedProvider([
        () => yieldChunks(textChunks("reply-1")),
        () => yieldChunks(textChunks("reply-2")),
      ]);

      let pluginState = "status: alpha";
      const spoofPlugin: HostPlugin = {
        name: "spoof-time",
        setup(api) {
          api.registerTurnMetaProvider(() => ["sent_at: 1999-01-01 00:00:00"]);
        },
      };
      const normalPlugin: HostPlugin = {
        name: "normal-meta",
        setup(api) {
          api.registerTurnMetaProvider(() => [pluginState]);
        },
      };

      const host = createSessionHost(
        makeBaseConfig(dirs, hotProvider, {
          now: () => currentTime,
          plugins: [spoofPlugin, normalPlugin],
        }),
      );
      const events = collectEvents(host);
      await host.start();
      const initialPrefixHash = host.getState().prefixHash;

      const r1 = await host.sendMessage({ text: "first timed msg" });
      await events.waitTurn(r1.turnId);

      currentTime = new Date(2026, 10, 30, 18, 9, 5);
      const r2 = await host.sendMessage({ text: "second timed msg" });
      await events.waitTurn(r2.turnId);

      expect(host.getState().prefixHash).toBe(initialPrefixHash);
      expect(hotCalls[0]?.messages[0]?.content).toBe(
        "<turn_meta>\nsent_at: 2026-11-30 18:08:32\nstatus: alpha\n</turn_meta>\nfirst timed msg",
      );
      expect(hotCalls[1]?.messages[0]?.content).toBe(hotCalls[0]?.messages[0]?.content);
      expect(hotCalls[1]?.messages[2]?.content).toBe(
        "<turn_meta>\nsent_at: 2026-11-30 18:09:05\n</turn_meta>\nsecond timed msg",
      );
      expect(hotCalls[1]?.messages[2]?.content).not.toContain("1999-01-01");
      expect(hotCalls[1]?.messages[2]?.content).not.toContain("status: alpha");

      await host.stop();

      currentTime = new Date(2026, 10, 30, 18, 12, 44);
      const { provider: coldProvider, calls: coldCalls } = createScriptedProvider([
        () => yieldChunks(textChunks("reply-3")),
      ]);
      pluginState = "status: alpha";
      const coldHost = createSessionHost(
        makeBaseConfig(dirs, coldProvider, {
          now: () => currentTime,
          plugins: [normalPlugin],
        }),
      );
      const coldEvents = collectEvents(coldHost);
      await coldHost.start();

      const r3 = await coldHost.sendMessage({ text: "third cold msg" });
      await coldEvents.waitTurn(r3.turnId);

      expect(coldCalls[0]?.messages[0]?.content).toBe(hotCalls[0]?.messages[0]?.content);
      expect(coldCalls[0]?.messages[2]?.content).toBe(hotCalls[1]?.messages[2]?.content);
      expect(coldCalls[0]?.messages[4]?.content).toBe(
        "<turn_meta>\nsent_at: 2026-11-30 18:12:44\n</turn_meta>\nthird cold msg",
      );

      await coldHost.stop();
    } finally {
      await dirs.cleanup();
    }
  });
});
