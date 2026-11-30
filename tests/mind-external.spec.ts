import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { mkdir, mkdtemp, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LlmStreamChunk, ModelProvider, ModelStreamParams } from "../src/core/types.ts";
import { createDefaultSessionHost } from "../src/host/session-host.ts";
import type { HostEvent, HostPlugin } from "../src/host/types.ts";
import {
  createMindPluginWithHandle,
  discoverAgyCandidates,
  discoverClaudeCodeCandidates,
  discoverCodexCandidates,
  encodeExternalBuiltinDocId,
  ExternalSessionsSynchronizer,
  formatExternalSessionDocument,
  MIND_INDEX_SESSIONS_EVENT,
  MIND_READ_HISTORY_TOOL_NAME,
  MIND_SEARCH_HISTORY_TOOL_NAME,
  MindHistoryIndex,
  parseAgyCandidate,
  parseClaudeCodeCandidate,
  parseCodexCandidate,
  redactSecrets,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "amadeus-mind-ext-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

function createToolCallingProvider(): {
  readonly provider: ModelProvider;
  enqueueToolCall(name: string, args: Record<string, unknown>): void;
  readonly lastToolResults: string[];
} {
  const queue: { readonly name: string; readonly args: Record<string, unknown> }[] = [];
  const lastToolResults: string[] = [];
  let callSeq = 0;

  const provider: ModelProvider = {
    modelId: "mock-model",
    async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      const lastMsg = params.messages[params.messages.length - 1];
      if (lastMsg && lastMsg.role === "tool") {
        lastToolResults.push(lastMsg.content);
        yield { type: "text_delta", text: "done" };
        yield { type: "finish", stopReason: "stop" };
        return;
      }
      const nextCall = queue.shift();
      if (nextCall) {
        callSeq++;
        yield {
          type: "tool_call_delta",
          index: 0,
          id: `tc_${callSeq}`,
          name: nextCall.name,
          argumentsDelta: JSON.stringify(nextCall.args),
        };
        yield { type: "finish", stopReason: "tool_use" };
        return;
      }
      yield { type: "text_delta", text: "ok" };
      yield { type: "finish", stopReason: "stop" };
    },
  };

  return {
    provider,
    enqueueToolCall(name, args) {
      queue.push({ name, args });
    },
    lastToolResults,
  };
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3_000,
  stepMs = 40,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return false;
}

