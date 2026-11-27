import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
  SessionLockError,
  SessionRecoveryError,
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
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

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

    const carriedAssistant = seg2Events.find(
      (e) => e.type === "assistant_message" && e.carriedFrom !== undefined,
    );
    expect(carriedAssistant).toBeDefined();
    expect(() => reconstructRequestAt(seg2Events, carriedAssistant?.seq ?? 0)).toThrow(/carried copy/);
    await store.releaseLock();
  });

  test("独占写锁、纯只读查询、孤儿候选段屏蔽、损坏封存链拒绝、图片 SHA-256 校验与封存游标分页", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-seg-lock-"));
    tempDirs.push(dir);
    const fixedDate = new Date(2026, 10, 25, 10, 0, 0);
    const store1 = new SegmentedSessionStore(dir, () => fixedDate);
    const report1 = await store1.openAndRecover();
    expect(report1.activeSegment).toBe(1);

    const store2 = new SegmentedSessionStore(dir, () => fixedDate);
    let lockErr: unknown;
    try {
      await store2.openAndRecover();
    } catch (e) {
      lockErr = e;
    }
    expect(lockErr).toBeInstanceOf(SessionLockError);

    let writeErr: unknown;
    try {
      await store2.append({ type: "user_message", content: "blocked", channel: "cli" });
    } catch (e) {
      writeErr = e;
    }
    expect(writeErr).toBeInstanceOf(SessionLockError);

    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
    const imgRef = await persistImageBlob(
      store1.blobDir,
      { mediaType: "image/png", dataBase64: pngBase64 },
      dir,
    );
    expect(imgRef.sha256).toHaveLength(64);
    const loadedImg = await loadImageRef(imgRef, dir);
    expect(loadedImg.dataBase64).toBe(pngBase64);

    await store1.append({ type: "session_created", model: "m-1", workspace: dir });
    const u1 = await store1.append({
      type: "user_message",
      content: "with img",
      channel: "cli",
      images: [imgRef],
    });
    await store1.rotateSegment({
      coveredUpToSeq: u1.seq,
      handoffSummary: "seg1 summary",
      compactionModel: "m-1",
      compactionUsage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
      retainedEvents: [],
    });
    const u2 = await store1.append({ type: "user_message", content: "seg2 msg", channel: "cli" });
    await store1.rotateSegment({
      coveredUpToSeq: u2.seq,
      handoffSummary: "seg2 summary",
      compactionModel: "m-1",
      compactionUsage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
      retainedEvents: [],
    });
    await store1.append({ type: "user_message", content: "seg3 active", channel: "cli" });
    await store1.releaseLock();

    const orphanPath = path.join(store1.segmentsDir, "0004_2026-11-25.jsonl");
    await writeFile(
      orphanPath,
      `${JSON.stringify({
        id: "orphan-1",
        seq: 1,
        parentId: null,
        ts: fixedDate.toISOString(),
        type: "segment_started",
        segment: 4,
        prevSegment: 3,
        prevFile: "segments/0003_2026-11-25.jsonl",
        handoffSummary: "orphan",
        coveredUpToSeq: 1,
        compactionModel: "m-1",
      })}\n`,
      "utf8",
    );

    await rm(store1.pointerPath, { force: true });
    const readOnlyStore = new SegmentedSessionStore(dir, () => fixedDate);
    const allSegs = await readOnlyStore.loadAllSegments();
    expect(allSegs.map((s) => [s.segment, s.sealed])).toEqual([
      [1, true],
      [2, true],
      [3, false],
    ]);
    expect(await readFile(store1.pointerPath, "utf8").catch(() => null)).toBeNull();

    const sealedPage1 = await readOnlyStore.loadAllSegments({
      sealedOnly: true,
      afterSegment: 0,
      limit: 1,
    });
    expect(sealedPage1.map((s) => s.segment)).toEqual([1]);
    const sealedPage2 = await readOnlyStore.loadAllSegments({
      sealedOnly: true,
      afterSegment: 1,
      limit: 5,
    });
    expect(sealedPage2.map((s) => s.segment)).toEqual([2]);

    const recoverStore = new SegmentedSessionStore(dir, () => fixedDate);
    const recoveryReport = await recoverStore.openAndRecover();
    expect(recoveryReport.activeSegment).toBe(3);
    expect(recoveryReport.recoveredPointer).toBe(true);
    expect(recoveryReport.warnings.some((w) => w.includes("0004_2026-11-25.jsonl"))).toBe(true);
    expect(await readFile(store1.pointerPath, "utf8")).toContain('"activeSegment": 3');

    await writeFile(path.join(dir, imgRef.path), Buffer.from("tampered-bytes"));
    const seg1Loaded = await recoverStore.loadAllSegments({ limit: 1 });
    const degraded = await projectToLlmMessagesWithImages(seg1Loaded[0]?.events ?? [], dir);
    const firstMsg = degraded[0];
    expect(firstMsg?.role).toBe("user");
    expect(firstMsg?.content).toContain("[Image omitted: unavailable]");
    expect(firstMsg?.content).not.toContain("blobs/");
    await recoverStore.releaseLock();

    await writeFile(
      path.join(store1.segmentsDir, "0001_2026-11-26.jsonl"),
      `${JSON.stringify({
        id: "dup-root",
        seq: 1,
        parentId: null,
        ts: fixedDate.toISOString(),
        type: "session_created",
        model: "m-1",
        workspace: dir,
      })}\n`,
      "utf8",
    );
    const corruptStore = new SegmentedSessionStore(dir, () => fixedDate);
    let recErr: unknown;
    try {
      await corruptStore.openAndRecover();
    } catch (e) {
      recErr = e;
    }
    expect(recErr).toBeInstanceOf(SessionRecoveryError);
    await corruptStore.releaseLock();
  });

  test("v6 复审回归：写锁交接游标重同步、封存报错后禁止续写旧段、反链核验摘要与坏图片摘要不丢消息", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-seg-v6-"));
    tempDirs.push(dir);
    const fixedDate = new Date(2026, 10, 25, 11, 0, 0);

    const storeA = new SegmentedSessionStore(dir, () => fixedDate);
    await storeA.openAndRecover();
    const e1 = await storeA.append({ type: "user_message", content: "from A1", channel: "cli" });
    expect(e1.seq).toBe(1);
    await storeA.releaseLock();

    const storeB = new SegmentedSessionStore(dir, () => fixedDate);
    await storeB.openAndRecover();
    const e2 = await storeB.append({ type: "user_message", content: "from B2", channel: "cli" });
    expect(e2.seq).toBe(2);
    expect(e2.parentId).toBe(e1.id);
    await storeB.releaseLock();

    await storeA.openAndRecover();
    const e3 = await storeA.append({ type: "user_message", content: "from A3", channel: "cli" });
    expect(e3.seq).toBe(3);
    expect(e3.parentId).toBe(e2.id);

    const badShaEvent = await storeA.append({
      type: "user_message",
      content: "keep this text despite bad sha",
      channel: "cli",
      images: [{ path: "blobs/missing.png", mediaType: "image/png", sha256: "not-a-valid-hex" }],
    });
    const activeLoaded = await storeA.loadActive();
    expect(activeLoaded.events.some((ev) => ev.id === badShaEvent.id)).toBe(true);
    const projected = await projectToLlmMessagesWithImages(activeLoaded.events, dir);
    const lastProjected = projected[projected.length - 1];
    expect(lastProjected?.role).toBe("user");
    expect(lastProjected?.content).toContain("keep this text despite bad sha");
    expect(lastProjected?.content).toContain("[Image omitted: unavailable]");

    const rotated = await storeA.rotateSegment({
      coveredUpToSeq: e3.seq,
      handoffSummary: "official summary v1",
      compactionModel: "m-1",
      compactionUsage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
      retainedEvents: [],
    });
    await storeA.releaseLock();

    const seg2Raw = await readFile(rotated.nextFilePath, "utf8");
    const tamperedSeg2 = seg2Raw.replace("official summary v1", "tampered summary");
    await writeFile(rotated.nextFilePath, tamperedSeg2, "utf8");
    const tamperCheck = new SegmentedSessionStore(dir, () => fixedDate);
    let tamperErr: unknown;
    try {
      await tamperCheck.openAndRecover();
    } catch (e) {
      tamperErr = e;
    }
    expect(tamperErr).toBeInstanceOf(SessionRecoveryError);
    await tamperCheck.releaseLock();

    const tamperedModelSeg2 = seg2Raw.replace('"compactionModel":"m-1"', '"compactionModel":"m-evil"');
    await writeFile(rotated.nextFilePath, tamperedModelSeg2, "utf8");
    const tamperModelCheck = new SegmentedSessionStore(dir, () => fixedDate);
    let tamperModelErr: unknown;
    try {
      await tamperModelCheck.openAndRecover();
    } catch (e) {
      tamperModelErr = e;
    }
    expect(tamperModelErr).toBeInstanceOf(SessionRecoveryError);
    await tamperModelCheck.releaseLock();
    await writeFile(rotated.nextFilePath, seg2Raw, "utf8");

    const dirLockFail = await mkdtemp(path.join(os.tmpdir(), "amadeus-seg-lockfail-"));
    tempDirs.push(dirLockFail);
    const lockFailStore = new SegmentedSessionStore(dirLockFail, () => fixedDate);
    const realOpen = fsPromises.open;
    const openSpy = spyOn(fsPromises, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      if (String(filePath) === lockFailStore.lockPath && flags === "wx") {
        Reflect.set(handle, "writeFile", async () => {
          throw new Error("simulated disk full during lock write");
        });
      }
      return handle;
    });
    let lockInitErr: unknown;
    try {
      await lockFailStore.openAndRecover();
    } catch (e) {
      lockInitErr = e;
    } finally {
      openSpy.mockRestore();
    }
    expect(lockInitErr).toBeInstanceOf(SessionLockError);
    expect(lockFailStore.isLockHeld()).toBe(false);
    expect(await readFile(lockFailStore.lockPath, "utf8").catch(() => null)).toBeNull();
    await lockFailStore.openAndRecover();
    await lockFailStore.releaseLock();

    const dir2 = await mkdtemp(path.join(os.tmpdir(), "amadeus-seg-v6-seal-"));
    tempDirs.push(dir2);
    const storeSeal = new SegmentedSessionStore(dir2, () => fixedDate);
    await storeSeal.openAndRecover();
    const u1 = await storeSeal.append({ type: "user_message", content: "m1", channel: "cli" });
    const innerActiveStore = Reflect.get(storeSeal, "activeStore") as JsonlSessionStore;
    const origAppendBatch = innerActiveStore.appendBatch.bind(innerActiveStore);
    let injectOnce = true;
    Reflect.set(innerActiveStore, "appendBatch", async (payloads: Parameters<JsonlSessionStore["appendBatch"]>[0]) => {
      const res = await origAppendBatch(payloads);
      if (injectOnce) {
        injectOnce = false;
        throw new Error("simulated failure after seal committed");
      }
      return res;
    });
    let rotateErr: unknown;
    try {
      await storeSeal.rotateSegment({
        coveredUpToSeq: u1.seq,
        handoffSummary: "seal summary",
        compactionModel: "m-1",
        compactionUsage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
        retainedEvents: [],
      });
    } catch (e) {
      rotateErr = e;
    }
    expect(rotateErr).toBeInstanceOf(Error);
    const afterRecoverWrite = await storeSeal.append({
      type: "user_message",
      content: "must land in segment 2",
      channel: "cli",
    });
    expect(storeSeal.getActiveSegment().segment).toBe(2);
    expect(afterRecoverWrite.content).toBe("must land in segment 2");
    const verifiedSegments = await storeSeal.loadAllSegments();
    expect(verifiedSegments.map((s) => [s.segment, s.sealed])).toEqual([
      [1, true],
      [2, false],
    ]);
    await storeSeal.releaseLock();

    const dirBadPtr = await mkdtemp(path.join(os.tmpdir(), "amadeus-seg-badptr-"));
    tempDirs.push(dirBadPtr);
    await writeFile(path.join(dirBadPtr, "notes.txt"), "user text\n", "utf8");
    await writeFile(
      path.join(dirBadPtr, "current.json"),
      JSON.stringify({ version: 1, activeSegment: 1, activeFile: "notes.txt" }),
      "utf8",
    );
    const badPtrStore = new SegmentedSessionStore(dirBadPtr, () => fixedDate);
    let badPtrErr: unknown;
    try {
      await badPtrStore.openAndRecover();
    } catch (e) {
      badPtrErr = e;
    }
    expect(badPtrErr).toBeInstanceOf(SessionRecoveryError);
    await badPtrStore.releaseLock();
    expect(await readFile(path.join(dirBadPtr, "notes.txt"), "utf8")).toBe("user text\n");

    const dirBadHead = await mkdtemp(path.join(os.tmpdir(), "amadeus-seg-badhead-"));
    tempDirs.push(dirBadHead);
    const badHeadStore = new SegmentedSessionStore(dirBadHead, () => fixedDate);
    await badHeadStore.openAndRecover();
    const h1 = await badHeadStore.append({ type: "user_message", content: "h1", channel: "cli" });
    const rotHead = await badHeadStore.rotateSegment({
      coveredUpToSeq: h1.seq,
      handoffSummary: "head summary",
      compactionModel: "m-1",
      compactionUsage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
      retainedEvents: [],
    });
    await badHeadStore.releaseLock();
    const origSeg2 = await readFile(rotHead.nextFilePath, "utf8");
    await writeFile(rotHead.nextFilePath, `{corrupt-first-line\n${origSeg2}`, "utf8");
    const checkBadHead = new SegmentedSessionStore(dirBadHead, () => fixedDate);
    let badHeadErr: unknown;
    try {
      await checkBadHead.openAndRecover();
    } catch (e) {
      badHeadErr = e;
    }
    expect(badHeadErr).toBeInstanceOf(SessionRecoveryError);
    await checkBadHead.releaseLock();

    const outsideSegmentsDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-outside-segs-"));
    tempDirs.push(outsideSegmentsDir);
    const dirJunction = await mkdtemp(path.join(os.tmpdir(), "amadeus-seg-junction-"));
    tempDirs.push(dirJunction);
    await symlink(
      outsideSegmentsDir,
      path.join(dirJunction, "segments"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const junctionStore = new SegmentedSessionStore(dirJunction, () => fixedDate);
    let junctionErr: unknown;
    try {
      await junctionStore.openAndRecover();
    } catch (e) {
      junctionErr = e;
    }
    expect(junctionErr).toBeInstanceOf(SessionRecoveryError);
    await junctionStore.releaseLock();

    const danglingTarget = path.join(outsideSegmentsDir, "nonexistent-target-dir");
    const dirDanglingJunction = await mkdtemp(path.join(os.tmpdir(), "amadeus-seg-dangling-"));
    tempDirs.push(dirDanglingJunction);
    await symlink(
      danglingTarget,
      path.join(dirDanglingJunction, "segments"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const danglingStore = new SegmentedSessionStore(dirDanglingJunction, () => fixedDate);
    let danglingErr: unknown;
    try {
      await danglingStore.openAndRecover();
    } catch (e) {
      danglingErr = e;
    }
    expect(danglingErr).toBeInstanceOf(SessionRecoveryError);
    await danglingStore.releaseLock();
  });

  test("assistant_message.serverActivities 持久化、切段抄录保留、畸形降级剥离不伤正文且与模型投影和指标隔离", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-server-act-store-"));
    tempDirs.push(dir);
    const fixedDate = new Date("2026-11-27T08:00:00.000Z");
    const store = new SegmentedSessionStore(dir, () => fixedDate);
    await store.openAndRecover();

    await store.append({
      type: "request_header",
      reason: "initial",
      header: {
        model: "claude-sonnet-4-5",
        prefixHash: "hash-1",
        system: [{ text: "sys" }],
        tools: [],
      },
    });
    await store.append({ type: "user_message", content: "查下新闻", channel: "cli" });
    await store.appendTurn({
      assistantText: "已查到最新进展。",
      reasoningText: "",
      serverActivities: [
        {
          id: "ws_hist_1",
          tool: "web_search",
          phase: "completed",
          query: "Amadeus news",
          resultCount: 2,
          sources: [{ url: "https://example.com/news", title: "News" }],
        },
      ],
      toolCalls: [],
      results: [],
      usage: { uncachedInputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 15 },
      stopReason: "stop",
    });

    const activeEvents = (await store.loadActive()).events;
    const asst = activeEvents.find((e) => e.type === "assistant_message");
    expect(asst?.type === "assistant_message" && asst.serverActivities).toEqual([
      {
        id: "ws_hist_1",
        tool: "web_search",
        phase: "completed",
        query: "Amadeus news",
        resultCount: 2,
        sources: [{ url: "https://example.com/news", title: "News" }],
      },
    ]);

    const projected = projectToLlmMessages(activeEvents);
    expect(projected).toEqual([
      { role: "user", content: "查下新闻" },
      { role: "assistant", content: "已查到最新进展。" },
    ]);
    const reconstructed = reconstructRequestAt(activeEvents, asst!.seq);
    expect(reconstructed.messages).toEqual([{ role: "user", content: "查下新闻" }]);
    const metrics = projectSessionMetrics(activeEvents);
    expect(metrics.toolCallCount).toBe(0);
    expect(metrics.toolErrorCount).toBe(0);

    await store.rotateSegment({
      coveredUpToSeq: asst!.seq,
      handoffSummary: "summary",
      compactionModel: "claude-sonnet-4-5",
      compactionUsage: {
        uncachedInputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 5,
      },
      retainedEvents: [asst!],
    });
    const seg2Events = (await store.loadActive()).events;
    const carriedAsst = seg2Events.find((e) => e.type === "assistant_message");
    expect(carriedAsst?.type === "assistant_message" && carriedAsst.serverActivities).toEqual([
      {
        id: "ws_hist_1",
        tool: "web_search",
        phase: "completed",
        query: "Amadeus news",
        resultCount: 2,
        sources: [{ url: "https://example.com/news", title: "News" }],
      },
    ]);

    const badFilePath = path.join(dir, "bad-server-activities.jsonl");
    const badLine = JSON.stringify({
      id: "ev-bad-srv",
      seq: 1,
      parentId: null,
      ts: "2026-11-27T08:01:00.000Z",
      type: "assistant_message",
      content: "正文必须保留",
      stopReason: "stop",
      serverActivities: [
        { id: "ok-1", tool: "web_search", phase: "completed", query: "good" },
        { id: "", tool: "unknown_tool", phase: "completed" },
      ],
    });
    await writeFile(badFilePath, `${badLine}\n`, "utf8");
    const singleStore = new JsonlSessionStore(badFilePath);
    const loaded = await singleStore.load();
    expect(loaded.events).toHaveLength(1);
    expect(loaded.warnings.length).toBe(1);
    const recoveredAsst = loaded.events[0]!;
    expect(recoveredAsst.type).toBe("assistant_message");
    if (recoveredAsst.type === "assistant_message") {
      expect(recoveredAsst.content).toBe("正文必须保留");
      expect(recoveredAsst.serverActivities).toEqual([
        { id: "ok-1", tool: "web_search", phase: "completed", query: "good" },
      ]);
    }

    await store.releaseLock();
  });
});
