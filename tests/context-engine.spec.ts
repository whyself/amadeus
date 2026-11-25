import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assemblePrompt,
  COMPACTION_SUMMARY_OPEN_TAG,
  computePressureBudgets,
  createContextEnginePlugin,
  createRuntimeBridge,
  createToolTruncationHook,
  estimateMessageTokens,
  estimateTokens,
  formatIsoDate,
  freezePrefix,
  HookRunner,
  JsonlSessionStore,
  PermissionGate,
  PluginHost,
  projectToLlmMessages,
  relieveContextPressure,
  runAgentLoop,
  SegmentedSessionStore,
  sliceHeadByTokens,
  sliceTailByTokens,
  ToolRegistry,
} from "../src/index.ts";
import type {
  LlmStreamChunk,
  ModelProvider,
  ModelStreamParams,
  ToolDefinition,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-context-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("estimateTokens & 安全边界切片", () => {
  test("区分中英文密度并避免切碎代理对 emoji 与单行内容", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("你好世界")).toBe(5);
    expect(estimateTokens("你好世界")).toBeGreaterThan(estimateTokens("abcd"));

    const emojiText = "🚀".repeat(50);
    const head = sliceHeadByTokens(emojiText, 10);
    const tail = sliceTailByTokens(emojiText, 10);
    expect(head.length % 2).toBe(0);
    expect(tail.length % 2).toBe(0);
    expect(estimateTokens(head)).toBeLessThanOrEqual(10);
    expect(estimateTokens(tail)).toBeLessThanOrEqual(10);
  });
});

describe("freezePrefix & assemblePrompt", () => {
  test("工具按字典序深冻结并产出确定性 prefixHash，支持外层重冻换血与尾消息元信息附加", () => {
    const toolsA = [
      { name: "z_tool", description: "z", inputSchema: { type: "object" } },
      { name: "a_tool", description: "a", inputSchema: { type: "object" } },
    ];
    const toolsB = [...toolsA].reverse();
    const systemBlocks = [
      { text: "You are Amadeus.", cacheControl: "ephemeral" as const },
      { text: "Snapshot v1", cacheControl: "ephemeral" as const },
    ];

    const p1 = freezePrefix({ systemBlocks, tools: toolsA });
    const p2 = freezePrefix({ systemBlocks, tools: toolsB });

    expect(p1.prefixHash).toBe(p2.prefixHash);
    expect(p1.stableTools.map((t) => t.name)).toEqual(["a_tool", "z_tool"]);
    expect(formatIsoDate(new Date(2026, 10, 21, 23, 30, 0))).toBe("2026-11-21");

    const plain = assemblePrompt(p1, [{ role: "user", content: "早安" }]);
    expect(plain.messages[0]).toEqual({ role: "user", content: "早安" });
    expect(plain.system[0]?.cacheControl).toBe("ephemeral");
    expect(plain.system[1]?.cacheControl).toBe("ephemeral");

    const withMeta = assemblePrompt(p1, [{ role: "user", content: "今天有啥 DDL" }], {
      turnMetaLines: ["current_date: 2026-11-22", "  "],
    });
    expect(withMeta.messages[0]).toEqual({
      role: "user",
      content: "<turn_meta>\ncurrent_date: 2026-11-22\n</turn_meta>\n今天有啥 DDL",
    });

    const refreshed = freezePrefix({
      systemBlocks: [
        { text: "You are Amadeus.", cacheControl: "ephemeral" as const },
        { text: "Snapshot v2 (refreshed after compaction)", cacheControl: "ephemeral" as const },
      ],
      tools: toolsA,
    });
    expect(refreshed.prefixHash).not.toBe(p1.prefixHash);
    expect(p1.systemBlocks[1]?.text).toBe("Snapshot v1");
    expect(refreshed.systemBlocks[1]?.text).toBe("Snapshot v2 (refreshed after compaction)");
  });
});