describe("mind external sessions sanitize and adapters", () => {
  test("先脱敏再裁剪，覆盖完整与未闭合 PEM、API Key、认证头、环境变量与 URL 凭据", () => {
    const padding = "x".repeat(4_200);
    const raw = [
      "a".repeat(2_500),
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----",
      "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIPartialUnclosedKeyLine1234567890\nMoreBase64KeyBodyWithoutEndMarker1234567890",
      "token sk-ant-api03-abcdefghijklmnopqrstuvwx",
      "ghp_1234567890abcdefghijklmnop",
      "AKIA1234567890ABCDEF",
      "Authorization: Bearer super_secret_token_999999",
      "Cookie: session_id=secret_cookie_value_1234",
      "OPENAI_API_KEY=my-secret-value-9999",
      "postgres://admin:topsecret@db.example.com:5432/prod?api_key=querySecret123",
      padding,
    ].join("\n");

    const redacted = redactSecrets(raw);
    expect(redacted).not.toContain("MIIEpAIBAAKCAQEA");
    expect(redacted).not.toContain("MHcCAQEEIPartialUnclosedKeyLine");
    expect(redacted).not.toContain("sk-ant-api03");
    expect(redacted).not.toContain("ghp_1234567890");
    expect(redacted).not.toContain("AKIA1234567890ABCDEF");
    expect(redacted).not.toContain("super_secret_token_999999");
    expect(redacted).not.toContain("secret_cookie_value_1234");
    expect(redacted).not.toContain("my-secret-value-9999");
    expect(redacted).not.toContain("topsecret");
    expect(redacted).not.toContain("querySecret123");
    expect(redacted).toContain("[REDACTED:PEM_KEY]");
    expect(redacted).toContain("[REDACTED:API_KEY]");
    expect(redacted).toContain("[REDACTED:AUTH_HEADER]");
    expect(redacted).toContain("OPENAI_API_KEY=[REDACTED:ENV_SECRET]");
    expect(redacted).toContain("[REDACTED:URL_CRED]");

    const doc = formatExternalSessionDocument({
      agent: "claude-code",
      sessionId: "sec-1",
      projectName: "demo?token=leak12345",
      title: "use sk-ant-api03-abcdefghijklmnopqrstuvwx for test",
      updatedAtMs: Date.UTC(2026, 10, 26, 12, 0, 0),
      sourcePath: "/tmp/sec-1.jsonl",
      metaSignature: "",
      messages: [
        { role: "user", text: raw, timestampMs: Date.UTC(2026, 10, 26, 12, 0, 0) },
      ],
    });
    expect(doc).not.toBeNull();
    expect(doc!.title).not.toContain("leak12345");
    expect(doc!.title).not.toContain("sk-ant-api03");
    expect(doc!.body).not.toContain("MIIEpAIBAAKCAQEA");
    expect(doc!.body).toContain("已截断超长文本");
  });

  test("Claude Code 适配器跳过 subagents/isMeta/tool_result 并剥离脚手架与损坏尾行", async () => {
    const root = await makeTempDir();
    const projDir = path.join(root, "C--Users-dev-amadeus");
    const subDir = path.join(projDir, "subagents");
    await mkdir(subDir, { recursive: true });

    const mainFile = path.join(projDir, "cc-sess-1.jsonl");
    const lines = [
      JSON.stringify({
        type: "user",
        sessionId: "cc-sess-1",
        cwd: "C:\\Users\\dev\\amadeus",
        timestamp: "2026-11-26T10:00:00.000Z",
        isMeta: true,
        message: { role: "user", content: "meta only" },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "cc-sess-1",
        cwd: "C:\\Users\\dev\\amadeus",
        timestamp: "2026-11-26T10:01:00.000Z",
        message: {
          role: "user",
          content:
            "<system-reminder>secret reminder</system-reminder><ide_opened_file>foo.ts</ide_opened_file>帮我排查 SQLite 锁超时问题",
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "cc-sess-1",
        timestamp: "2026-11-26T10:01:30.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "internal reasoning" },
            { type: "tool_use", name: "bash", input: { cmd: "ls" } },
            { type: "text", text: "建议使用 WAL 模式并设置 busy_timeout，类型为 Map<string, number>。" },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "cc-sess-1",
        isSidechain: true,
        timestamp: "2026-11-26T10:02:00.000Z",
        message: { role: "user", content: "sidechain noise" },
      }),
      '{"type":"assistant","truncated":',
    ];
    await writeFile(mainFile, lines.join("\n"), "utf8");
    await writeFile(
      path.join(subDir, "sub-1.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "sub-1",
        message: { role: "user", content: "subagent work" },
      }),
      "utf8",
    );

    const discovered = await discoverClaudeCodeCandidates([root]);
    expect(discovered.complete).toBe(true);
    expect(discovered.candidates).toHaveLength(1);

    const parsed = await parseClaudeCodeCandidate(discovered.candidates[0]!);
    expect(parsed.session).not.toBeNull();
    expect(parsed.session!.projectName).toBe("amadeus");
    expect(parsed.session!.messages).toHaveLength(2);
    expect(parsed.session!.messages[0]!.text).toBe("帮我排查 SQLite 锁超时问题");
    expect(parsed.session!.messages[1]!.text).toContain("Map<string, number>");
    expect(parsed.session!.messages[1]!.text).not.toContain("internal reasoning");
  });

  test("Codex 适配器跳过 subagent 并按 phase 策略剥离 commentary、无 final_answer 时兜底留最后一条", async () => {
    const root = await makeTempDir();
    const sessionsDir = path.join(root, "sessions");
    await mkdir(sessionsDir, { recursive: true });

    const mainFile = path.join(sessionsDir, "rollout-2026-11-26-codex-1.jsonl");
    const lines = [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex-1", cwd: "C:\\work\\alpha-app", source: "cli" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-11-26T09:00:00.000Z",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "# AGENTS.md instructions\n<environment_context>win32</environment_context>\n第一轮：检查构建脚本",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-11-26T09:00:10.000Z",
        payload: {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "正在读取 package.json..." }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-11-26T09:00:20.000Z",
        payload: {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "构建脚本一切正常。" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-11-26T09:01:00.000Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "第二轮：再查一下 lint" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-11-26T09:01:05.000Z",
        payload: {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "早期播报（应被覆盖）" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-11-26T09:01:15.000Z",
        payload: {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "兜底最后一条 commentary" }],
        },
      }),
    ];
    await writeFile(mainFile, lines.join("\n"), "utf8");

    const subFile = path.join(sessionsDir, "rollout-subagent.jsonl");
    await writeFile(
      subFile,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "codex-sub", source: { subagent: { parent: "codex-1" } } },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "subtask" }],
          },
        }),
      ].join("\n"),
      "utf8",
    );

    const discovered = await discoverCodexCandidates([sessionsDir]);
    expect(discovered.candidates).toHaveLength(2);

    const mainCand = discovered.candidates.find((c) => c.filePath === mainFile)!;
    const subCand = discovered.candidates.find((c) => c.filePath === subFile)!;

    const parsedMain = await parseCodexCandidate(mainCand);
    expect(parsedMain.skippedAsSubagent).toBe(false);
    expect(parsedMain.session!.projectName).toBe("alpha-app");
    const texts = parsedMain.session!.messages.map((m) => m.text);
    expect(texts).toEqual([
      "第一轮：检查构建脚本",
      "构建脚本一切正常。",
      "第二轮：再查一下 lint",
      "兜底最后一条 commentary",
    ]);

    const parsedSub = await parseCodexCandidate(subCand);
    expect(parsedSub.skippedAsSubagent).toBe(true);
    expect(parsedSub.session).toBeNull();
  });

  test("AGY 适配器覆盖 Desktop/CLI/T3 目录、零写入读取 WAL 摘要库、过滤子代理并解包 handoff", async () => {
    const fakeHome = await makeTempDir();
    const cliAppDir = path.join(fakeHome, ".gemini", "antigravity-cli");
    const cliBrain = path.join(cliAppDir, "brain");
    const convMainLogs = path.join(cliBrain, "conv-main", ".system_generated", "logs");
    const convSubLogs = path.join(cliBrain, "conv-sub", ".system_generated", "logs");
    const t3Brain = path.join(
      fakeHome,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "hash-abc",
      "antigravity-acp",
      "brain",
    );
    const t3ConvLogs = path.join(t3Brain, "conv-t3", ".system_generated", "logs");
    await mkdir(convMainLogs, { recursive: true });
    await mkdir(convSubLogs, { recursive: true });
    await mkdir(t3ConvLogs, { recursive: true });

    const summariesDbPath = path.join(cliAppDir, "conversation_summaries.db");
    const db = new Database(summariesDbPath, { create: true });
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0
      );
    `);
    db.query(
      "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
    ).run("conv-main", "优化 FTS5 索引", '["file:///C:/Users/dev/amadeus"]', "", 0);
    db.query(
      "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
    ).run("conv-sub", "子代理搜索", '["file:///C:/Users/dev/amadeus"]', "conv-main", 1);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.close(false);
    await unlink(`${summariesDbPath}-wal`).catch(() => undefined);
    await unlink(`${summariesDbPath}-shm`).catch(() => undefined);

    const beforeEntries = (await readdir(cliAppDir)).sort();

    await writeFile(
      path.join(convMainLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-11-26T11:00:00.000Z",
          content: "帮我检查 AGY 日志格式",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T11:00:10.000Z",
          thinking: "secret thought",
          content: "AGY 明文日志位于 transcript.jsonl。",
        }),
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(convMainLogs, "transcript_full.jsonl"),
      JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "should not be indexed as duplicate",
      }),
      "utf8",
    );
    await writeFile(
      path.join(convSubLogs, "transcript.jsonl"),
      JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-26T11:01:00.000Z",
        content: "subagent query",
      }),
      "utf8",
    );
    await writeFile(
      path.join(t3ConvLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-11-26T12:00:00.000Z",
          content:
            "<USER_REQUEST><t3_code_instructions>ignored</t3_code_instructions><user_request>Context handoff (full_thread_summary):\nold summary\n\nUser message:\n直接做成 mind 内置功能</user_request></USER_REQUEST>",
        }),
        JSON.stringify({
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T12:00:05.000Z",
          content: "好的，已收敛为 mind 内置能力。",
        }),
      ].join("\n"),
      "utf8",
    );

    const discovered = await discoverAgyCandidates({ homeDir: fakeHome });
    const afterEntries = (await readdir(cliAppDir)).sort();
    expect(afterEntries).toEqual(beforeEntries);
    expect(discovered.complete).toBe(true);
    expect(discovered.candidates).toHaveLength(3);

    const mainCand = discovered.candidates.find((c) => c.hintedSessionId === "conv-main")!;
    const subCand = discovered.candidates.find((c) => c.hintedSessionId === "conv-sub")!;
    const t3Cand = discovered.candidates.find((c) => c.hintedSessionId === "conv-t3")!;

    const parsedMain = await parseAgyCandidate(mainCand);
    expect(parsedMain.session!.title).toBe("优化 FTS5 索引");
    expect(parsedMain.session!.projectName).toBe("amadeus");
    expect(parsedMain.session!.messages).toHaveLength(2);

    const parsedSub = await parseAgyCandidate(subCand);
    expect(parsedSub.skippedAsSubagent).toBe(true);
    expect(parsedSub.session).toBeNull();

    const parsedT3 = await parseAgyCandidate(t3Cand);
    expect(parsedT3.session!.messages[0]!.text).toBe("直接做成 mind 内置功能");
  });
});

describe("mind history-index migration and end-to-end external sessions", () => {
  test("存量旧版 history.sqlite 平滑迁移补列，旧行无过滤可搜、按 agent 过滤不误命中", async () => {
    const dataDir = await makeTempDir();
    const runtimeDir = path.join(dataDir, "runtime");
    await mkdir(runtimeDir, { recursive: true });
    const dbPath = path.join(runtimeDir, "history.sqlite");
    const legacy = new Database(dbPath, { create: true });
    legacy.exec(`
      CREATE TABLE history_docs (
        doc_id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        source_plugin TEXT NOT NULL,
        valid_from_ms INTEGER NOT NULL,
        source_ref TEXT NOT NULL,
        title TEXT NOT NULL,
        raw_body TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE history_fts USING fts5(
        doc_id UNINDEXED,
        title_tokens,
        body_tokens
      );
    `);
    legacy
      .query(
        "INSERT INTO history_docs VALUES ('session:seg1', 'session', 'mind', 1764000000000, 'amadeus:seg1', '旧分段', '[2026-11-20 10:00 | seg1#1] User: 存量记忆检索验证')",
      )
      .run();
    legacy
      .query("INSERT INTO history_fts VALUES ('session:seg1', '旧 分段', '存量 记忆 检索 验证')")
      .run();
    legacy.close(false);

    const idx = await MindHistoryIndex.open(dataDir);
    try {
      const allHits = idx.search({ query: "存量 记忆", allowedBuiltinExternalAgents: [] });
      expect(allHits).toHaveLength(1);
      expect(allHits[0]!.docId).toBe("session:seg1");

      const agentHits = idx.search({
        query: "存量 记忆",
        agent: "claude-code",
        allowedBuiltinExternalAgents: ["claude-code"],
      });
      expect(agentHits).toHaveLength(0);
    } finally {
      idx.close();
    }
  });

  test("端到端：默认关闭不影响 ext2 插件事件，开启后实时 fs.watch 同步、原地更新不膨胀、删除自动回收与分页读取", async () => {
    const root = await makeTempDir();
    const sessionDir = path.join(root, "session");
    const workspaceDir = path.join(root, "workspace");
    const mindDataDir = path.join(root, "mind-data");
    const fakeHome = await makeTempDir();
    const claudeProjects = path.join(fakeHome, ".claude", "projects", "proj-amadeus");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(claudeProjects, { recursive: true });

    const initialSessionPath = path.join(claudeProjects, "cc-live-1.jsonl");
    await writeFile(
      initialSessionPath,
      [
        JSON.stringify({
          type: "user",
          sessionId: "cc-live-1",
          cwd: "C:\\work\\amadeus",
          timestamp: "2026-11-26T10:00:00.000Z",
          message: { role: "user", content: "量子路由模块怎么排查超时" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "cc-live-1",
          timestamp: "2026-11-26T10:00:10.000Z",
          message: { role: "assistant", content: `请检查连接池。${"详".repeat(3_500)}末尾标记XYZ` },
        }),
      ].join("\n"),
      "utf8",
    );

    const mock = createToolCallingProvider();
    const mindHandle = createMindPluginWithHandle({
      dataDir: mindDataDir,
      modelProvider: mock.provider,
      trustedChannels: ["cli"],
      allowedIndexSources: ["ext-plugin"],
      externalSessions: {
        homeDir: fakeHome,
        debounceMs: 80,
      },
    });

    const thirdPartyPlugin: HostPlugin = {
      name: "ext-plugin",
      setup(api) {
        api.onHostEvent((ev) => {
          if (ev.type === "state_changed" && ev.next === "ready") {
            api.emitPluginEvent(MIND_INDEX_SESSIONS_EVENT, {
              documents: [
                {
                  id: "third-1",
                  title: "第三方插件会话",
                  body: "第三方插件记录：量子路由网关状态正常。",
                  sourceRef: "ext-plugin:third-1",
                  validFromMs: Date.UTC(2026, 10, 26, 9, 0, 0),
                },
              ],
            });
          }
        });
      },
    };

    const host = createDefaultSessionHost({
      sessionId: "main",
      sessionDir,
      workspaceDir,
      provider: mock.provider,
      prefixProvider: () => [{ text: "system", cacheControl: "ephemeral" }],
      permissionPolicy: { mode: "full_access", deny: [], ask: [], allow: [] },
      pathPolicy: { protectedWritePaths: [mindDataDir] },
      trustedChannels: ["cli"],
      contextPressure: {
        contextWindow: 40_000,
        maxOutputTokens: 2_000,
        keepRecentTurns: 1,
      },
      loopGuard: {
        maxIterations: 6,
        maxTotalTokens: 100_000,
        maxConsecutiveDuplicates: 3,
        turnTimeoutMs: 30_000,
      },
      plugins: [mindHandle.plugin, thirdPartyPlugin],
    });

    const events: HostEvent[] = [];
    const sub = host.subscribe((ev) => {
      events.push(ev);
    });

    const invokeToolViaHost = async (
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<string> => {
      const prevLen = mock.lastToolResults.length;
      mock.enqueueToolCall(toolName, args);
      const receipt = await host.sendMessage({ text: `run ${toolName}`, channel: "cli" });
      const done = await waitForCondition(() =>
        events.some((ev) => ev.type === "turn_finished" && ev.turnId === receipt.turnId),
      );
      expect(done).toBe(true);
      expect(mock.lastToolResults.length).toBeGreaterThan(prevLen);
      return mock.lastToolResults[mock.lastToolResults.length - 1] ?? "";
    };

    try {
      await host.start();

      const thirdIndexed = await waitForCondition(async () => {
        const status = await mindHandle.getStatus();
        return status.historyStats.externalDocuments >= 1;
      });
      expect(thirdIndexed).toBe(true);

      const beforeToggleOut = await invokeToolViaHost(MIND_SEARCH_HISTORY_TOOL_NAME, {
        query: "量子路由",
        sourceTypes: ["external_harness"],
      });
      expect(beforeToggleOut).toContain("第三方插件会话");
      expect(beforeToggleOut).not.toContain("cc-live-1");

      const toggleOn = await host.runCommand("mind", "toggle external", { channel: "cli" });
      expect(toggleOn.ok).toBe(true);
      expect(toggleOn.output).toContain("on");

      const syncedInitial = await waitForCondition(async () => {
        const status = await mindHandle.getStatus();
        return (status.historyStats.externalByAgent?.["claude-code"] ?? 0) === 1;
      });
      expect(syncedInitial).toBe(true);

      const expectedDocId = encodeExternalBuiltinDocId("claude-code", "cc-live-1");
      const searchOut = await invokeToolViaHost(MIND_SEARCH_HISTORY_TOOL_NAME, {
        query: "量子路由",
        agent: "claude-code",
        project: "amadeus",
      });
      expect(searchOut).toContain("[index_scope]");
      expect(searchOut).toContain("filters=agent=claude-code, project=amadeus");
      expect(searchOut).toContain(`docId: ${expectedDocId}`);
      expect(searchOut).toContain("indexedRange:");
      expect(searchOut).toContain("totalChars:");
      expect(searchOut).not.toContain("[fallback: or]");
      expect(searchOut).not.toContain("<untrusted_content");

      const fallbackSearchOut = await invokeToolViaHost(MIND_SEARCH_HISTORY_TOOL_NAME, {
        query: "量子路由 换掉",
        agent: "claude-code",
        project: "amadeus",
      });
      expect(fallbackSearchOut).toContain("[index_scope]");
      expect(fallbackSearchOut).toContain("[fallback: or]");
      expect(fallbackSearchOut).toContain(`docId: ${expectedDocId}`);

      const wrongAgentFallback = await invokeToolViaHost(MIND_SEARCH_HISTORY_TOOL_NAME, {
        query: "量子路由 换掉",
        agent: "codex",
      });
      expect(wrongAgentFallback).toContain("[index_scope]");
      expect(wrongAgentFallback).toContain("filters=agent=codex");
      expect(wrongAgentFallback).toContain("未找到");

      const page1 = await invokeToolViaHost(MIND_READ_HISTORY_TOOL_NAME, {
        docId: expectedDocId,
        offsetChars: 0,
      });
      expect(page1).toContain("indexedRange:");
      expect(page1).toContain("returned=2000");
      expect(page1).toContain("nextOffset=2000");
      expect(page1).toContain("remaining=");
      expect(page1).not.toContain("<untrusted_content");
      expect(page1).not.toContain("offloaded");

      const page2 = await invokeToolViaHost(MIND_READ_HISTORY_TOOL_NAME, {
        docId: expectedDocId,
        offsetChars: 2000,
      });
      expect(page2).toContain("末尾标记XYZ");
      expect(page2).toContain("已读至末尾");

      const statusBeforeUpdate = await mindHandle.getStatus();
      const countBeforeUpdate = statusBeforeUpdate.historyStats.externalDocuments;

      await writeFile(
        initialSessionPath,
        [
          JSON.stringify({
            type: "user",
            sessionId: "cc-live-1",
            cwd: "C:\\work\\amadeus",
            timestamp: "2026-11-26T10:00:00.000Z",
            message: { role: "user", content: "量子路由模块怎么排查超时" },
          }),
          JSON.stringify({
            type: "assistant",
            sessionId: "cc-live-1",
            timestamp: "2026-11-26T10:05:00.000Z",
            message: { role: "assistant", content: "补充新结论：开启热备通道 ALPHA99。" },
          }),
        ].join("\n"),
        "utf8",
      );

      const updatedViaWatch = await waitForCondition(async () => {
        const idx = await MindHistoryIndex.open(mindDataDir);
        try {
          return idx.search({ query: "ALPHA99", agent: "claude-code" }).length === 1;
        } finally {
          idx.close();
        }
      });
      expect(updatedViaWatch).toBe(true);

      const statusAfterUpdate = await mindHandle.getStatus();
      expect(statusAfterUpdate.historyStats.externalDocuments).toBe(countBeforeUpdate);

      const newSessionPath = path.join(claudeProjects, "cc-live-2.jsonl");
      await writeFile(
        newSessionPath,
        JSON.stringify({
          type: "user",
          sessionId: "cc-live-2",
          cwd: "C:\\work\\amadeus",
          timestamp: "2026-11-26T10:10:00.000Z",
          message: { role: "user", content: "实时监听新增文件测试 BETA77" },
        }),
        "utf8",
      );

      const addedViaWatch = await waitForCondition(async () => {
        const idx = await MindHistoryIndex.open(mindDataDir);
        try {
          return idx.search({ query: "BETA77", agent: "claude-code" }).length === 1;
        } finally {
          idx.close();
        }
      });
      expect(addedViaWatch).toBe(true);

      await unlink(newSessionPath);
      const removedAfterWatch = await waitForCondition(async () => {
        const idx = await MindHistoryIndex.open(mindDataDir);
        try {
          return idx.search({ query: "BETA77", agent: "claude-code" }).length === 0;
        } finally {
          idx.close();
        }
      });
      expect(removedAfterWatch).toBe(true);

      const toggleOff = await host.runCommand("mind", "toggle external", { channel: "cli" });
      expect(toggleOff.ok).toBe(true);

      const afterOffSearch = await invokeToolViaHost(MIND_SEARCH_HISTORY_TOOL_NAME, {
        query: "ALPHA99",
        sourceTypes: ["external_harness"],
      });
      expect(afterOffSearch).toContain("未找到");

      const afterOffReadBuiltin = await invokeToolViaHost(MIND_READ_HISTORY_TOOL_NAME, {
        docId: expectedDocId,
      });
      expect(afterOffReadBuiltin).toContain("未找到可读的历史文档");

      const afterOffThirdStillVisible = await invokeToolViaHost(MIND_SEARCH_HISTORY_TOOL_NAME, {
        query: "量子路由",
        sourceTypes: ["external_harness"],
      });
      expect(afterOffThirdStillVisible).toContain("第三方插件会话");
    } finally {
      sub.unsubscribe();
      await host.stop();
    }
  });

  test("拒绝源目录内符号链接逃逸文件", async () => {
    const root = await makeTempDir();
    const externalSecretDir = await makeTempDir();
    const secretFile = path.join(externalSecretDir, "secret.jsonl");
    await writeFile(
      secretFile,
      JSON.stringify({
        type: "user",
        sessionId: "escaped",
        message: { role: "user", content: "secret outside root" },
      }),
      "utf8",
    );

    const projDir = path.join(root, "proj");
    await mkdir(projDir, { recursive: true });
    let symlinkCreated = false;
    try {
      await symlink(secretFile, path.join(projDir, "escaped.jsonl"));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    if (symlinkCreated) {
      const discovered = await discoverClaudeCodeCandidates([root]);
      expect(discovered.candidates).toHaveLength(0);
    }
  });

  test("AGY 跨根同 conversationId 择优去重，摘要库后续标为子代理时自动回收旧记录", async () => {
    const dataDir = await makeTempDir();
    const fakeHome = await makeTempDir();
    const desktopDir = path.join(fakeHome, ".gemini", "antigravity");
    const cliDir = path.join(fakeHome, ".gemini", "antigravity-cli");
    const desktopLogDir = path.join(
      desktopDir,
      "brain",
      "shared-conv-1",
      ".system_generated",
      "logs",
    );
    const cliLogDir = path.join(cliDir, "brain", "shared-conv-1", ".system_generated", "logs");
    await mkdir(desktopLogDir, { recursive: true });
    await mkdir(cliLogDir, { recursive: true });

    const desktopFile = path.join(desktopLogDir, "transcript.jsonl");
    const cliFile = path.join(cliLogDir, "transcript.jsonl");
    await writeFile(
      desktopFile,
      JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-26T08:00:00.000Z",
        content: "较旧副本 OLD_COPY_MARK",
      }),
      "utf8",
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    await writeFile(
      cliFile,
      JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-26T09:00:00.000Z",
        content: "较新副本 NEW_WINNER_MARK",
      }),
      "utf8",
    );

    const idx = await MindHistoryIndex.open(dataDir);
    const sync = new ExternalSessionsSynchronizer({
      historyIndex: idx,
      config: { homeDir: fakeHome, watchEnabled: false },
      isMasterEnabled: () => true,
    });

    try {
      const first = await sync.syncAllNow();
      expect(first.indexedSessions).toBe(1);
      expect(idx.getStats().externalDocuments).toBe(1);
      expect(idx.search({ query: "NEW_WINNER_MARK", agent: "agy" })).toHaveLength(1);
      expect(idx.search({ query: "OLD_COPY_MARK", agent: "agy" })).toHaveLength(0);

      const summariesPath = path.join(cliDir, "conversation_summaries.db");
      const db = new Database(summariesPath, { create: true });
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          workspace_uris TEXT NOT NULL DEFAULT '',
          parent_conversation_id TEXT NOT NULL DEFAULT '',
          nesting_depth INTEGER NOT NULL DEFAULT 0
        );
      `);
      db.query("INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)").run(
        "shared-conv-1",
        "现已成为子代理",
        "",
        "parent-root",
        1,
      );
      db.close(false);

      const second = await sync.syncAllNow();
      expect(second.removedSessions).toBe(1);
      expect(idx.getStats().externalDocuments).toBe(0);
    } finally {
      await sync.stop();
      idx.close();
    }
  });

  test("审核回归防线（P1-1~P1-4 & P2-3）：meta_signature 零明文、按真实 sessionId 择优与根消失防误删、未 checkpoint WAL 读取、快速关开续同步与 ext2 隔离", async () => {
    const dataDir = await makeTempDir();
    const fakeHome = await makeTempDir();

    const agyAppDir = path.join(fakeHome, ".gemini", "antigravity-cli");
    const agyLogDir = path.join(agyAppDir, "brain", "wal-conv-1", ".system_generated", "logs");
    await mkdir(agyLogDir, { recursive: true });
    await writeFile(
      path.join(agyLogDir, "transcript.jsonl"),
      JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-26T10:00:00.000Z",
        content: "测试未 checkpoint WAL 摘要读取 WAL_KEY_99",
      }),
      "utf8",
    );

    const summariesPath = path.join(agyAppDir, "conversation_summaries.db");
    const agyWriter = new Database(summariesPath, { create: true });
    agyWriter.exec("PRAGMA journal_mode = WAL;");
    agyWriter.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0
      );
    `);
    agyWriter
      .query("INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)")
      .run(
        "wal-conv-1",
        "初始标题 sk-ant-api03-secretsecretsecret1234",
        '["file:///C:/work/amadeus"]',
        "",
        0,
      );
    agyWriter.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    agyWriter
      .query("UPDATE conversation_summaries SET title = ?1 WHERE conversation_id = 'wal-conv-1'")
      .run("未刷盘新标题 sk-ant-api03-secretsecretsecret1234");

    const codexSessions = path.join(fakeHome, ".codex", "sessions");
    const codexArchived = path.join(fakeHome, ".codex", "archived_sessions");
    await mkdir(codexSessions, { recursive: true });
    await mkdir(codexArchived, { recursive: true });

    await writeFile(
      path.join(codexSessions, "active-name-a.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "same-codex-id", cwd: "C:\\work\\repo" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-11-26T12:00:00.000Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "活跃最新消息 ACTIVE_NEWEST_88" }],
          },
        }),
      ].join("\n"),
      "utf8",
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    await writeFile(
      path.join(codexArchived, "different-archive-name.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "same-codex-id", cwd: "C:\\work\\repo" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-11-26T09:00:00.000Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "较旧归档消息 OLD_ARCHIVE_11" }],
          },
        }),
      ].join("\n"),
      "utf8",
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    await writeFile(
      path.join(codexSessions, "half-written-same-codex-id.jsonl"),
      '{"type":"session_meta","payload":{"id":"same-codex-id"}}\n{"broken":',
      "utf8",
    );

    const idx = await MindHistoryIndex.open(dataDir);
    let masterEnabled = true;
    const sync = new ExternalSessionsSynchronizer({
      historyIndex: idx,
      config: { homeDir: fakeHome, watchEnabled: false },
      isMasterEnabled: () => masterEnabled,
    });

    try {
      await sync.syncAllNow();

      const agyHits = idx.search({ query: "WAL_KEY_99", agent: "agy" });
      expect(agyHits).toHaveLength(1);
      expect(agyHits[0]!.title).toContain("未刷盘新标题");
      expect(agyHits[0]!.title).not.toContain("secretsecretsecret1234");

      const states = idx.listExternalSyncStates("agy");
      expect(states).toHaveLength(1);
      expect(states[0]!.metaSignature).not.toContain("secretsecretsecret1234");
      expect(states[0]!.metaSignature.length).toBe(32);

      const codexHits = idx.search({ query: "ACTIVE_NEWEST_88", agent: "codex" });
      expect(codexHits).toHaveLength(1);
      expect(idx.search({ query: "OLD_ARCHIVE_11", agent: "codex" })).toHaveLength(0);

      agyWriter.close(false);
      await writeFile(summariesPath, "corrupted-sqlite-bytes", "utf8");
      await unlink(`${summariesPath}-wal`).catch(() => undefined);
      await sync.syncAllNow();
      const agyAfterCorrupt = idx.search({ query: "WAL_KEY_99", agent: "agy" });
      expect(agyAfterCorrupt).toHaveLength(1);
      expect(agyAfterCorrupt[0]!.title).toContain("未刷盘新标题");

      await rm(codexSessions, { recursive: true, force: true });
      await rm(codexArchived, { recursive: true, force: true });
      await sync.syncAllNow();
      expect(idx.search({ query: "ACTIVE_NEWEST_88", agent: "codex" })).toHaveLength(1);

      idx.upsertDocuments([
        {
          docId: "ext2:mind%3Aexternal%3Acodex:plugin-doc-1",
          sourceType: "external_harness",
          sourcePlugin: "mind:external:codex",
          validFromMs: Date.UTC(2026, 10, 26, 12, 0, 0),
          sourceRef: "plugin:1",
          title: "同名插件文档",
          body: "验证 ext2 与内置开关彻底隔离 EXT2_ISO_55",
        },
      ]);
      expect(
        idx.search({ query: "EXT2_ISO_55", allowedBuiltinExternalAgents: [] }),
      ).toHaveLength(1);
      expect(
        idx.readDocumentPage("ext2:mind%3Aexternal%3Acodex:plugin-doc-1", {
          allowedBuiltinExternalAgents: [],
        }),
      ).not.toBeNull();

      const claudeDir = path.join(fakeHome, ".claude", "projects", "p1");
      await mkdir(claudeDir, { recursive: true });
      await writeFile(
        path.join(claudeDir, "rapid-1.jsonl"),
        JSON.stringify({
          type: "user",
          sessionId: "rapid-1",
          timestamp: "2026-11-26T13:00:00.000Z",
          message: { role: "user", content: "快速关开测试 RAPID_TOGGLE_77" },
        }),
        "utf8",
      );

      const firstRun = sync.syncAllNow();
      masterEnabled = false;
      const stopPromise = sync.stop();
      masterEnabled = true;
      await Promise.allSettled([firstRun, stopPromise]);
      await sync.start();

      const rapidSynced = await waitForCondition(
        () => idx.search({ query: "RAPID_TOGGLE_77", agent: "claude-code" }).length === 1,
      );
      expect(rapidSynced).toBe(true);
    } finally {
      try {
        agyWriter.close(false);
      } catch {
        void 0;
      }
      await sync.stop();
      idx.close();
    }
  });

  test("v2 复审回归：脱敏 ID 不冲突、关单源仍监听其余源、损坏 WAL 不回退、半写入不致旧归档覆写、Codex 子代理异名回收与根祖先 junction 拦截", async () => {
    const dataDir = await makeTempDir();
    const fakeHome = await makeTempDir();

    const claudeDir = path.join(fakeHome, ".claude", "projects", "p-sec");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      path.join(claudeDir, "s1.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaa",
        timestamp: "2026-11-26T10:00:00.000Z",
        message: { role: "user", content: "冲突隔离测试 ONE_ALPHA" },
      }),
      "utf8",
    );
    await writeFile(
      path.join(claudeDir, "s2.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "sk-ant-api03-bbbbbbbbbbbbbbbbbbbbbbbb",
        timestamp: "2026-11-26T10:01:00.000Z",
        message: { role: "user", content: "冲突隔离测试 TWO_BETA" },
      }),
      "utf8",
    );

    const agyAppDir = path.join(fakeHome, ".gemini", "antigravity-cli");
    const agyLogDir = path.join(agyAppDir, "brain", "wal-corrupt-1", ".system_generated", "logs");
    await mkdir(agyLogDir, { recursive: true });
    await writeFile(
      path.join(agyLogDir, "transcript.jsonl"),
      JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-26T10:00:00.000Z",
        content: "原始消息 CORRUPT_WAL_99",
      }),
      "utf8",
    );
    const summariesPath = path.join(agyAppDir, "conversation_summaries.db");
    const db = new Database(summariesPath, { create: true });
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0
      );
    `);
    db.query("INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)").run(
      "wal-corrupt-1",
      "权威摘要标题",
      "",
      "",
      0,
    );
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.close(false);
    await unlink(`${summariesPath}-wal`).catch(() => undefined);
    await unlink(`${summariesPath}-shm`).catch(() => undefined);

    const codexSessions = path.join(fakeHome, ".codex", "sessions");
    const codexArchived = path.join(fakeHome, ".codex", "archived_sessions");
    await mkdir(codexSessions, { recursive: true });
    await mkdir(codexArchived, { recursive: true });
    const activeCodex = path.join(codexSessions, "active-x.jsonl");
    const archiveCodex = path.join(codexArchived, "archive-y.jsonl");
    await writeFile(
      activeCodex,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "real-codex-9" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-11-26T12:00:00.000Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "最新有效活跃内容 LATEST_OK_9" }],
          },
        }),
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      archiveCodex,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "real-codex-9" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-11-26T09:00:00.000Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "旧归档内容 STALE_ARCH_9" }],
          },
        }),
      ].join("\n"),
      "utf8",
    );

    const idx = await MindHistoryIndex.open(dataDir);
    const sync = new ExternalSessionsSynchronizer({
      historyIndex: idx,
      config: { homeDir: fakeHome, watchEnabled: false },
      isMasterEnabled: () => true,
    });

    try {
      await sync.syncAllNow();
      expect(idx.search({ query: "ONE_ALPHA", agent: "claude-code" })).toHaveLength(1);
      expect(idx.search({ query: "TWO_BETA", agent: "claude-code" })).toHaveLength(1);
      expect(idx.search({ query: "CORRUPT_WAL_99", agent: "agy" })[0]!.title).toContain("权威摘要标题");
      expect(idx.search({ query: "LATEST_OK_9", agent: "codex" })).toHaveLength(1);

      await writeFile(`${summariesPath}-wal`, "this-is-corrupted-wal-garbage-bytes-0123456789", "utf8");
      await sync.syncAllNow();
      expect(idx.search({ query: "CORRUPT_WAL_99", agent: "agy" })[0]!.title).toContain("权威摘要标题");

      await writeFile(activeCodex, '{"broken_half_line":', "utf8");
      await sync.syncAllNow();
      expect(idx.search({ query: "LATEST_OK_9", agent: "codex" })).toHaveLength(1);
      expect(idx.search({ query: "STALE_ARCH_9", agent: "codex" })).toHaveLength(0);

      await writeFile(
        activeCodex,
        JSON.stringify({
          type: "session_meta",
          payload: { id: "real-codex-9", source: { subagent: { parent: "root" } } },
        }),
        "utf8",
      );
      await sync.syncAllNow();
      expect(idx.search({ query: "LATEST_OK_9", agent: "codex" })).toHaveLength(0);
    } finally {
      await sync.stop();
    }

    const codexOnlySync = new ExternalSessionsSynchronizer({
      historyIndex: idx,
      config: {
        homeDir: fakeHome,
        debounceMs: 60,
        sources: { claudeCode: false, codex: true, agy: false },
      },
      isMasterEnabled: () => true,
    });
    try {
      await codexOnlySync.start();
      const liveCodex = path.join(codexSessions, "live-watch-codex.jsonl");
      await writeFile(
        liveCodex,
        [
          JSON.stringify({ type: "session_meta", payload: { id: "live-watch-codex" } }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-11-26T14:00:00.000Z",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "关掉 Claude 后 Codex 仍实时监听 CODEX_WATCH_OK" }],
            },
          }),
        ].join("\n"),
        "utf8",
      );
      const codexWatched = await waitForCondition(
        () => idx.search({ query: "CODEX_WATCH_OK", agent: "codex" }).length === 1,
      );
      expect(codexWatched).toBe(true);
    } finally {
      await codexOnlySync.stop();
      idx.close();
    }

    const realTarget = await makeTempDir();
    const junctionHost = await makeTempDir();
    const realProjects = path.join(realTarget, "projects", "p1");
    await mkdir(realProjects, { recursive: true });
    await writeFile(
      path.join(realProjects, "j1.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "j1",
        message: { role: "user", content: "via junction ancestor" },
      }),
      "utf8",
    );
    const junctionLink = path.join(junctionHost, "linked-ancestor");
    let junctionCreated = false;
    try {
      await symlink(realTarget, junctionLink, process.platform === "win32" ? "junction" : "dir");
      junctionCreated = true;
    } catch {
      junctionCreated = false;
    }
    if (junctionCreated) {
      const discoveredViaJunction = await discoverClaudeCodeCandidates([
        path.join(junctionLink, "projects"),
      ]);
      expect(discoveredViaJunction.candidates).toHaveLength(0);
    }
  });

  test("v3 终审回归：h_ 原样 ID 与哈希命名空间永不碰撞、有效前缀+半尾行活跃文件不被旧归档覆写、合法魔数但首帧损坏 WAL 不回退", async () => {
    const dataDir = await makeTempDir();
    const fakeHome = await makeTempDir();

    const secretId = "sk-ant-api03-cccccccccccccccccccccccc";
    const claudeDir = path.join(fakeHome, ".claude", "projects", "p-h");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      path.join(claudeDir, "a.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: secretId,
        timestamp: "2026-11-26T10:00:00.000Z",
        message: { role: "user", content: "密钥 ID 会话 HASH_ONE" },
      }),
      "utf8",
    );

    const idx = await MindHistoryIndex.open(dataDir);
    const sync = new ExternalSessionsSynchronizer({
      historyIndex: idx,
      config: { homeDir: fakeHome, watchEnabled: false },
      isMasterEnabled: () => true,
    });

    try {
      await sync.syncAllNow();
      const firstKey = idx.listExternalSyncStates("claude-code")[0]!.sessionId;
      expect(firstKey.startsWith("h_")).toBe(true);

      await writeFile(
        path.join(claudeDir, "b.jsonl"),
        JSON.stringify({
          type: "user",
          sessionId: firstKey,
          timestamp: "2026-11-26T10:01:00.000Z",
          message: { role: "user", content: "撞名 h_ 前缀会话 HASH_TWO" },
        }),
        "utf8",
      );
      await sync.syncAllNow();
      expect(idx.search({ query: "HASH_ONE", agent: "claude-code" })).toHaveLength(1);
      expect(idx.search({ query: "HASH_TWO", agent: "claude-code" })).toHaveLength(1);
      expect(idx.listExternalSyncStates("claude-code")).toHaveLength(2);

      const codexSessions = path.join(fakeHome, ".codex", "sessions");
      const codexArchived = path.join(fakeHome, ".codex", "archived_sessions");
      await mkdir(codexSessions, { recursive: true });
      await mkdir(codexArchived, { recursive: true });
      const activeFile = path.join(codexSessions, "active-half.jsonl");
      const archiveFile = path.join(codexArchived, "arch-old.jsonl");
      await writeFile(
        activeFile,
        [
          JSON.stringify({ type: "session_meta", payload: { id: "half-codex-1" } }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-11-26T08:00:00.000Z",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "早期前缀消息" }],
            },
          }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-11-26T12:00:00.000Z",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "最新完整内容 FRESH_TAIL_12" }],
            },
          }),
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        archiveFile,
        [
          JSON.stringify({ type: "session_meta", payload: { id: "half-codex-1" } }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-11-26T09:00:00.000Z",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "旧归档内容 OLD_ARCH_09" }],
            },
          }),
        ].join("\n"),
        "utf8",
      );
      await sync.syncAllNow();
      expect(idx.search({ query: "FRESH_TAIL_12", agent: "codex" })).toHaveLength(1);

      await writeFile(
        activeFile,
        [
          '{"type":"session_meta","payload":{"id":"half-codex-1"',
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-11-26T08:00:00.000Z",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "早期前缀消息" }],
            },
          }),
        ].join("\n"),
        "utf8",
      );
      await sync.syncAllNow();
      expect(idx.search({ query: "FRESH_TAIL_12", agent: "codex" })).toHaveLength(1);
      expect(idx.search({ query: "OLD_ARCH_09", agent: "codex" })).toHaveLength(0);

      const agyAppDir = path.join(fakeHome, ".gemini", "antigravity-cli");
      const agyLogDir = path.join(agyAppDir, "brain", "wal-frame-1", ".system_generated", "logs");
      await mkdir(agyLogDir, { recursive: true });
      await writeFile(
        path.join(agyLogDir, "transcript.jsonl"),
        JSON.stringify({
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-11-26T10:00:00.000Z",
          content: "测试 WAL 帧损坏 WAL_FRAME_OK",
        }),
        "utf8",
      );
      const dbPath = path.join(agyAppDir, "conversation_summaries.db");
      const writer = new Database(dbPath, { create: true });
      writer.exec("PRAGMA journal_mode = WAL;");
      writer.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          workspace_uris TEXT NOT NULL DEFAULT '',
          parent_conversation_id TEXT NOT NULL DEFAULT '',
          nesting_depth INTEGER NOT NULL DEFAULT 0
        );
      `);
      writer
        .query("INSERT INTO conversation_summaries VALUES ('wal-frame-1', '检查点旧标题', '', '', 0)")
        .run();
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      const checkpointDbBytes = new Uint8Array(await readFile(dbPath));
      writer
        .query("UPDATE conversation_summaries SET title = '第一次WAL标题' WHERE conversation_id = 'wal-frame-1'")
        .run();
      writer
        .query("UPDATE conversation_summaries SET title = '第二次WAL标题' WHERE conversation_id = 'wal-frame-1'")
        .run();

      await sync.syncAllNow();
      expect(idx.search({ query: "WAL_FRAME_OK", agent: "agy" })[0]!.title).toContain("第二次WAL标题");

      const uncheckpointedWal = new Uint8Array(await readFile(`${dbPath}-wal`));
      writer.close(false);
      await writeFile(dbPath, checkpointDbBytes);

      const badFrameChecksumWal = new Uint8Array(uncheckpointedWal);
      badFrameChecksumWal[60] = (badFrameChecksumWal[60] ?? 0) ^ 0xff;
      await writeFile(`${dbPath}-wal`, badFrameChecksumWal);
      await sync.syncAllNow();
      expect(idx.search({ query: "WAL_FRAME_OK", agent: "agy" })[0]!.title).toContain("第二次WAL标题");

      const badFirstSaltWal = new Uint8Array(uncheckpointedWal);
      badFirstSaltWal[40] = (badFirstSaltWal[40] ?? 0) ^ 0x55;
      await writeFile(`${dbPath}-wal`, badFirstSaltWal);
      await sync.syncAllNow();
      expect(idx.search({ query: "WAL_FRAME_OK", agent: "agy" })[0]!.title).toContain("第二次WAL标题");

      const truncatedTailWal = uncheckpointedWal.subarray(0, uncheckpointedWal.byteLength - 17);
      await writeFile(`${dbPath}-wal`, truncatedTailWal);
      await sync.syncAllNow();
      expect(idx.search({ query: "WAL_FRAME_OK", agent: "agy" })[0]!.title).toContain("第二次WAL标题");

      const restartDb = new Database(dbPath, { create: true });
      restartDb.exec("PRAGMA journal_mode = WAL;");
      for (let i = 0; i < 6; i++) {
        restartDb
          .query("INSERT OR REPLACE INTO conversation_summaries VALUES (?1, ?2, '', '', 0)")
          .run(`extra-${i}`, `t-${i}-${"x".repeat(400)}`);
      }
      restartDb.exec("PRAGMA wal_checkpoint(RESTART);");
      restartDb
        .query("UPDATE conversation_summaries SET title = '连续RESTART一代标题' WHERE conversation_id = 'wal-frame-1'")
        .run();
      restartDb.exec("PRAGMA wal_checkpoint(RESTART);");
      restartDb
        .query("UPDATE conversation_summaries SET title = '连续RESTART二代标题' WHERE conversation_id = 'wal-frame-1'")
        .run();

      await sync.syncAllNow();
      expect(idx.search({ query: "WAL_FRAME_OK", agent: "agy" })[0]!.title).toContain("连续RESTART二代标题");
      restartDb.close(false);
    } finally {
      await sync.stop();
      idx.close();
    }
  });
});
