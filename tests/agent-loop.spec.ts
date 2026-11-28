import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CACHE_READ_BUDGET_WEIGHT,
  calculateTurnBudgetTokens,
} from "../src/core/agent-loop.ts";
import {
  JsonlSessionStore,
  parseToolArguments,
  partitionToolCalls,
  projectToLlmMessages,
  runAgentLoop,
  StreamAccumulator,
  totalInputTokens,
  totalTurnTokens,
} from "../src/index.ts";
import type {
  AgentLoopEvent,
  LlmMessage,
  LlmStreamChunk,
  LoopGuardConfig,
  ModelProvider,
  ModelStreamParams,
  ToolCallIntent,
  TurnRecord,
} from "../src/index.ts";

const DEFAULT_GUARD: LoopGuardConfig = {
  maxIterations: 6,
  maxTotalTokens: 100_000,
  maxConsecutiveDuplicates: 2,
  turnTimeoutMs: 5_000,
};

function createScriptedProvider(
  turns: readonly (readonly LlmStreamChunk[])[],
): ModelProvider & { calls: ModelStreamParams[] } {
  let turnIndex = 0;
  const calls: ModelStreamParams[] = [];

  return {
    modelId: "test-single-model",
    calls,
    async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      calls.push(params);
      const chunks = turns[turnIndex++];
      if (!chunks) {
        throw new Error(`Unexpected extra LLM turn #${turnIndex}`);
      }
      for (const chunk of chunks) {
        if (params.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        yield chunk;
      }
    },
  };
}

