import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  emptyUsage,
  JsonlSessionStore,
  loadImageRef,
  persistImageBlob,
  projectSessionMetrics,
  projectToLlmMessages,
  projectToLlmMessagesWithImages,
  reconstructRequestAt,
  runAgentLoop,
  SegmentedSessionStore,
} from "../src/index.ts";
import type {
  LlmStreamChunk,
  LoopGuardConfig,
  ModelProvider,
  ModelStreamParams,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function createTempSessionPath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-session-"));
  tempDirs.push(dir);
  return path.join(dir, "nested", "session.jsonl");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("JsonlSessionStore", () => {
  test("按顺序追加事件、维护单调 seq 与 parentId 链，并支持跨实例续写", async () => {
    const filePath = await createTempSessionPath();
    const store1 = new JsonlSessionStore(filePath);

    expect(await store1.loadAll()).toEqual([]);

    const [ev1, ev2] = await Promise.all([
      store1.append({ type: "session_created", model: "claude", workspace: "D:\\work" }),
      store1.append({ type: "user_message", content: "hello", channel: "cli" }),
    ]);

    expect(ev1.seq).toBe(1);
    expect(ev1.parentId).toBeNull();
    expect(ev2.seq).toBe(2);
    expect(ev2.parentId).toBe(ev1.id);

    const store2 = new JsonlSessionStore(filePath);
    const ev3 = await store2.append({
      type: "assistant_message",
      content: "hi there",
      stopReason: "stop",
    });

    expect(ev3.seq).toBe(3);
    expect(ev3.parentId).toBe(ev2.id);

    const raw = await readFile(filePath, "utf8");
    expect(raw.startsWith("\uFEFF")).toBe(false);
    expect(raw.includes("\r\n")).toBe(false);
    expect(raw.endsWith("\n")).toBe(true);

    const loaded = await new JsonlSessionStore(filePath).loadAll();
    expect(loaded.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  test("兼容首行 UTF-8 BOM 与 CRLF，并自愈末尾残缺行与中间损坏行", async () => {
    const filePath = await createTempSessionPath();
    const store = new JsonlSessionStore(filePath);
    await store.append({ type: "session_created", model: "m1", workspace: "C:\\ws" });

    const goodLine1 = JSON.stringify({
      id: "id-1",
      seq: 1,
      parentId: null,
      ts: "2026-11-21T00:00:00.000Z",
      type: "user_message",
      content: "first",
      channel: "cli",
    });
    const badMiddleLine = "{corrupted_middle_json";
    const goodLine2 = JSON.stringify({
      id: "id-2",
      seq: 2,
      parentId: "id-1",
      ts: "2026-11-21T00:00:01.000Z",
      type: "assistant_message",
      content: "second",
      stopReason: "stop",
    });
    const truncatedTail = '{"id":"id-3","seq":3,"type":"user_mess';

    const content = `\uFEFF${goodLine1}\r\n${badMiddleLine}\r\n${goodLine2}\r\n${truncatedTail}\r\n`;
    await writeFile(filePath, content, "utf8");

    const result = await new JsonlSessionStore(filePath).load();
    expect(result.events.map((e) => e.id)).toEqual(["id-1", "id-2"]);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toMatchObject({ line: 2, isTrailingLine: false });
    expect(result.warnings[1]).toMatchObject({ line: 4, isTrailingLine: true });
  });
});

describe("projectToLlmMessages & projectSessionMetrics", () => {
  test("按 segment_started 与 tool_cleared_checkpoint 无损投影并保留受保护工具", async () => {
    const filePath = await createTempSessionPath();
    const store = new JsonlSessionStore(filePath);

    await store.append({
      type: "segment_started",
      segment: 2,
      prevSegment: 1,
      prevFile: "segments/0001_2026-11-24.jsonl",
      coveredUpToSeq: 3,
      handoffSummary: "Goal: ship session store.",
      compactionModel: "m1",
    });

    await store.append({ type: "user_message", content: "inspect page and memory", channel: "cli" });
    await store.append({
      type: "assistant_message",
      content: "",
      toolCalls: [
        { id: "c1", name: "fetch_html", argumentsJson: "{}" },
        { id: "c2", name: "memory_search", argumentsJson: "{}" },
      ],
      stopReason: "tool_use",
    });
    const bigHtml = await store.append({
      type: "tool_result",
      callId: "c1",
      toolName: "fetch_html",
      content: "x".repeat(1200),
      offloadPath: ".pa/tmp/fetch_html_c1.txt",
      isError: false,
      durationMs: 20,
    });
    await store.append({
      type: "tool_result",
      callId: "c2",
      toolName: "memory_search",
      content: "m".repeat(1200),
      isError: false,
      durationMs: 5,
    });
    await store.append({
      type: "tool_cleared_checkpoint",
      clearedUpToSeq: bigHtml.seq + 1,
      minTokensToClear: 250,
      protectedTools: ["memory_search"],
    });
    await store.append({
      type: "hook_blocked",
      hookName: "perm_gate",
      toolName: "send_mail",
      reason: "denied",
    });
    await store.append({
      type: "usage_recorded",
      usage: {
        uncachedInputTokens: 200,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        outputTokens: 100,
      },
    });

    const events = await store.loadAll();
    const messages = projectToLlmMessages(events);

    expect(messages[0]).toEqual({
      role: "user",
      content: "[Compaction Handoff Summary]\nGoal: ship session store.",
    });
    expect(messages[1]).toEqual({ role: "user", content: "inspect page and memory" });
    expect(messages[2]?.role).toBe("assistant");
    expect(messages[3]).toEqual({
      role: "tool",
      callId: "c1",
      toolName: "fetch_html",
      content:
        "[Tool output cleared: tool=fetch_html, originalTokens=300, offloadPath=.pa/tmp/fetch_html_c1.txt]",
      isError: false,
    });
    expect(messages[4]).toEqual({
      role: "tool",
      callId: "c2",
      toolName: "memory_search",
      content: "m".repeat(1200),
      isError: false,
    });

    const metrics = projectSessionMetrics(events);
    expect(metrics.turnCount).toBe(1);
    expect(metrics.toolCallCount).toBe(2);
    expect(metrics.toolErrorCount).toBe(0);
    expect(metrics.hookBlockedCount).toBe(1);
    expect(metrics.cacheHitRatio).toBeCloseTo(0.8);
  });

  test("孤儿 tool_result 被剔除，崩溃遗留的未闭合 toolCalls 自动补全中断占位结果", async () => {
    const filePath = await createTempSessionPath();
    const store = new JsonlSessionStore(filePath);

    await store.append({
      type: "tool_result",
      callId: "orphan_1",
      toolName: "read_file",
      content: "stray",
      isError: false,
      durationMs: 1,
    });
    await store.append({ type: "user_message", content: "run tool", channel: "cli" });
    await store.append({
      type: "assistant_message",
      content: "",
      toolCalls: [{ id: "lost_call", name: "fetch_page", argumentsJson: "{}" }],
      stopReason: "tool_use",
    });

    const messages = projectToLlmMessages(await store.loadAll());
    expect(messages).toEqual([
      { role: "user", content: "run tool" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "lost_call", name: "fetch_page", argumentsJson: "{}" }],
      },
      {
        role: "tool",
        callId: "lost_call",
        toolName: "fetch_page",
        content: "Error: tool execution was interrupted before a result was recorded.",
        isError: true,
      },
    ]);
  });
});

describe("AgentLoop + JsonlSessionStore 端到端闭环", () => {
  test("微内核持久化写入 session.jsonl 后可冷重启恢复并继续对话", async () => {
    const filePath = await createTempSessionPath();
    const guard: LoopGuardConfig = {
      maxIterations: 4,
      maxTotalTokens: 50_000,
      maxConsecutiveDuplicates: 2,
      turnTimeoutMs: 5_000,
    };

    const scriptedTurns: readonly (readonly LlmStreamChunk[])[] = [
      [
        { type: "tool_call_delta", index: 0, id: "call_1", name: "get_status", argumentsDelta: "{}" },
        {
          type: "usage",
          usage: { uncachedInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 400, outputTokens: 20 },
        },
        { type: "finish", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "status is green" },
        {
          type: "usage",
          usage: { uncachedInputTokens: 50, cacheReadTokens: 450, cacheWriteTokens: 0, outputTokens: 15 },
        },
        { type: "finish", stopReason: "stop" },
      ],
    ];

    let turnIdx = 0;
    const provider: ModelProvider = {
      modelId: "single-model",
      async *stream(_params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
        const chunks = scriptedTurns[turnIdx++];
        if (!chunks) throw new Error("unexpected turn");
        for (const chunk of chunks) {
          yield chunk;
        }
      },
    };

    const store = new JsonlSessionStore(filePath);
    await store.append({ type: "session_created", model: provider.modelId, workspace: "C:\\amadeus" });
    await store.append({ type: "user_message", content: "check status", channel: "cli" });

    await runAgentLoop({
      provider,
      getContext: async () => ({
        system: [{ text: "core system", cacheControl: "ephemeral" }],
        tools: [],
        messages: projectToLlmMessages(await store.loadAll()),
      }),
      executeTool: () => Promise.resolve({ output: "green", isError: false }),
      onEvent: () => {},
      appendTurn: async (turn) => {
        await store.appendTurn(turn);
      },
      guard,
      signal: new AbortController().signal,
    });

    const restartedStore = new JsonlSessionStore(filePath);
    const events = await restartedStore.loadAll();
    const projected = projectToLlmMessages(events);
    const metrics = projectSessionMetrics(events);

    expect(projected).toEqual([
      { role: "user", content: "check status" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "get_status", argumentsJson: "{}" }],
      },
      {
        role: "tool",
        callId: "call_1",
        toolName: "get_status",
        content: "green",
        isError: false,
      },
      { role: "assistant", content: "status is green" },
    ]);
    expect(metrics.turnCount).toBe(2);
    expect(metrics.toolCallCount).toBe(1);
    expect(metrics.totalUsage).toEqual({
      uncachedInputTokens: 150,
      cacheReadTokens: 450,
      cacheWriteTokens: 400,
      outputTokens: 35,
    });
    expect(metrics.cacheHitRatio).toBeCloseTo(0.45);
  });

  test("图片经 Blob 外置落盘、session.jsonl 零 Base64，并支持按需加载与缺失降级", async () => {
    const filePath = await createTempSessionPath();
    const sessionDir = path.dirname(filePath);
    const store = new JsonlSessionStore(filePath);
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
      "base64",
    );

    const userImgRef = await persistImageBlob(
      path.join(sessionDir, "blobs"),
      { mediaType: "image/png", dataBase64: pngBase64 },
      sessionDir,
    );
    await store.append({
      type: "user_message",
      content: "看看这张截图",
      channel: "web",
      images: [userImgRef],
    });
    await store.appendTurn({
      assistantText: "",
      reasoningText: "",
      toolCalls: [{ id: "shot_1", name: "browser_screenshot", argumentsJson: "{}" }],
      results: [
        {
          callId: "shot_1",
          name: "browser_screenshot",
          output: "ok",
          images: [{ mediaType: "image/png", dataBase64: pngBase64 }],
          isError: false,
          durationMs: 10,
        },
      ],
      usage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
      stopReason: "tool_use",
    });

    const rawJsonl = await readFile(filePath, "utf8");
    expect(rawJsonl.includes(pngBase64)).toBe(false);
    expect(rawJsonl.includes("blobs/")).toBe(true);

    const events = await store.loadAll();
    const projected = await projectToLlmMessagesWithImages(events, sessionDir);
    expect(projected[0]).toEqual({
      role: "user",
      content: "看看这张截图",
      images: [{ mediaType: "image/png", dataBase64: pngBase64 }],
    });
    expect(projected[2]).toEqual({
      role: "tool",
      callId: "shot_1",
      toolName: "browser_screenshot",
      content: "ok",
      isError: false,
      images: [{ mediaType: "image/png", dataBase64: pngBase64 }],
    });

    await rm(path.join(sessionDir, "blobs"), { recursive: true, force: true });
    const degraded = await projectToLlmMessagesWithImages(events, sessionDir);
    expect(degraded[0]?.role === "user" ? degraded[0].content : "").toContain("Image omitted");
    expect(degraded[0]?.role === "user" ? degraded[0].images : undefined).toBeUndefined();
  });

  test("残缺无换行尾行续写自愈、并发 appendTurn 不交叉、坏负载拒收与重复 callId 一一配对", async () => {
    const filePath = await createTempSessionPath();
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, '{"type":"user_message","content":"interrupted');
    const store = new JsonlSessionStore(filePath);
    const recovered = await store.append({ type: "user_message", content: "new", channel: "cli" });
    const reloaded = await new JsonlSessionStore(filePath).loadAll();
    expect(reloaded.map((e) => e.id)).toEqual([recovered.id]);

    const filePath2 = await createTempSessionPath();
    const store2 = new JsonlSessionStore(filePath2);
    const makeTurn = (id: string) => ({
      assistantText: id,
      reasoningText: "",
      toolCalls: [{ id, name: "lookup", argumentsJson: "{}" }],
      results: [{ callId: id, name: "lookup", output: `result ${id}`, isError: false, durationMs: 1 }],
      usage: emptyUsage(),
      stopReason: "tool_use" as const,
    });
    await Promise.all([store2.appendTurn(makeTurn("a")), store2.appendTurn(makeTurn("b"))]);
    const projectedTurns = projectToLlmMessages(await store2.loadAll());
    expect(projectedTurns.filter((m) => m.role === "tool").map((m) => m.content)).toEqual([
      "result a",
      "result b",
    ]);

    const filePath3 = await createTempSessionPath();
    await mkdir(path.dirname(filePath3), { recursive: true });
    await writeFile(
      filePath3,
      `${JSON.stringify({ type: "user_message", id: "bad", seq: 1, parentId: null, ts: "2026-11-21T00:00:00Z" })}\n`,
    );
    const loadedBad = await new JsonlSessionStore(filePath3).load();
    expect(loadedBad.events).toHaveLength(0);
    expect(loadedBad.warnings).toHaveLength(1);

    const dupProjected = projectToLlmMessages([
      {
        type: "assistant_message",
        id: "a1",
        seq: 1,
        parentId: null,
        ts: "2026-11-21T00:00:00Z",
        content: "",
        stopReason: "tool_use",
        toolCalls: [
          { id: "dup", name: "first", argumentsJson: "{}" },
          { id: "dup", name: "second", argumentsJson: "{}" },
        ],
      },
    ]);
    const assistant = dupProjected.find((m) => m.role === "assistant");
    expect(assistant?.role === "assistant" ? assistant.toolCalls : []).toHaveLength(1);
    expect(dupProjected.filter((m) => m.role === "tool")).toHaveLength(1);

    const sessionDir = path.dirname(filePath);
    let escapeError: unknown;
    try {
      await loadImageRef({ path: "../outside.png", mediaType: "image/png" }, sessionDir);
    } catch (error) {
      escapeError = error;
    }
    expect(escapeError instanceof Error ? escapeError.message : "").toContain("escapes baseDir");
  });
});

