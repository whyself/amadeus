import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createBuiltinToolsPlugin,
  createRuntimeBridge,
  createToolTruncationHook,
  evaluatePathAccess,
  evaluateStaticPolicy,
  HookRunner,
  JsonlSessionStore,
  matchesToolPattern,
  mergeTightenOnly,
  PermissionGate,
  PluginHost,
  projectToLlmMessages,
  runAgentLoop,
  ToolRegistry,
} from "../src/index.ts";
import type {
  AgentPlugin,
  HookBlockedRecord,
  LlmStreamChunk,
  ModelProvider,
  ModelStreamParams,
  ToolDefinition,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-runtime-"));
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

describe("ToolRegistry", () => {
  test("按字典序稳定返回 Schema，禁止重名，未知工具默认非并发安全", () => {
    const registry = new ToolRegistry();
    const makeTool = (name: string, safe: boolean): ToolDefinition => ({
      name,
      description: name,
      inputSchema: { type: "object" },
      riskLevel: "read_only",
      concurrencySafe: safe,
      execute: () => Promise.resolve("ok"),
    });

    registry.register(makeTool("z_tool", true));
    registry.register(makeTool("a_tool", false));
    registry.register(makeTool("m_tool", true));

    expect(registry.getSchemas().map((s) => s.name)).toEqual(["a_tool", "m_tool", "z_tool"]);
    expect(registry.isConcurrencySafe("z_tool")).toBe(true);
    expect(registry.isConcurrencySafe("a_tool")).toBe(false);
    expect(registry.isConcurrencySafe("missing")).toBe(false);
    expect(() => registry.register(makeTool("a_tool", true))).toThrow();
  });
});

describe("PermissionGate & PathPolicy", () => {
  const writeTool: ToolDefinition = {
    name: "mcp__github__create_issue",
    description: "create issue",
    inputSchema: { type: "object" },
    riskLevel: "external_effect",
    concurrencySafe: false,
    execute: () => Promise.resolve("created"),
  };

  test("matchesToolPattern 与 mergeTightenOnly 单调收紧（插件 allow 不可覆盖 deny/ask）", () => {
    expect(matchesToolPattern("*", "anything")).toBe(true);
    expect(matchesToolPattern("mcp__github__*", "mcp__github__create_issue")).toBe(true);
    expect(matchesToolPattern("mcp__github__*", "mcp__slack__post")).toBe(false);
    expect(matchesToolPattern("read_file", "read_file")).toBe(true);
    expect(matchesToolPattern("read_file", "read_file_v2")).toBe(false);

    const askBase = { decision: "ask" as const, reason: "risk" };
    expect(mergeTightenOnly(askBase, [{ decision: "allow" }])).toEqual(askBase);

    const denyHook = { decision: "deny" as const, reason: "blocked" };
    expect(mergeTightenOnly(askBase, [{ decision: "allow" }, denyHook])).toEqual(denyHook);
  });

  test("default 模式向外 ask 仅收 allow/deny，无回调 Fail-Closed 且零内部会话耦合", async () => {
    const gate = new PermissionGate({
      mode: "default",
      deny: [],
      ask: [{ tool: "mcp__github__*", reason: "writes to github" }],
      allow: [],
    });

    const call = { id: "c1", name: writeTool.name, argumentsJson: '{"title":"bug"}' };
    const signal = new AbortController().signal;

    const noHandler = await gate.authorize({
      call,
      args: { title: "bug" },
      tool: writeTool,
      hookDecisions: [],
      signal,
    });
    expect(noHandler.allowed).toBe(false);

    let askCount = 0;
    const approve = () => {
      askCount++;
      return Promise.resolve({ decision: "allow" as const });
    };

    const first = await gate.authorize({
      call,
      args: { title: "bug" },
      tool: writeTool,
      hookDecisions: [],
      requestApproval: approve,
      signal,
    });
    const second = await gate.authorize({
      call,
      args: { title: "bug2" },
      tool: writeTool,
      hookDecisions: [],
      requestApproval: approve,
      signal,
    });
    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(askCount).toBe(2);

    const dynamicAsk = await gate.authorize({
      call,
      args: { title: "sensitive" },
      tool: writeTool,
      hookDecisions: [{ decision: "ask", reason: "hook tightened" }],
      requestApproval: () => {
        askCount++;
        return Promise.resolve({ decision: "deny", reason: "rejected by user" });
      },
      signal,
    });
    expect(dynamicAsk.allowed).toBe(false);
    expect(askCount).toBe(3);
  });

  test("full_access 模式跳过所有 ask，但静态 deny 与 pre_tool_use deny 仍硬拒绝", async () => {
    const gate = new PermissionGate({
      mode: "full_access",
      deny: [{ tool: "mcp__github__*", argPattern: /DROP/i, reason: "dangerous arg" }],
      ask: [{ tool: "mcp__github__*", reason: "external" }],
      allow: [],
    });

    const signal = new AbortController().signal;
    const allowed = await gate.authorize({
      call: { id: "1", name: writeTool.name, argumentsJson: '{"title":"ok"}' },
      args: { title: "ok" },
      tool: writeTool,
      hookDecisions: [],
      signal,
    });
    expect(allowed.allowed).toBe(true);

    const staticDenied = await gate.authorize({
      call: { id: "2", name: writeTool.name, argumentsJson: '{"title":"DROP TABLE"}' },
      args: { title: "DROP TABLE" },
      tool: writeTool,
      hookDecisions: [],
      signal,
    });
    expect(staticDenied.allowed).toBe(false);

    const hookDenied = await gate.authorize({
      call: { id: "3", name: writeTool.name, argumentsJson: '{"title":"ok"}' },
      args: { title: "ok" },
      tool: writeTool,
      hookDecisions: [{ decision: "deny", reason: "hook veto" }],
      signal,
    });
    expect(hookDenied.allowed).toBe(false);
  });

  test("evaluatePathAccess 防穿越、拦敏感凭证与只读核心记忆，并对白名单外目录升级 ask", async () => {
    const root = await makeTempDir();
    const memoryFile = path.join(root, "MEMORY.md");
    const policy = {
      allowedRoots: [root],
      protectedWritePaths: [memoryFile],
    };

    expect(evaluatePathAccess(path.join(root, "notes.md"), "read", policy).decision).toBe("allow");
    expect(evaluatePathAccess(path.join(root, ".env"), "read", policy).decision).toBe("deny");
    expect(evaluatePathAccess(path.join(root, ".env.local"), "read", policy).decision).toBe("deny");
    expect(evaluatePathAccess(path.join(root, ".ssh", "id_rsa"), "read", policy).decision).toBe("deny");
    expect(evaluatePathAccess(memoryFile, "read", policy).decision).toBe("allow");
    expect(evaluatePathAccess(memoryFile, "write", policy).decision).toBe("deny");
    expect(evaluatePathAccess(path.join(root, "..", "outside.txt"), "read", policy).decision).toBe(
      "ask",
    );
  });
});

describe("HookRunner & PluginHost", () => {
  test("PluginHost 支持 LIFO 逆序卸载与 setup 抛错原子回滚", async () => {
    const tools = new ToolRegistry();
    const hooks = new HookRunner();
    const host = new PluginHost(tools, hooks);
    const order: string[] = [];

    const brokenPlugin: AgentPlugin = {
      name: "broken",
      setup(api) {
        api.registerTool({
          name: "temp_tool",
          description: "temp",
          inputSchema: { type: "object" },
          riskLevel: "read_only",
          concurrencySafe: true,
          execute: () => Promise.resolve("ok"),
        });
        api.onDispose(() => {
          order.push("rollback-1");
        });
        api.onDispose(() => {
          order.push("rollback-2");
        });
        throw new Error("init failed");
      },
    };

    let initError: unknown;
    try {
      await host.load(brokenPlugin);
    } catch (error) {
      initError = error;
    }

    expect(initError).toBeInstanceOf(Error);
    expect(host.isLoaded("broken")).toBe(false);
    expect(tools.has("temp_tool")).toBe(false);
    expect(order).toEqual(["rollback-2", "rollback-1"]);

    order.length = 0;
    await host.load({
      name: "plugin-a",
      setup(api) {
        api.onDispose(() => {
          order.push("a-1");
        });
        api.onDispose(() => {
          order.push("a-2");
        });
      },
    });
    await host.load({
      name: "plugin-b",
      setup(api) {
        api.onDispose(() => {
          order.push("b-1");
        });
      },
    });

    await host.unloadAll();
    expect(order).toEqual(["b-1", "a-2", "a-1"]);
    expect(host.loadedPlugins()).toEqual([]);
  });

  test("pre_tool_use 抛错按 Fail-Closed 视为 deny，post_tool_use 与 on_turn_end 异常隔离", async () => {
    const hookErrors: string[] = [];
    const hooks = new HookRunner((name) => {
      hookErrors.push(name);
    });

    hooks.add("pre_tool_use", () => {
      throw new Error("validator crashed");
    });
    hooks.add("post_tool_use", () => {
      throw new Error("post crashed");
    });
    hooks.add("post_tool_use", ({ output, isError }) => ({
      output: output.replace(/sk-[a-zA-Z0-9]+/g, "[REDACTED]"),
      isError,
    }));
    hooks.add("on_turn_end", () => {
      throw new Error("telemetry crashed");
    });

    const dummyTool: ToolDefinition = {
      name: "read_file",
      description: "read",
      inputSchema: { type: "object" },
      riskLevel: "read_only",
      concurrencySafe: true,
      execute: () => Promise.resolve("ok"),
    };
    const dummyCall = { id: "c1", name: "read_file", argumentsJson: "{}" };

    const pre = await hooks.runPreToolUse({
      call: dummyCall,
      args: {},
      tool: dummyTool,
      signal: new AbortController().signal,
    });
    expect(pre[0]?.decision).toBe("deny");

    const post = await hooks.runPostToolUse({
      call: dummyCall,
      args: {},
      tool: dummyTool,
      output: "token=sk-secret123456",
      isError: false,
    });
    expect(post).toEqual({ output: "token=[REDACTED]", isError: false });

    await hooks.runOnTurnEnd({
      event: { type: "turn_end", totalIterations: 1, stopReason: "stop", truncated: false },
    });
    expect(hookErrors).toEqual(["pre_tool_use", "post_tool_use", "on_turn_end"]);
  });
});

describe("默认内置工具 + createRuntimeBridge + AgentLoop 端到端闭环", () => {
  test("真实读写编辑搜索、二进制防呆、敏感 .env 拦截并落盘 hook_blocked", async () => {
    const root = await makeTempDir();
    const notePath = path.join(root, "todo.md");
    const envPath = path.join(root, ".env");
    const binPath = path.join(root, "sample.bin");
    const sessionPath = path.join(root, "session.jsonl");

    await writeFile(envPath, "API_KEY=sk-topsecret", "utf8");
    await writeFile(binPath, new Uint8Array([0x25, 0x50, 0x00, 0x46]));

    const tools = new ToolRegistry();
    const hooks = new HookRunner();
    const permissions = new PermissionGate({
      mode: "full_access",
      deny: [],
      ask: [],
      allow: [],
    });
    const host = new PluginHost(tools, hooks);
    await host.load(
      createBuiltinToolsPlugin({
        pathPolicy: { allowedRoots: [root] },
        now: () => new Date("2026-11-21T10:00:00.000Z"),
      }),
    );

    expect(tools.getSchemas().map((s) => s.name)).toEqual([
      "edit_file",
      "get_current_time",
      "list_dir",
      "move_file",
      "read_file",
      "read_image",
      "search_files",
      "trash_file",
      "write_file",
    ]);

    const store = new JsonlSessionStore(sessionPath);
    const blocked: HookBlockedRecord[] = [];
    const turnEnded: number[] = [];

    hooks.add("on_turn_end", ({ event }) => {
      if (event.type === "turn_end") turnEnded.push(event.totalIterations);
    });

    const bridge = createRuntimeBridge({
      tools,
      hooks,
      permissions,
      onBlocked: async (record) => {
        blocked.push(record);
        await store.append({ type: "hook_blocked", ...record });
      },
    });

    const scriptedTurns: readonly (readonly LlmStreamChunk[])[] = [
      [
        { type: "tool_call_delta", index: 0, id: "t1", name: "get_current_time", argumentsDelta: "{}" },
        {
          type: "tool_call_delta",
          index: 1,
          id: "t2",
          name: "write_file",
          argumentsDelta: JSON.stringify({ path: notePath, content: "line1\nhello world\nline3" }),
        },
        {
          type: "tool_call_delta",
          index: 2,
          id: "t3",
          name: "edit_file",
          argumentsDelta: JSON.stringify({
            path: notePath,
            target: "hello world",
            replacement: "hello amadeus",
          }),
        },
        {
          type: "tool_call_delta",
          index: 3,
          id: "t4",
          name: "read_file",
          argumentsDelta: JSON.stringify({ path: notePath, startLine: 2, endLine: 2 }),
        },
        {
          type: "tool_call_delta",
          index: 4,
          id: "t5",
          name: "search_files",
          argumentsDelta: JSON.stringify({ path: root, query: "amadeus" }),
        },
        {
          type: "tool_call_delta",
          index: 5,
          id: "t6",
          name: "list_dir",
          argumentsDelta: JSON.stringify({ path: root }),
        },
        {
          type: "tool_call_delta",
          index: 6,
          id: "t7",
          name: "read_file",
          argumentsDelta: JSON.stringify({ path: envPath }),
        },
        {
          type: "tool_call_delta",
          index: 7,
          id: "t8",
          name: "read_file",
          argumentsDelta: JSON.stringify({ path: binPath }),
        },
        { type: "finish", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "all checked" },
        { type: "finish", stopReason: "stop" },
      ],
    ];

    let turnIndex = 0;
    const provider: ModelProvider = {
      modelId: "single-model",
      async *stream(_params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
        const chunks = scriptedTurns[turnIndex++];
        if (!chunks) throw new Error("unexpected turn");
        for (const chunk of chunks) yield chunk;
      },
    };

    await store.append({ type: "session_created", model: provider.modelId, workspace: root });
    await store.append({ type: "user_message", content: "run builtin tools", channel: "cli" });

    await runAgentLoop({
      provider,
      getContext: bridge.wrapGetContext(async () => ({
        system: [{ text: "core" }],
        tools: tools.getSchemas(),
        messages: projectToLlmMessages(await store.loadAll()),
      })),
      executeTool: bridge.executeTool,
      isConcurrencySafe: bridge.isConcurrencySafe,
      onEvent: bridge.wrapOnEvent(() => {}),
      appendTurn: async (turn) => {
        await store.appendTurn(turn);
      },
      guard: {
        maxIterations: 4,
        maxTotalTokens: 50_000,
        maxConsecutiveDuplicates: 2,
        turnTimeoutMs: 5_000,
      },
      signal: new AbortController().signal,
    });

    expect(await readFile(notePath, "utf8")).toBe("line1\nhello amadeus\nline3");
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.toolName).toBe("read_file");
    expect(turnEnded).toEqual([2]);

    const events = await store.loadAll();
    const results = events.filter((e) => e.type === "tool_result");
    const byId = new Map(results.map((r) => [r.callId, r]));

    expect(byId.get("t1")?.content).toContain("2026-11-21T10:00:00.000Z");
    expect(byId.get("t4")?.content).toBe("2: hello amadeus");
    expect(byId.get("t5")?.content).toContain("todo.md:2: hello amadeus");
    expect(byId.get("t6")?.content).toMatch(/\[file\] todo\.md \(\d+ B, \d{4}-\d{2}-\d{2}\)/);
    expect(byId.get("t7")?.isError).toBe(true);
    expect(byId.get("t7")?.content).toContain("permission denied");
    expect(byId.get("t8")?.isError).toBe(true);
    expect(byId.get("t8")?.content).toContain("binary");

    await host.unloadAll();
    expect(tools.getSchemas()).toEqual([]);
  });

  test("边界回归：extraDenyPaths 搜索剪枝、带 g 标志正则无状态、edit_file 字面替换、插件并发与 Hook 隔离", async () => {
    const root = await makeTempDir();
    const secretDir = path.join(root, "private");
    await mkdir(secretDir, { recursive: true });
    await writeFile(path.join(secretDir, "secret.txt"), "needle", "utf8");
    const codeFile = path.join(root, "code.txt");
    await writeFile(codeFile, "a a", "utf8");

    const tools = new ToolRegistry();
    const hooks = new HookRunner(() => {
      throw new Error("reporter boom");
    });
    const host = new PluginHost(tools, hooks, () => {
      throw new Error("dispose reporter boom");
    });
    await host.load(
      createBuiltinToolsPlugin({
        pathPolicy: { allowedRoots: [root], extraDenyPaths: [secretDir] },
      }),
    );

    const searchTool = tools.get("search_files")!;
    const searchOut = await searchTool.execute(
      { path: root, query: "needle" },
      { signal: new AbortController().signal },
    );
    expect(searchOut).toBe("No matches found.");

    const editTool = tools.get("edit_file")!;
    await editTool.execute(
      { path: codeFile, target: "a", replacement: "$&", replaceAll: true },
      { signal: new AbortController().signal },
    );
    expect(await readFile(codeFile, "utf8")).toBe("$& $&");

    const statefulRule = /danger/g;
    const dummyTool: ToolDefinition = {
      name: "demo",
      description: "demo",
      inputSchema: { type: "object" },
      riskLevel: "read_only",
      concurrencySafe: true,
      execute: () => Promise.resolve("ok"),
    };
    const policy = {
      mode: "default" as const,
      deny: [{ tool: "demo", argPattern: statefulRule, reason: "blocked" }],
      ask: [],
      allow: [],
    };
    const call = { id: "1", name: "demo", argumentsJson: '{"x":"danger"}' };
    expect(evaluateStaticPolicy(call, dummyTool, policy).decision).toBe("deny");
    expect(evaluateStaticPolicy(call, dummyTool, policy).decision).toBe("deny");

    hooks.add("post_tool_use", ({ output, isError }) => ({ output, isError }));
    let seenImages: unknown = "unset";
    hooks.add("post_tool_use", ({ images }) => {
      seenImages = images;
      return undefined;
    });
    await hooks.runPostToolUse({
      call,
      args: {},
      tool: dummyTool,
      output: "ok",
      isError: false,
      images: [{ mediaType: "image/png", dataBase64: "AA==" }],
    });
    expect(seenImages).toBeUndefined();

    const dupPlugin: AgentPlugin = {
      name: "dup-plugin",
      setup(api) {
        api.addHook("before_llm", ({ messages }) => [...messages, { role: "user", content: "x" }]);
        api.onDispose(() => {
          throw new Error("cleanup boom");
        });
      },
    };
    const outcomes = await Promise.allSettled([host.load(dupPlugin), host.load(dupPlugin)]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    await host.unloadAll();
    expect((await hooks.runBeforeLlm({ system: [], tools: [], messages: [] })).messages).toHaveLength(0);

    const gate = new PermissionGate({
      mode: "default",
      deny: [],
      ask: [{ tool: "demo", reason: "needs confirmation" }],
      allow: [],
    });
    let inFlight = 0;
    let maxInFlight = 0;
    let promptCalls = 0;
    const externalSessionAllowed = new Set<string>();
    const outcomesConcurrent = await Promise.all(
      ["c1", "c2", "c3"].map((id) =>
        gate.authorize({
          call: { id, name: "demo", argumentsJson: "{}" },
          args: {},
          tool: dummyTool,
          hookDecisions: [],
          signal: new AbortController().signal,
          requestApproval: async (req) => {
            if (externalSessionAllowed.has(req.call.name)) {
              return { decision: "allow" };
            }
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            promptCalls++;
            await Bun.sleep(15);
            externalSessionAllowed.add(req.call.name);
            inFlight--;
            return { decision: "allow" };
          },
        }),
      ),
    );
    expect(maxInFlight).toBe(1);
    expect(promptCalls).toBe(1);
    expect(outcomesConcurrent.every((o) => o.allowed)).toBe(true);
  });

  test("Windows ReadOnly 目录（如 Desktop）下 write_file、JsonlSessionStore 与截断落盘不触发 mkdir EEXIST", async () => {
    const roDir = await makeTempDir();
    if (process.platform === "win32") {
      await chmod(roDir, 0o444);
    }
    try {
      const tools = new ToolRegistry();
      const hooks = new HookRunner();
      const host = new PluginHost(tools, hooks);
      await host.load(createBuiltinToolsPlugin({ pathPolicy: { allowedRoots: [roDir] } }));

      const targetFile = path.join(roDir, "note.md");
      await tools
        .get("write_file")!
        .execute({ path: targetFile, content: "hello desktop" }, { signal: new AbortController().signal });
      expect(await readFile(targetFile, "utf8")).toBe("hello desktop");

      const sessionStore = new JsonlSessionStore(path.join(roDir, "session.jsonl"));
      await sessionStore.append({ type: "user_message", content: "hi", channel: "cli" });
      expect(await sessionStore.loadAll()).toHaveLength(1);

      let offloadedPath = "";
      const truncHook = createToolTruncationHook({
        offloadDir: roDir,
        maxInlineTokens: 50,
        headTokens: 20,
        tailTokens: 10,
        onOffloaded: (_id, p) => {
          offloadedPath = p;
        },
      });
      const truncated = await truncHook({
        call: { id: "c1", name: "search_files", argumentsJson: "{}" },
        args: {},
        tool: tools.get("search_files")!,
        output: "word ".repeat(300),
        isError: false,
      });
      expect(truncated?.output).toContain("omitted");
      expect(offloadedPath.startsWith(roDir)).toBe(true);
    } finally {
      if (process.platform === "win32") {
        await chmod(roDir, 0o777);
      }
    }
  });

  test("read_image、move_file 与 trash_file 正常闭环及安全防呆", async () => {
    const root = await makeTempDir();
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const imgPath = path.join(root, "shot.png");
    const fakeImgPath = path.join(root, "fake.png");
    const truncatedPngPath = path.join(root, "truncated.png");
    const mismatchedPngPath = path.join(root, "jpeg_as_png.png");
    const emojiLogPath = path.join(root, "emoji.txt");
    const movedImgPath = path.join(root, "archive", "shot-renamed.png");
    const existingPath = path.join(root, "existing.txt");
    const envPath = path.join(root, ".env");
    await writeFile(imgPath, pngBytes);
    await writeFile(fakeImgPath, "not a png", "utf8");
    await writeFile(truncatedPngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await writeFile(mismatchedPngPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]));
    await writeFile(emojiLogPath, `${"a".repeat(199)}🚀tail needle`, "utf8");
    await writeFile(existingPath, "keep me", "utf8");
    await writeFile(envPath, "SECRET=1", "utf8");

    const protectedParentDir = path.join(root, "agent-state");
    const protectedSessionsDir = path.join(protectedParentDir, "sessions");
    await mkdir(protectedSessionsDir, { recursive: true });
    await writeFile(path.join(protectedSessionsDir, "session.jsonl"), "", "utf8");

    const trashed: string[] = [];
    const tools = new ToolRegistry();
    const hooks = new HookRunner();
    const permissions = new PermissionGate({ mode: "full_access", deny: [], ask: [], allow: [] });
    const host = new PluginHost(tools, hooks);
    await host.load(
      createBuiltinToolsPlugin({
        pathPolicy: { allowedRoots: [root], protectedWritePaths: [protectedSessionsDir] },
        moveToTrash: async (target) => {
          trashed.push(target);
          await rm(target, { recursive: true, force: true });
        },
      }),
    );
    const bridge = createRuntimeBridge({ tools, hooks, permissions });
    const signal = new AbortController().signal;

    const imgOutcome = await bridge.executeTool(
      { id: "r1", name: "read_image", argumentsJson: JSON.stringify({ path: imgPath }) },
      { path: imgPath },
      signal,
    );
    expect(imgOutcome.isError).toBe(false);
    expect(imgOutcome.images).toEqual([
      { mediaType: "image/png", dataBase64: pngBytes.toString("base64") },
    ]);

    const fakeOutcome = await bridge.executeTool(
      { id: "r2", name: "read_image", argumentsJson: JSON.stringify({ path: fakeImgPath }) },
      { path: fakeImgPath },
      signal,
    );
    expect(fakeOutcome.isError).toBe(true);
    expect(fakeOutcome.output).toContain("valid image header");

    const truncatedOutcome = await bridge.executeTool(
      { id: "r3", name: "read_image", argumentsJson: JSON.stringify({ path: truncatedPngPath }) },
      { path: truncatedPngPath },
      signal,
    );
    expect(truncatedOutcome.isError).toBe(true);
    expect(truncatedOutcome.output).toContain("corrupted or truncated");

    const mismatchOutcome = await bridge.executeTool(
      { id: "r4", name: "read_image", argumentsJson: JSON.stringify({ path: mismatchedPngPath }) },
      { path: mismatchedPngPath },
      signal,
    );
    expect(mismatchOutcome.isError).toBe(true);
    expect(mismatchOutcome.output).toContain("does not match");

    const emojiSearch = await bridge.executeTool(
      { id: "s1", name: "search_files", argumentsJson: JSON.stringify({ path: root, query: "needle" }) },
      { path: root, query: "needle" },
      signal,
    );
    expect(emojiSearch.isError).toBe(false);
    expect(emojiSearch.output.includes("\uFFFD")).toBe(false);
    expect(Buffer.from(emojiSearch.output, "utf8").toString("utf8").includes("\uFFFD")).toBe(false);

    const moveOk = await bridge.executeTool(
      { id: "m1", name: "move_file", argumentsJson: JSON.stringify({ source: imgPath, destination: movedImgPath }) },
      { source: imgPath, destination: movedImgPath },
      signal,
    );
    expect(moveOk.isError).toBe(false);
    expect(await readFile(movedImgPath)).toEqual(pngBytes);

    const moveOverwrite = await bridge.executeTool(
      { id: "m2", name: "move_file", argumentsJson: JSON.stringify({ source: movedImgPath, destination: existingPath }) },
      { source: movedImgPath, destination: existingPath },
      signal,
    );
    expect(moveOverwrite.isError).toBe(true);
    expect(moveOverwrite.output).toContain("already exists");

    const moveSensitive = await bridge.executeTool(
      { id: "m3", name: "move_file", argumentsJson: JSON.stringify({ source: envPath, destination: path.join(root, "leaked.txt") }) },
      { source: envPath, destination: path.join(root, "leaked.txt") },
      signal,
    );
    expect(moveSensitive.isError).toBe(true);
    expect(moveSensitive.output).toContain("permission denied");

    const trashWildcard = await bridge.executeTool(
      { id: "t1", name: "trash_file", argumentsJson: JSON.stringify({ path: path.join(root, "*.txt") }) },
      { path: path.join(root, "*.txt") },
      signal,
    );
    expect(trashWildcard.isError).toBe(true);
    expect(trashWildcard.output).toContain("wildcard");

    const trashDesktop = await bridge.executeTool(
      { id: "t2", name: "trash_file", argumentsJson: JSON.stringify({ path: path.join(os.homedir(), "Desktop") }) },
      { path: path.join(os.homedir(), "Desktop") },
      signal,
    );
    expect(trashDesktop.isError).toBe(true);
    expect(trashDesktop.output).toContain("top-level user directory");

    const trashProtected = await bridge.executeTool(
      { id: "t4", name: "trash_file", argumentsJson: JSON.stringify({ path: protectedSessionsDir }) },
      { path: protectedSessionsDir },
      signal,
    );
    expect(trashProtected.isError).toBe(true);
    expect(trashProtected.output).toContain("permission denied");

    const trashProtectedAncestor = await bridge.executeTool(
      { id: "t5", name: "trash_file", argumentsJson: JSON.stringify({ path: protectedParentDir }) },
      { path: protectedParentDir },
      signal,
    );
    expect(trashProtectedAncestor.isError).toBe(true);
    expect(trashProtectedAncestor.output).toContain("permission denied");

    let seenReasons: readonly string[] = [];
    const defaultGate = new PermissionGate({ mode: "default", deny: [], ask: [], allow: [] });
    await defaultGate.authorize({
      call: { id: "a1", name: "move_file", argumentsJson: "{}" },
      args: {},
      tool: tools.get("move_file")!,
      hookDecisions: [
        {
          decision: "ask",
          reason: "Write operation targets outside allowedRoots.",
        },
        {
          decision: "ask",
          reason: "Secondary hook requires confirmation.",
        },
      ],
      signal,
      requestApproval: (req) => {
        seenReasons = req.reasons;
        return Promise.resolve({ decision: "deny" });
      },
    });
    expect(seenReasons).toEqual([
      "Write operation targets outside allowedRoots.",
      "Secondary hook requires confirmation.",
      'Tool "move_file" has risk level "local_write" and requires confirmation.',
    ]);

    const customTools = new ToolRegistry();
    const customHooks = new HookRunner();
    const customHost = new PluginHost(customTools, customHooks);
    await customHost.load(
      createBuiltinToolsPlugin({
        pathPolicy: { allowedRoots: [root] },
        riskLevels: { read_file: "local_write", write_file: "read_only" },
        preToolUseHooks: {
          read_file: ({ args }) =>
            typeof args["path"] === "string" && args["path"].includes("blocked_custom")
              ? { decision: "deny", reason: "custom hook veto" }
              : undefined,
          write_file: null,
        },
      }),
    );
    expect(customTools.get("read_file")?.riskLevel).toBe("local_write");
    expect(customTools.get("write_file")?.riskLevel).toBe("read_only");

    const customBridge = createRuntimeBridge({
      tools: customTools,
      hooks: customHooks,
      permissions: new PermissionGate({ mode: "default", deny: [], ask: [], allow: [] }),
      requestApproval: () => Promise.resolve({ decision: "allow" }),
    });
    const customVeto = await customBridge.executeTool(
      { id: "cv1", name: "read_file", argumentsJson: JSON.stringify({ path: path.join(root, "blocked_custom.txt") }) },
      { path: path.join(root, "blocked_custom.txt") },
      signal,
    );
    expect(customVeto.isError).toBe(true);
    expect(customVeto.output).toContain("custom hook veto");

    const customEnvWrite = await customBridge.executeTool(
      { id: "cv2", name: "write_file", argumentsJson: JSON.stringify({ path: path.join(root, ".env.custom"), content: "K=V" }) },
      { path: path.join(root, ".env.custom"), content: "K=V" },
      signal,
    );
    expect(customEnvWrite.isError).toBe(false);

    const trashOk = await bridge.executeTool(
      { id: "t3", name: "trash_file", argumentsJson: JSON.stringify({ path: existingPath }) },
      { path: existingPath },
      signal,
    );
    expect(trashOk.isError).toBe(false);
    expect(trashed).toEqual([existingPath]);
  });

  test("search_files 在触达访问条目上限或中止信号时提前停止而不卡死", async () => {
    const root = await makeTempDir();
    for (let i = 0; i < 12; i++) {
      await writeFile(path.join(root, `file_${String(i).padStart(2, "0")}.txt`), `line ${i}`, "utf8");
    }

    const tools = new ToolRegistry();
    const hooks = new HookRunner();
    const host = new PluginHost(tools, hooks);
    await host.load(
      createBuiltinToolsPlugin({
        pathPolicy: { allowedRoots: [root] },
        maxSearchVisitedEntries: 4,
      }),
    );

    const searchTool = tools.get("search_files");
    expect(searchTool).toBeDefined();
    if (!searchTool) return;

    const truncated = await searchTool.execute(
      { path: root, query: "nonexistent" },
      { signal: new AbortController().signal },
    );
    expect(typeof truncated === "string" ? truncated : "").toContain("search truncated");

    const aborted = new AbortController();
    aborted.abort();
    let abortErr: unknown;
    try {
      await searchTool.execute(
        { path: root, query: "line" },
        { signal: aborted.signal },
      );
    } catch (error) {
      abortErr = error;
    }
    expect(abortErr instanceof Error ? abortErr.message : "").toContain("Search aborted");
  });
});