describe("StreamAccumulator", () => {
  test("按 index 归并乱序与分片的 tool_call_delta、文本、思考与多段 usage", () => {
    const acc = new StreamAccumulator();
    acc.push({ type: "reasoning_delta", text: "先查" });
    acc.push({ type: "reasoning_delta", text: "两个文件" });
    acc.push({ type: "text_delta", text: "正在" });
    acc.push({ type: "tool_call_delta", index: 1, id: "c2", name: "read_b", argumentsDelta: '{"k":' });
    acc.push({ type: "tool_call_delta", index: 0, id: "c1", name: "read_a", argumentsDelta: '{"pa' });
    acc.push({ type: "tool_call_delta", index: 0, argumentsDelta: 'th":"src/index.ts"}' });
    acc.push({ type: "tool_call_delta", index: 1, argumentsDelta: "2}" });
    acc.push({ type: "text_delta", text: "读取" });
    acc.push({
      type: "usage",
      usage: { uncachedInputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 50, outputTokens: 0 },
    });
    acc.push({
      type: "usage",
      usage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 40 },
    });
    acc.push({ type: "finish", stopReason: "tool_use" });

    const turn = acc.finalize();
    expect(turn.assistantText).toBe("正在读取");
    expect(turn.reasoningText).toBe("先查两个文件");
    expect(turn.stopReason).toBe("tool_use");
    expect(turn.toolCalls).toEqual([
      { id: "c1", name: "read_a", argumentsJson: '{"path":"src/index.ts"}' },
      { id: "c2", name: "read_b", argumentsJson: '{"k":2}' },
    ]);
    expect(totalInputTokens(turn.usage)).toBe(950);
    expect(totalTurnTokens(turn.usage)).toBe(990);
  });

  test("parseToolArguments 容错空串、非法 JSON 与非对象 JSON", () => {
    expect(parseToolArguments("")).toEqual({ ok: true, value: {} });
    expect(parseToolArguments('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseToolArguments('{"a":').ok).toBe(false);
    expect(parseToolArguments("[1,2]").ok).toBe(false);
  });
});

describe("partitionToolCalls", () => {
  test("连续只读工具合并为并发批，写工具与未知工具单独串行", () => {
    const calls: ToolCallIntent[] = [
      { id: "1", name: "read_file", argumentsJson: "{}" },
      { id: "2", name: "search_mem", argumentsJson: "{}" },
      { id: "3", name: "write_note", argumentsJson: "{}" },
      { id: "4", name: "read_file", argumentsJson: "{}" },
      { id: "5", name: "unknown_tool", argumentsJson: "{}" },
    ];
    const readOnly = new Set(["read_file", "search_mem"]);
    const batches = partitionToolCalls(calls, (name) => readOnly.has(name));

    expect(batches.map((b) => ({ concurrent: b.concurrent, ids: b.calls.map((c) => c.id) }))).toEqual([
      { concurrent: true, ids: ["1", "2"] },
      { concurrent: false, ids: ["3"] },
      { concurrent: true, ids: ["4"] },
      { concurrent: false, ids: ["5"] },
    ]);
  });
});

describe("runAgentLoop", () => {
  test("纯文本单轮收敛并透传 reasoning_delta、text_delta、usage 与 turn_end", async () => {
    const provider = createScriptedProvider([
      [
        { type: "reasoning_delta", text: "思考中" },
        { type: "text_delta", text: "你好" },
        { type: "text_delta", text: "，世界" },
        {
          type: "usage",
          usage: { uncachedInputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 0, outputTokens: 12 },
        },
        { type: "finish", stopReason: "stop" },
      ],
    ]);

    const events: AgentLoopEvent[] = [];
    const savedTurns: TurnRecord[] = [];
    const controller = new AbortController();

    await runAgentLoop({
      provider,
      getContext: () =>
        Promise.resolve({
          system: [{ text: "core", cacheControl: "ephemeral" }],
          tools: [],
          messages: [{ role: "user", content: "hi" }],
        }),
      executeTool: () => Promise.resolve({ output: "", isError: false }),
      onEvent: (event) => {
        events.push(event);
      },
      appendTurn: (turn) => {
        savedTurns.push(turn);
        return Promise.resolve();
      },
      guard: DEFAULT_GUARD,
      signal: controller.signal,
    });

    expect(savedTurns).toHaveLength(1);
    expect(savedTurns[0]?.assistantText).toBe("你好，世界");
    expect(savedTurns[0]?.reasoningText).toBe("思考中");
    expect(events.map((e) => e.type)).toEqual([
      "turn_start",
      "reasoning_delta",
      "text_delta",
      "text_delta",
      "usage",
      "turn_end",
    ]);
    const endEvent = events[events.length - 1];
    expect(endEvent).toEqual({
      type: "turn_end",
      totalIterations: 1,
      stopReason: "stop",
      truncated: false,
    });
  });

  test("只读工具并发执行且保序，写工具严格等前置并发批完成后串行执行", async () => {
    const provider = createScriptedProvider([
      [
        { type: "tool_call_delta", index: 0, id: "r1", name: "read_slow", argumentsDelta: '{"id":1}' },
        { type: "tool_call_delta", index: 1, id: "r2", name: "read_fast", argumentsDelta: '{"id":2}' },
        { type: "tool_call_delta", index: 2, id: "w1", name: "write_item", argumentsDelta: '{"id":3}' },
        { type: "finish", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "全部完成" },
        { type: "finish", stopReason: "stop" },
      ],
    ]);

    const timeline: string[] = [];
    const messages: LlmMessage[] = [{ role: "user", content: "run" }];
    const savedTurns: TurnRecord[] = [];
    const readOnly = new Set(["read_slow", "read_fast"]);

    await runAgentLoop({
      provider,
      getContext: () => Promise.resolve({ system: [], tools: [], messages }),
      isConcurrencySafe: (name) => readOnly.has(name),
      executeTool: async (call) => {
        timeline.push(`start:${call.id}`);
        if (call.name === "read_slow") {
          await Bun.sleep(45);
        } else if (call.name === "read_fast") {
          await Bun.sleep(10);
        }
        timeline.push(`end:${call.id}`);
        return { output: `ok:${call.id}`, isError: false };
      },
      onEvent: () => {},
      appendTurn: (turn) => {
        savedTurns.push(turn);
        messages.push({ role: "assistant", content: turn.assistantText, toolCalls: turn.toolCalls });
        for (const r of turn.results) {
          messages.push({
            role: "tool",
            callId: r.callId,
            toolName: r.name,
            content: r.output,
            isError: r.isError,
          });
        }
        return Promise.resolve();
      },
      guard: DEFAULT_GUARD,
      signal: new AbortController().signal,
    });

    expect(timeline.slice(0, 2)).toEqual(["start:r1", "start:r2"]);
    expect(timeline.indexOf("end:r2")).toBeLessThan(timeline.indexOf("end:r1"));
    expect(timeline.indexOf("end:r1")).toBeLessThan(timeline.indexOf("start:w1"));
    expect(savedTurns[0]?.results.map((r) => r.callId)).toEqual(["r1", "r2", "w1"]);
    expect(savedTurns[1]?.assistantText).toBe("全部完成");
  });

  test("Never Throw：工具抛错、非法 JSON 与 max_tokens 截断参数均转为 isError: true 自愈", async () => {
    const provider = createScriptedProvider([
      [
        { type: "tool_call_delta", index: 0, id: "t1", name: "boom_tool", argumentsDelta: '{"x":1}' },
        { type: "tool_call_delta", index: 1, id: "t2", name: "write_note", argumentsDelta: '{"content":"cut...' },
        { type: "finish", stopReason: "max_tokens" },
      ],
      [
        { type: "text_delta", text: "已收到报错并调整方案" },
        { type: "finish", stopReason: "stop" },
      ],
    ]);

    const messages: LlmMessage[] = [{ role: "user", content: "test errors" }];
    const savedTurns: TurnRecord[] = [];

    await runAgentLoop({
      provider,
      getContext: () => Promise.resolve({ system: [], tools: [], messages }),
      executeTool: (call) => {
        if (call.name === "boom_tool") {
          return Promise.reject(new Error("network reset"));
        }
        return Promise.resolve({ output: "unexpected", isError: false });
      },
      onEvent: () => {},
      appendTurn: (turn) => {
        savedTurns.push(turn);
        messages.push({ role: "assistant", content: turn.assistantText, toolCalls: turn.toolCalls });
        for (const r of turn.results) {
          messages.push({
            role: "tool",
            callId: r.callId,
            toolName: r.name,
            content: r.output,
            isError: r.isError,
          });
        }
        return Promise.resolve();
      },
      guard: DEFAULT_GUARD,
      signal: new AbortController().signal,
    });

    expect(savedTurns).toHaveLength(2);
    expect(savedTurns[0]?.results[0]?.isError).toBe(true);
    expect(savedTurns[0]?.results[0]?.output).toContain("network reset");
    expect(savedTurns[0]?.results[1]?.isError).toBe(true);
    expect(savedTurns[0]?.results[1]?.output).toContain("max_tokens");
    expect(savedTurns[1]?.assistantText).toBe("已收到报错并调整方案");
  });

  test("静默断流（缺少 finish 信号）发射 stream_incomplete 且不污染历史", async () => {
    const provider = createScriptedProvider([
      [{ type: "text_delta", text: "半截输出..." }],
    ]);

    const events: AgentLoopEvent[] = [];
    let appendCalled = 0;

    await runAgentLoop({
      provider,
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => Promise.resolve({ output: "", isError: false }),
      onEvent: (event) => {
        events.push(event);
      },
      appendTurn: () => {
        appendCalled++;
        return Promise.resolve();
      },
      guard: DEFAULT_GUARD,
      signal: new AbortController().signal,
    });

    expect(appendCalled).toBe(0);
    const abortEvent = events.find((e) => e.type === "loop_aborted");
    expect(abortEvent?.type === "loop_aborted" ? abortEvent.reason : null).toBe("stream_incomplete");
  });

  test("纯文本触发 max_tokens 时在 turn_end 标记 truncated: true", async () => {
    const provider = createScriptedProvider([
      [
        { type: "text_delta", text: "未说完的长回答" },
        { type: "finish", stopReason: "max_tokens" },
      ],
    ]);

    const events: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider,
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => Promise.resolve({ output: "", isError: false }),
      onEvent: (e) => {
        events.push(e);
      },
      appendTurn: () => Promise.resolve(),
      guard: DEFAULT_GUARD,
      signal: new AbortController().signal,
    });

    const endEvent = events.find((e) => e.type === "turn_end");
    expect(endEvent).toEqual({
      type: "turn_end",
      totalIterations: 1,
      stopReason: "max_tokens",
      truncated: true,
    });
  });

  test("四重熔断：重复签名、Token 预算、最大轮次、单轮超时与用户取消", async () => {
    const dupTurn: LlmStreamChunk[] = [
      { type: "tool_call_delta", index: 0, id: "c", name: "lookup", argumentsDelta: '{"q":"same"}' },
      { type: "finish", stopReason: "tool_use" },
    ];
    const dupEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: createScriptedProvider([dupTurn, dupTurn, dupTurn]),
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => Promise.resolve({ output: "not found", isError: false }),
      onEvent: (e) => {
        dupEvents.push(e);
      },
      appendTurn: () => Promise.resolve(),
      guard: { ...DEFAULT_GUARD, maxConsecutiveDuplicates: 2 },
      signal: new AbortController().signal,
    });
    const dupAbort = dupEvents.find((e) => e.type === "loop_aborted");
    expect(dupAbort?.type === "loop_aborted" ? dupAbort.reason : null).toBe("duplicate_loop");

    const budgetEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: createScriptedProvider([
        [
          { type: "tool_call_delta", index: 0, id: "c1", name: "step1", argumentsDelta: "{}" },
          {
            type: "usage",
            usage: { uncachedInputTokens: 400, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 200 },
          },
          { type: "finish", stopReason: "tool_use" },
        ],
      ]),
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => Promise.resolve({ output: "ok", isError: false }),
      onEvent: (e) => {
        budgetEvents.push(e);
      },
      appendTurn: () => Promise.resolve(),
      guard: { ...DEFAULT_GUARD, maxTotalTokens: 1_000 },
      signal: new AbortController().signal,
    });
    const budgetAbort = budgetEvents.find((e) => e.type === "loop_aborted");
    expect(budgetAbort?.type === "loop_aborted" ? budgetAbort.reason : null).toBe("token_budget");

    const iterEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: createScriptedProvider([
        [
          { type: "tool_call_delta", index: 0, id: "c1", name: "a", argumentsDelta: "{}" },
          { type: "finish", stopReason: "tool_use" },
        ],
        [
          { type: "tool_call_delta", index: 0, id: "c2", name: "b", argumentsDelta: "{}" },
          { type: "finish", stopReason: "tool_use" },
        ],
      ]),
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => Promise.resolve({ output: "ok", isError: false }),
      onEvent: (e) => {
        iterEvents.push(e);
      },
      appendTurn: () => Promise.resolve(),
      guard: { ...DEFAULT_GUARD, maxIterations: 2 },
      signal: new AbortController().signal,
    });
    const iterAbort = iterEvents.find((e) => e.type === "loop_aborted");
    expect(iterAbort?.type === "loop_aborted" ? iterAbort.reason : null).toBe("max_iterations");

    const slowProvider: ModelProvider = {
      modelId: "slow-model",
      async *stream({ signal }: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 500);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new DOMException("Timeout", "TimeoutError"));
            },
            { once: true },
          );
        });
        yield { type: "finish", stopReason: "stop" };
      },
    };
    const timeoutEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: slowProvider,
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => Promise.resolve({ output: "", isError: false }),
      onEvent: (e) => {
        timeoutEvents.push(e);
      },
      appendTurn: () => Promise.resolve(),
      guard: { ...DEFAULT_GUARD, turnTimeoutMs: 30 },
      signal: new AbortController().signal,
    });
    const timeoutAbort = timeoutEvents.find((e) => e.type === "loop_aborted");
    expect(timeoutAbort?.type === "loop_aborted" ? timeoutAbort.reason : null).toBe("turn_timeout");

    const abortedController = new AbortController();
    abortedController.abort();
    const userAbortEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: createScriptedProvider([]),
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => Promise.resolve({ output: "", isError: false }),
      onEvent: (e) => {
        userAbortEvents.push(e);
      },
      appendTurn: () => Promise.resolve(),
      guard: DEFAULT_GUARD,
      signal: abortedController.signal,
    });
    const userAbort = userAbortEvents.find((e) => e.type === "loop_aborted");
    expect(userAbort?.type === "loop_aborted" ? userAbort.reason : null).toBe("user_abort");
  });

  test("重复调用熔断归一化 JSON 空格/键序，超预算在工具执行前中止", async () => {
    let dupTurn = 0;
    const dupEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: {
        modelId: "single-model",
        async *stream(): AsyncIterable<LlmStreamChunk> {
          const args = dupTurn++ % 2 === 0 ? '{"a":1,"b":2}' : '{ "b": 2, "a": 1 }';
          yield { type: "tool_call_delta", index: 0, id: `c${dupTurn}`, name: "lookup", argumentsDelta: args };
          yield { type: "finish", stopReason: "tool_use" };
        },
      },
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => Promise.resolve({ output: "ok", isError: false }),
      onEvent: (e) => {
        dupEvents.push(e);
      },
      appendTurn: () => Promise.resolve(),
      guard: { maxIterations: 5, maxTotalTokens: 1_000, maxConsecutiveDuplicates: 1, turnTimeoutMs: 500 },
      signal: new AbortController().signal,
    });
    expect(dupEvents.at(-1)).toMatchObject({ type: "loop_aborted", reason: "duplicate_loop" });

    let toolExecuted = 0;
    const budgetEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: createScriptedProvider([
        [
          { type: "tool_call_delta", index: 0, id: "b1", name: "write_file", argumentsDelta: "{}" },
          { type: "usage", usage: { uncachedInputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10 } },
          { type: "finish", stopReason: "tool_use" },
        ],
      ]),
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => {
        toolExecuted++;
        return Promise.resolve({ output: "done", isError: false });
      },
      onEvent: (e) => {
        budgetEvents.push(e);
      },
      appendTurn: () => Promise.resolve(),
      guard: { maxIterations: 3, maxTotalTokens: 20, maxConsecutiveDuplicates: 2, turnTimeoutMs: 500 },
      signal: new AbortController().signal,
    });
    expect(toolExecuted).toBe(0);
    expect(budgetEvents.at(-1)).toMatchObject({ type: "loop_aborted", reason: "token_budget" });

    const errorEvents: AgentLoopEvent[] = [];
    const boom = new Error("upstream reset");
    let caught: unknown;
    try {
      await runAgentLoop({
        provider: {
          modelId: "single-model",
          async *stream(): AsyncIterable<LlmStreamChunk> {
            yield { type: "text_delta", text: "partial" };
            throw boom;
          },
        },
        getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
        executeTool: () => Promise.resolve({ output: "ok", isError: false }),
        onEvent: (e) => {
          errorEvents.push(e);
        },
        appendTurn: () => Promise.resolve(),
        guard: DEFAULT_GUARD,
        signal: new AbortController().signal,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(boom);
    expect(errorEvents.at(-1)).toMatchObject({
      type: "loop_aborted",
      reason: "provider_error",
      message: "upstream reset",
    });
  });

  test("工具执行中途 abort 保留已启动批次完整上文、跳过后续未启动批次并无损落盘可续聊", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-abort-tool-"));
    try {
      const store = new JsonlSessionStore(path.join(tmpDir, "session.jsonl"));
      await store.append({ type: "session_created", model: "test-single-model", workspace: tmpDir });
      await store.append({ type: "user_message", content: "先读再写", channel: "cli" });

      const controller = new AbortController();
      const executed: string[] = [];
      const startedEvents: string[] = [];
      const events: AgentLoopEvent[] = [];

      const provider1 = createScriptedProvider([
        [
          { type: "text_delta", text: "开始执行" },
          { type: "tool_call_delta", index: 0, id: "c1", name: "read_a", argumentsDelta: "{}" },
          { type: "tool_call_delta", index: 1, id: "c2", name: "write_b", argumentsDelta: "{}" },
          { type: "finish", stopReason: "tool_use" },
        ],
      ]);

      await runAgentLoop({
        provider: provider1,
        getContext: async () => ({
          system: [],
          tools: [],
          messages: projectToLlmMessages(await store.loadAll()),
        }),
        isConcurrencySafe: (name) => name === "read_a",
        executeTool: async (call) => {
          executed.push(call.id);
          if (call.id === "c1") {
            controller.abort();
            return { output: "file-content-a", isError: false };
          }
          return { output: "should-not-run", isError: false };
        },
        onEvent: (event) => {
          events.push(event);
          if (event.type === "tool_exec_start") startedEvents.push(event.call.id);
        },
        appendTurn: async (turn) => {
          await store.appendTurn(turn);
        },
        guard: DEFAULT_GUARD,
        signal: controller.signal,
      });

      expect(executed).toEqual(["c1"]);
      expect(startedEvents).toEqual(["c1"]);
      expect(events.at(-1)).toEqual({ type: "loop_aborted", reason: "user_abort" });

      await store.append({ type: "user_message", content: "不用写了，直接总结刚才读到的内容", channel: "cli" });
      const projectedBeforeFollowUp = projectToLlmMessages(await store.loadAll());
      expect(projectedBeforeFollowUp).toEqual([
        { role: "user", content: "先读再写" },
        {
          role: "assistant",
          content: "开始执行",
          toolCalls: [
            { id: "c1", name: "read_a", argumentsJson: "{}" },
            { id: "c2", name: "write_b", argumentsJson: "{}" },
          ],
        },
        {
          role: "tool",
          callId: "c1",
          toolName: "read_a",
          content: "file-content-a",
          isError: false,
        },
        {
          role: "tool",
          callId: "c2",
          toolName: "write_b",
          content: 'Error: tool "write_b" skipped because the operation was aborted.',
          isError: true,
        },
        { role: "user", content: "不用写了，直接总结刚才读到的内容" },
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("省略 maxIterations 与 turnTimeoutMs 时不限制轮次与单轮耗时并正常收敛", async () => {
    const turns = Array.from({ length: 20 }, (_, i): readonly LlmStreamChunk[] => [
      {
        type: "tool_call_delta",
        index: 0,
        id: `call_${i}`,
        name: "step",
        argumentsDelta: JSON.stringify({ step: i }),
      },
      { type: "usage", usage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 } },
      { type: "finish", stopReason: "tool_use" },
    ]);
    turns.push([
      { type: "text_delta", text: "all 20 steps done" },
      { type: "usage", usage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 } },
      { type: "finish", stopReason: "stop" },
    ]);

    const events: AgentLoopEvent[] = [];
    const provider = createScriptedProvider(turns);
    await runAgentLoop({
      provider,
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: (call) => Promise.resolve({ output: `ok:${call.id}`, isError: false }),
      onEvent: (event) => {
        events.push(event);
      },
      appendTurn: () => Promise.resolve(),
      guard: {
        maxTotalTokens: 100_000,
        maxConsecutiveDuplicates: 3,
      },
      signal: new AbortController().signal,
    });

    expect(events.at(-1)).toEqual({
      type: "turn_end",
      totalIterations: 21,
      stopReason: "stop",
      truncated: false,
    });
  });

  test("runAgentLoop 透传并单调归并 server_tool_activity，绝不触发本地工具或重复熔断，并在上限内截断来源", async () => {
    const manySourcesA = Array.from({ length: 6 }, (_, i) => ({
      url: `https://example.com/a-${i}`,
      title: `A ${i}`,
    }));
    const manySourcesB = Array.from({ length: 6 }, (_, i) => ({
      url: `https://example.com/b-${i}`,
      title: `B ${i}`,
    }));

    const provider = createScriptedProvider([
      [
        {
          type: "server_tool_activity",
          activity: { id: "srv-1", tool: "web_search", phase: "started", query: "amadeus" },
        },
        {
          type: "server_tool_activity",
          activity: {
            id: "srv-1",
            tool: "web_search",
            phase: "completed",
            resultCount: 0,
            sources: manySourcesA,
          },
        },
        {
          type: "server_tool_activity",
          activity: {
            id: "srv-1",
            tool: "web_search",
            phase: "in_progress",
            sources: manySourcesB,
          },
        },
        {
          type: "server_tool_activity",
          activity: {
            id: "srv-2",
            tool: "web_search",
            phase: "completed",
          },
        },
        {
          type: "server_tool_activity",
          activity: {
            id: "srv-2",
            tool: "web_fetch",
            phase: "failed",
            url: "https://example.com/doc",
            error: "timeout",
          },
        },
        {
          type: "server_tool_activity",
          activity: {
            id: "srv-2",
            tool: "web_fetch",
            phase: "failed",
            url: "https://example.com/doc",
            error: "timeout",
          },
        },
        { type: "text_delta", text: "done with web" },
        {
          type: "usage",
          usage: { uncachedInputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
        },
        { type: "finish", stopReason: "stop" },
      ],
    ]);

    let localExecCalls = 0;
    const events: AgentLoopEvent[] = [];
    const appended: TurnRecord[] = [];

    await runAgentLoop({
      provider,
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => {
        localExecCalls++;
        return Promise.resolve({ output: "never", isError: false });
      },
      onEvent: (ev) => {
        events.push(ev);
      },
      appendTurn: (turn) => {
        appended.push(turn);
        return Promise.resolve();
      },
      guard: DEFAULT_GUARD,
      signal: new AbortController().signal,
    });

    expect(localExecCalls).toBe(0);
    expect(events.filter((e) => e.type === "server_tool_activity")).toHaveLength(5);
    expect(appended).toHaveLength(1);
    const saved = appended[0]!.serverActivities!;
    expect(saved).toHaveLength(2);
    expect(saved[0]!.phase).toBe("completed");
    expect(saved[0]!.resultCount).toBe(0);
    expect(saved[0]!.sources).toHaveLength(8);
    expect(saved[1]).toEqual({
      id: "srv-2",
      tool: "web_fetch",
      phase: "failed",
      url: "https://example.com/doc",
      error: "timeout",
    });
  });

  test("高缓存长回合对 cacheReadTokens 按折算权重计入预算不误杀，超出折算预算或未命中累计仍正常熔断", async () => {
    expect(CACHE_READ_BUDGET_WEIGHT).toBe(0.1);
    expect(
      calculateTurnBudgetTokens({
        uncachedInputTokens: 1_000,
        cacheReadTokens: 100_000,
        cacheWriteTokens: 500,
        outputTokens: 500,
      }),
    ).toBe(12_000);

    const highCacheTurns = Array.from({ length: 20 }, (_, i): readonly LlmStreamChunk[] => [
      {
        type: "tool_call_delta",
        index: 0,
        id: `hc_${i}`,
        name: "read_file",
        argumentsDelta: JSON.stringify({ step: i }),
      },
      {
        type: "usage",
        usage: {
          uncachedInputTokens: 1_000,
          cacheReadTokens: 100_000,
          cacheWriteTokens: 500,
          outputTokens: 500,
        },
      },
      { type: "finish", stopReason: "tool_use" },
    ]);
    highCacheTurns.push([
      { type: "text_delta", text: "20 steps with high cache finished" },
      {
        type: "usage",
        usage: {
          uncachedInputTokens: 1_000,
          cacheReadTokens: 100_000,
          cacheWriteTokens: 0,
          outputTokens: 400,
        },
      },
      { type: "finish", stopReason: "stop" },
    ]);

    const highCacheEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: createScriptedProvider(highCacheTurns),
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: (call) => Promise.resolve({ output: `ok:${call.id}`, isError: false }),
      onEvent: (event) => {
        highCacheEvents.push(event);
      },
      appendTurn: () => Promise.resolve(),
      guard: { maxTotalTokens: 512_000, maxConsecutiveDuplicates: 3 },
      signal: new AbortController().signal,
    });
    expect(highCacheEvents.at(-1)).toEqual({
      type: "turn_end",
      totalIterations: 21,
      stopReason: "stop",
      truncated: false,
    });

    const excessiveCacheTurns = Array.from({ length: 12 }, (_, i): readonly LlmStreamChunk[] => [
      {
        type: "tool_call_delta",
        index: 0,
        id: `ec_${i}`,
        name: "read_file",
        argumentsDelta: JSON.stringify({ step: i }),
      },
      {
        type: "usage",
        usage: {
          uncachedInputTokens: 1_000,
          cacheReadTokens: 90_000,
          cacheWriteTokens: 0,
          outputTokens: 1_000,
        },
      },
      { type: "finish", stopReason: "tool_use" },
    ]);
    const excessiveCacheEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: createScriptedProvider(excessiveCacheTurns),
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: (call) => Promise.resolve({ output: `ok:${call.id}`, isError: false }),
      onEvent: (event) => {
        excessiveCacheEvents.push(event);
      },
      appendTurn: () => Promise.resolve(),
      guard: { maxTotalTokens: 110_000, maxConsecutiveDuplicates: 3 },
      signal: new AbortController().signal,
    });
    expect(excessiveCacheEvents.at(-1)).toMatchObject({
      type: "loop_aborted",
      reason: "token_budget",
    });

    const uncachedMultiTurnEvents: AgentLoopEvent[] = [];
    await runAgentLoop({
      provider: createScriptedProvider([
        [
          { type: "tool_call_delta", index: 0, id: "u1", name: "step_a", argumentsDelta: "{}" },
          {
            type: "usage",
            usage: { uncachedInputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 100, outputTokens: 200 },
          },
          { type: "finish", stopReason: "tool_use" },
        ],
        [
          { type: "tool_call_delta", index: 0, id: "u2", name: "step_b", argumentsDelta: "{}" },
          {
            type: "usage",
            usage: { uncachedInputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
          },
          { type: "finish", stopReason: "tool_use" },
        ],
      ]),
      getContext: () => Promise.resolve({ system: [], tools: [], messages: [] }),
      executeTool: () => Promise.resolve({ output: "ok", isError: false }),
      onEvent: (event) => {
        uncachedMultiTurnEvents.push(event);
      },
      appendTurn: () => Promise.resolve(),
      guard: { maxIterations: 5, maxTotalTokens: 1_000, maxConsecutiveDuplicates: 3 },
      signal: new AbortController().signal,
    });
    expect(uncachedMultiTurnEvents.at(-1)).toMatchObject({
      type: "loop_aborted",
      reason: "token_budget",
    });
  });
});