describe("createToolTruncationHook", () => {
  test("超限工具输出落盘并保留头尾预览，且显式跳过 read_file", async () => {
    const dir = await makeTempDir();
    const offloaded: Array<{ callId: string; path: string }> = [];
    const hook = createToolTruncationHook({
      offloadDir: dir,
      maxInlineTokens: 200,
      headTokens: 80,
      tailTokens: 40,
      onOffloaded: (callId, offloadPath) => {
        offloaded.push({ callId, path: offloadPath });
      },
    });

    const dummyTool: ToolDefinition = {
      name: "browser_snapshot",
      description: "snap",
      inputSchema: { type: "object" },
      riskLevel: "read_only",
      concurrencySafe: true,
      execute: () => Promise.resolve(""),
    };

    const bigText = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：课程作业与正文内容测试片段`).join(
      "\n",
    );
    const truncated = await hook({
      call: { id: "call_big", name: "browser_snapshot", argumentsJson: "{}" },
      args: {},
      tool: dummyTool,
      output: bigText,
      isError: false,
    });

    expect(truncated).toBeDefined();
    expect(offloaded).toHaveLength(1);
    expect(truncated?.output).toContain("第 1 行");
    expect(truncated?.output).toContain("第 120 行");
    expect(truncated?.output).toContain("use read_file".toLowerCase().slice(4));
    expect(await readFile(offloaded[0]?.path ?? "", "utf8")).toBe(bigText);

    const skipped = await hook({
      call: { id: "call_read", name: "read_file", argumentsJson: "{}" },
      args: {},
      tool: { ...dummyTool, name: "read_file" },
      output: bigText,
      isError: false,
    });
    expect(skipped).toBeUndefined();

    const tools = new ToolRegistry();
    const hooks = new HookRunner();
    const host = new PluginHost(tools, hooks);
    await host.load(
      createContextEnginePlugin({
        truncation: { offloadDir: dir, maxInlineTokens: 200, headTokens: 80, tailTokens: 40 },
      }),
    );
    expect(host.isLoaded("context-engine")).toBe(true);

    tools.register({
      name: "big_dump",
      description: "dump big text",
      inputSchema: { type: "object" },
      riskLevel: "read_only",
      concurrencySafe: true,
      execute: () => Promise.resolve(bigText),
    });

    const bridge = createRuntimeBridge({
      tools,
      hooks,
      permissions: new PermissionGate({ mode: "default", deny: [], ask: [], allow: [] }),
    });
    const store = new JsonlSessionStore(path.join(dir, "session.jsonl"));
    await store.append({ type: "user_message", content: "dump", channel: "cli" });

    let turnIdx = 0;
    const provider: ModelProvider = {
      modelId: "single-model",
      async *stream(): AsyncIterable<LlmStreamChunk> {
        if (turnIdx++ === 0) {
          yield { type: "tool_call_delta", index: 0, id: "c_dump", name: "big_dump", argumentsDelta: "{}" };
          yield { type: "finish", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "done" };
        yield { type: "finish", stopReason: "stop" };
      },
    };

    await runAgentLoop({
      provider,
      getContext: bridge.wrapGetContext(async () => ({
        system: [],
        tools: tools.getSchemas(),
        messages: projectToLlmMessages(await store.loadAll()),
      })),
      executeTool: bridge.executeTool,
      isConcurrencySafe: bridge.isConcurrencySafe,
      onEvent: bridge.wrapOnEvent(() => {}),
      appendTurn: async (turn) => {
        await store.appendTurn(turn);
      },
      guard: { maxIterations: 4, maxTotalTokens: 50_000, maxConsecutiveDuplicates: 2, turnTimeoutMs: 5_000 },
      signal: new AbortController().signal,
    });

    const savedEvents = await store.loadAll();
    const toolEv = savedEvents.find((e) => e.type === "tool_result");
    expect(toolEv?.type === "tool_result" ? toolEv.offloadPath : undefined).toBeDefined();
    expect(await readFile(toolEv?.type === "tool_result" ? (toolEv.offloadPath ?? "") : "", "utf8")).toBe(
      bigText,
    );

    await host.unloadAll();
  });
});

describe("单水位两段递进减压（Tool Clearing -> Compaction）", () => {
  test("未达触发水位时不修改历史；阶段 A 压至 55% 以下时跳过 Compaction", async () => {
    const dir = await makeTempDir();
    const store = new SegmentedSessionStore(dir);

    await store.append({ type: "user_message", content: "查网页 1", channel: "cli" });
    await store.append({
      type: "assistant_message",
      content: "",
      toolCalls: [{ id: "c1", name: "browser_snapshot", argumentsJson: "{}" }],
      stopReason: "tool_use",
    });
    await store.append({
      type: "tool_result",
      callId: "c1",
      toolName: "browser_snapshot",
      content: "中文长网页快照内容".repeat(250),
      isError: false,
      durationMs: 10,
    });
    await store.append({ type: "assistant_message", content: "总结 1", stopReason: "stop" });

    for (let i = 2; i <= 4; i++) {
      await store.append({ type: "user_message", content: `最近回合 ${i}`, channel: "cli" });
      await store.append({ type: "assistant_message", content: `回复 ${i}`, stopReason: "stop" });
    }

    let llmCalled = 0;
    const unusedProvider: ModelProvider = {
      modelId: "single-model",
      async *stream(): AsyncIterable<LlmStreamChunk> {
        llmCalled++;
        yield { type: "finish", stopReason: "stop" };
      },
    };

    const config = {
      contextWindow: 10_000,
      maxOutputTokens: 1_000,
      outputReserveBuffer: 1_000,
      triggerRatio: 0.7,
      reliefRatio: 0.55,
      keepRecentTurns: 3,
      minTokensToClear: 300,
    };

    expect(computePressureBudgets(config).triggerTokens).toBe(7_000);
    expect(computePressureBudgets(config).reliefTargetTokens).toBe(5_500);

    const below = await relieveContextPressure({
      store,
      provider: unusedProvider,
      system: [{ text: "core", cacheControl: "ephemeral" }],
      tools: [],
      lastActualInputTokens: 6_000,
      config,
      signal: new AbortController().signal,
    });
    expect(below).toEqual({ action: "none" });
    expect(llmCalled).toBe(0);

    const cleared = await relieveContextPressure({
      store,
      provider: unusedProvider,
      system: [{ text: "core", cacheControl: "ephemeral" }],
      tools: [],
      lastActualInputTokens: 7_200,
      config,
      signal: new AbortController().signal,
    });
    expect(cleared.action).toBe("tool_cleared");
    expect(llmCalled).toBe(0);

    const projected = projectToLlmMessages(await store.loadAll());
    const clearedToolMsg = projected.find((m) => m.role === "tool");
    expect(clearedToolMsg?.role === "tool" ? clearedToolMsg.content : "").toContain(
      "Tool output cleared: tool=browser_snapshot",
    );
  });

  test("阶段 A 无法压回 55% 时进入阶段 B：复放前缀白嫖热缓存、压缩切段并做 Fail-Closed 校验", async () => {
    const dir = await makeTempDir();
    const store = new SegmentedSessionStore(dir);

    for (let i = 1; i <= 6; i++) {
      await store.append({
        type: "user_message",
        content: `第 ${i} 轮深度讨论问题：` + "约束与细节说明".repeat(35),
        channel: "cli",
      });
      await store.append({
        type: "assistant_message",
        content: `第 ${i} 轮详细回复：` + "工程结论与步骤".repeat(35),
        stopReason: "stop",
      });
    }

    const capturedParams: ModelStreamParams[] = [];
    const summaryText = [
      "## 当前目标与意图",
      "- 完成上下文引擎设计",
      "## 已确认决策、约束与背景",
      "- 单水位两段递进",
      "## 关键事实与指针",
      "- src/context/compaction.ts",
      "## 已完成进展与修复",
      "- (none)",
      "## 待办事项",
      "- 跑单测",
      "## 当前正在进行",
      "- 压缩验证",
      "## 下一步",
      "- 运行 bun test",
    ].join("\n");

    const provider: ModelProvider = {
      modelId: "single-model",
      async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
        capturedParams.push(params);
        yield { type: "text_delta", text: summaryText };
        yield {
          type: "usage",
          usage: {
            uncachedInputTokens: 200,
            cacheReadTokens: 7_000,
            cacheWriteTokens: 0,
            outputTokens: 120,
          },
        };
        yield { type: "finish", stopReason: "stop" };
      },
    };

    const system = [{ text: "core system", cacheControl: "ephemeral" as const }];
    const tools = [{ name: "read_file", description: "read", inputSchema: { type: "object" } }];
    const config = {
      contextWindow: 10_000,
      maxOutputTokens: 1_000,
      outputReserveBuffer: 1_000,
      triggerRatio: 0.7,
      reliefRatio: 0.55,
      keepRecentTurns: 3,
      retainRatio: 0.16,
    };

    const result = await relieveContextPressure({
      store,
      provider,
      system,
      tools,
      lastActualInputTokens: 7_500,
      config,
      signal: new AbortController().signal,
    });

    expect(result.action).toBe("compacted");
    if (result.action === "compacted") {
      expect(result.previousSegment).toBe(1);
      expect(result.nextSegment).toBe(2);
      expect(result.nextFile.startsWith("segments/0002_")).toBe(true);
    }
    expect(store.getActiveSegment().segment).toBe(2);
    expect(capturedParams).toHaveLength(1);
    expect(capturedParams[0]?.system).toEqual(system);
    expect(capturedParams[0]?.tools).toEqual(tools);
    const lastSent = capturedParams[0]?.messages[capturedParams[0].messages.length - 1];
    expect(lastSent?.role).toBe("user");
    expect(lastSent?.role === "user" ? lastSent.content : "").toContain("## 当前正在进行");

    const allSegments = await store.loadAllSegments();
    expect(allSegments).toHaveLength(2);
    const seg1 = allSegments[0]?.events ?? [];
    expect(seg1[seg1.length - 1]?.type).toBe("segment_sealed");
    expect(seg1[seg1.length - 2]?.type).toBe("usage_recorded");

    const projected = projectToLlmMessages(await store.loadAll());
    expect(projected[0]?.role).toBe("user");
    expect(projected[0]?.role === "user" ? projected[0].content : "").toContain(
      COMPACTION_SUMMARY_OPEN_TAG,
    );
    expect(projected.filter((m) => m.role === "user").length).toBe(4);

    const truncatedProvider: ModelProvider = {
      modelId: "single-model",
      async *stream(): AsyncIterable<LlmStreamChunk> {
        yield { type: "text_delta", text: "半截摘要" };
        yield { type: "finish", stopReason: "max_tokens" };
      },
    };

    const dir2 = await makeTempDir();
    const store2 = new SegmentedSessionStore(dir2);
    for (let i = 1; i <= 5; i++) {
      await store2.append({
        type: "user_message",
        content: "长对话内容".repeat(40),
        channel: "cli",
      });
      await store2.append({
        type: "assistant_message",
        content: "长回复内容".repeat(40),
        stopReason: "stop",
      });
    }

    let failClosedError: unknown;
    try {
      await relieveContextPressure({
        store: store2,
        provider: truncatedProvider,
        system,
        tools,
        lastActualInputTokens: 7_500,
        config,
        signal: new AbortController().signal,
      });
    } catch (error) {
      failClosedError = error;
    }

    expect(failClosedError).toBeInstanceOf(Error);
    expect(store2.getActiveSegment().segment).toBe(1);
    expect((await store2.loadAll()).some((e) => e.type === "segment_sealed")).toBe(false);
  });

  test("深冻结嵌套 ToolSchema、拒绝非七段摘要与拒绝膨胀已清理投影", async () => {
    const nested = { type: "string" };
    const frozen = freezePrefix({
      systemBlocks: [{ text: "sys", cacheControl: "ephemeral" }],
      tools: [{ name: "lookup", description: "lookup", inputSchema: { properties: { q: nested } } }],
    });
    nested.type = "number";
    expect(assemblePrompt(frozen, []).tools[0]?.inputSchema).toMatchObject({
      properties: { q: { type: "string" } },
    });

    const makeSummaryProvider = (text: string): ModelProvider => ({
      modelId: "single-model",
      async *stream(): AsyncIterable<LlmStreamChunk> {
        yield { type: "text_delta", text };
        yield { type: "finish", stopReason: "stop" };
      },
    });

    const dir = await makeTempDir();
    const store = new SegmentedSessionStore(dir);
    await store.append({ type: "user_message", content: "old", channel: "cli" });
    await store.append({
      type: "assistant_message",
      content: "",
      stopReason: "tool_use",
      toolCalls: [{ id: "old", name: "lookup", argumentsJson: "{}" }],
    });
    const tool = await store.append({
      type: "tool_result",
      callId: "old",
      toolName: "lookup",
      content: "result ".repeat(2_000),
      isError: false,
      durationMs: 1,
    });
    await store.append({
      type: "tool_cleared_checkpoint",
      clearedUpToSeq: tool.seq,
      minTokensToClear: 300,
      protectedTools: [],
    });
    for (let i = 0; i < 3; i++) {
      await store.append({ type: "user_message", content: `recent ${i}`, channel: "cli" });
      await store.append({ type: "assistant_message", content: "done", stopReason: "stop" });
    }

    let smallWindowErr: unknown;
    try {
      computePressureBudgets({ contextWindow: 8_000, maxOutputTokens: 1_024 });
    } catch (error) {
      smallWindowErr = error;
    }
    expect(smallWindowErr instanceof Error ? smallWindowErr.message : "").toContain(
      "leaves no pressure budget",
    );

    const beforeTokens = projectToLlmMessages(await store.loadAll()).reduce(
      (sum, m) => sum + estimateMessageTokens(m),
      0,
    );
    let llmCalls = 0;
    const countingProvider = (text: string): ModelProvider => ({
      modelId: "single-model",
      async *stream(): AsyncIterable<LlmStreamChunk> {
        llmCalls++;
        yield { type: "text_delta", text };
        yield { type: "finish", stopReason: "stop" };
      },
    });

    const skippedTiny = await relieveContextPressure({
      store,
      provider: countingProvider("unstructured"),
      system: [],
      tools: [],
      lastActualInputTokens: 75_000,
      config: { contextWindow: 100_000 },
      signal: new AbortController().signal,
    });
    expect(skippedTiny.action).toBe("skipped");
    expect(llmCalls).toBe(0);

    const afterTokens = projectToLlmMessages(await store.loadAll()).reduce(
      (sum, m) => sum + estimateMessageTokens(m),
      0,
    );
    expect(afterTokens).toBeLessThanOrEqual(beforeTokens);

    const dir2 = await makeTempDir();
    const store2 = new SegmentedSessionStore(dir2);
    await store2.append({
      type: "user_message",
      content: "VERY_OLD_ANCHOR ".repeat(200),
      channel: "cli",
    });
    await store2.append({ type: "assistant_message", content: "old reply", stopReason: "stop" });
    await store2.append({
      type: "user_message",
      content: "SECOND_SPAN_FACT ".repeat(180),
      channel: "cli",
    });
    await store2.append({ type: "assistant_message", content: "second reply", stopReason: "stop" });
    for (let i = 0; i < 3; i++) {
      await store2.append({ type: "user_message", content: `tail ${i}`, channel: "cli" });
      await store2.append({ type: "assistant_message", content: "tail reply", stopReason: "stop" });
    }

    const validSevenSection = [
      "当前目标与意图",
      "已确认决策、约束与背景",
      "关键事实与指针",
      "已完成进展与修复",
      "待办事项",
      "当前正在进行",
      "下一步",
    ]
      .map((h) => `## ${h}\n- (none)`)
      .join("\n\n");

    let sectionError: unknown;
    try {
      await relieveContextPressure({
        store: store2,
        provider: makeSummaryProvider("unstructured"),
        system: [],
        tools: [],
        lastActualInputTokens: 75_000,
        config: { contextWindow: 100_000 },
        signal: new AbortController().signal,
      });
    } catch (error) {
      sectionError = error;
    }
    expect(sectionError instanceof Error ? sectionError.message : "").toContain("missing required section");

    const firstCompact = await relieveContextPressure({
      store: store2,
      provider: makeSummaryProvider(validSevenSection.replace("- (none)", "- PRIOR_CHECKPOINT_FACT")),
      system: [],
      tools: [],
      lastActualInputTokens: 75_000,
      config: { contextWindow: 100_000 },
      signal: new AbortController().signal,
    });
    expect(firstCompact.action).toBe("compacted");

    for (let i = 0; i < 2; i++) {
      await store2.append({
        type: "user_message",
        content: `NEW_INCREMENT_${i} `.repeat(120),
        channel: "cli",
      });
      await store2.append({ type: "assistant_message", content: "new reply", stopReason: "stop" });
    }

    let secondCompactionPrompt = "";
    const captureProvider: ModelProvider = {
      modelId: "single-model",
      async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
        secondCompactionPrompt = params.messages.map((m) => m.content).join("\n");
        yield { type: "text_delta", text: validSevenSection };
        yield { type: "finish", stopReason: "stop" };
      },
    };
    const secondCompact = await relieveContextPressure({
      store: store2,
      provider: captureProvider,
      system: [],
      tools: [],
      lastActualInputTokens: 75_000,
      config: { contextWindow: 100_000 },
      signal: new AbortController().signal,
    });
    expect(secondCompact.action).toBe("compacted");
    expect(store2.getActiveSegment().segment).toBe(3);
    expect(secondCompactionPrompt).toContain("PRIOR_CHECKPOINT_FACT");
    expect(secondCompactionPrompt).not.toContain("VERY_OLD_ANCHOR");
  });
});