describe("SegmentedSessionStore 切段、崩溃前滚与 100% 请求重建", () => {
  test("按压缩原子切段、跨段去重统计、模拟指针滞后自动前滚，并精确还原任意一步请求", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-seg-"));
    tempDirs.push(dir);
    const fixedDate = new Date(2026, 10, 25, 10, 0, 0);
    const store = new SegmentedSessionStore(dir, () => fixedDate);

    await store.append({ type: "session_created", model: "m-v1", workspace: "C:\\ws" });
    const u1 = await store.append({
      type: "user_message",
      content: "old turn",
      channel: "cli",
    });
    await store.append({
      type: "request_header",
      reason: "initial",
      header: {
        model: "m-v1",
        prefixHash: "hash_v1",
        system: [{ text: "SYS_V1", cacheControl: "ephemeral" }],
        tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }],
      },
    });
    const a1 = await store.append({
      type: "assistant_message",
      content: "old reply",
      stopReason: "stop",
    });
    await store.append({
      type: "usage_recorded",
      usage: { uncachedInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20 },
      source: "turn",
    });
    const u2 = await store.append({
      type: "user_message",
      content: "recent turn",
      channel: "cli",
      turnMetaLines: ["current_date: 2026-11-25"],
    });
    const a2 = await store.append({
      type: "assistant_message",
      content: "recent reply",
      stopReason: "stop",
    });
    await store.append({
      type: "usage_recorded",
      usage: { uncachedInputTokens: 120, cacheReadTokens: 80, cacheWriteTokens: 0, outputTokens: 25 },
      source: "turn",
    });

    const seg1Events = await store.loadAll();
    const recA1 = reconstructRequestAt(seg1Events, a1.seq);
    expect(recA1.model).toBe("m-v1");
    expect(recA1.system).toEqual([{ text: "SYS_V1", cacheControl: "ephemeral" }]);
    expect(recA1.messages).toEqual([{ role: "user", content: "old turn" }]);

    const recA2 = reconstructRequestAt(seg1Events, a2.seq);
    expect(recA2.messages).toEqual([
      { role: "user", content: "old turn" },
      { role: "assistant", content: "old reply" },
      { role: "user", content: "<turn_meta>\ncurrent_date: 2026-11-25\n</turn_meta>\nrecent turn" },
    ]);

    const rotated = await store.rotateSegment({
      coveredUpToSeq: a1.seq,
      handoffSummary: "Summary of turn 1",
      compactionModel: "m-v1",
      compactionUsage: {
        uncachedInputTokens: 50,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        outputTokens: 30,
      },
      retainedEvents: [u2, a2],
    });

    expect(rotated.previousSegment).toBe(1);
    expect(rotated.nextSegment).toBe(2);
    expect(rotated.nextFile).toBe("segments/0002_2026-11-25.jsonl");
    expect(store.getActiveSegment().segment).toBe(2);

    await store.append({
      type: "user_message",
      content: "after rotate",
      channel: "cli",
    });
    await store.append({
      type: "request_header",
      reason: "initial",
      header: {
        model: "m-v2",
        prefixHash: "hash_v2",
        system: [{ text: "SYS_V2", cacheControl: "ephemeral" }],
        tools: [],
      },
    });
    const a3 = await store.append({
      type: "assistant_message",
      content: "seg2 reply",
      stopReason: "stop",
    });
    await store.append({
      type: "usage_recorded",
      usage: { uncachedInputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 15 },
      source: "turn",
    });

    const seg2Events = await store.loadAll();
    const recA3 = reconstructRequestAt(seg2Events, a3.seq);
    expect(recA3.model).toBe("m-v2");
    expect(recA3.prefixHash).toBe("hash_v2");
    expect(recA3.messages).toEqual([
      { role: "user", content: "[Compaction Handoff Summary]\nSummary of turn 1" },
      { role: "user", content: "<turn_meta>\ncurrent_date: 2026-11-25\n</turn_meta>\nrecent turn" },
      { role: "assistant", content: "recent reply" },
      { role: "user", content: "after rotate" },
    ]);

    const fullHistory = await store.loadFullHistory();
    expect(fullHistory.filter((e) => e.type === "user_message").map((e) => e.content)).toEqual([
      u1.content,
      u2.content,
      "after rotate",
    ]);
    const fullMetrics = projectSessionMetrics(fullHistory);
    expect(fullMetrics.turnCount).toBe(3);
    expect(fullMetrics.totalUsage.outputTokens).toBe(90);

    await writeFile(
      store.pointerPath,
      JSON.stringify({
        version: 1,
        activeSegment: 1,
        activeFile: rotated.previousFile,
      }),
      "utf8",
    );
    const recoveredStore = new SegmentedSessionStore(dir, () => fixedDate);
    const recoveredActive = await recoveredStore.loadActive();
    expect(recoveredStore.getActiveSegment().segment).toBe(2);
    expect(recoveredActive.events.some((e) => e.type === "segment_started")).toBe(true);
    expect(recoveredActive.events.some((e) => e.type === "assistant_message" && e.content === "seg2 reply")).toBe(true);
  });
});
