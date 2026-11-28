import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createBuiltinTools,
  createRuntimeBridge,
  createToolTruncationHook,
  evaluatePathAccess,
  evaluateStaticPolicy,
  HookRunner,
  JsonlSessionStore,
  matchesToolPattern,
  mergeTightenOnly,
  PermissionGate,
  projectToLlmMessages,
  runAgentLoop,
  ToolRegistry,
} from "../src/index.ts";
import type {
  BuiltinToolsOptions,
  HookBlockedRecord,
  LlmStreamChunk,
  ModelProvider,
  ModelStreamParams,
  ToolDefinition,
} from "../src/index.ts";

function installBuiltinTools(
  tools: ToolRegistry,
  hooks: HookRunner,
  options?: BuiltinToolsOptions,
): () => void {
  const builtin = createBuiltinTools(options);
  for (const tool of builtin.tools) {
    tools.register(tool);
  }
  const removeHook = builtin.preToolUseHook
    ? hooks.add("pre_tool_use", builtin.preToolUseHook)
    : undefined;
  return () => {
    removeHook?.();
    for (const tool of builtin.tools) {
      tools.unregister(tool.name);
    }
  };
}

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

describe("HookRunner", () => {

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
    const uninstallBuiltin = installBuiltinTools(tools, hooks, {
      pathPolicy: { allowedRoots: [root] },
      now: () => new Date("2026-11-21T10:00:00.000Z"),
    });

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

    uninstallBuiltin();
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
    const uninstallBuiltin = installBuiltinTools(tools, hooks, {
      pathPolicy: { allowedRoots: [root], extraDenyPaths: [secretDir] },
    });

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

    const removeBeforeLlm = hooks.add("before_llm", ({ messages }) => [
      ...messages,
      { role: "user", content: "x" },
    ]);
    expect((await hooks.runBeforeLlm({ system: [], tools: [], messages: [] })).messages).toHaveLength(1);
    removeBeforeLlm();
    uninstallBuiltin();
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
      installBuiltinTools(tools, hooks, { pathPolicy: { allowedRoots: [roDir] } });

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
    installBuiltinTools(tools, hooks, {
      pathPolicy: { allowedRoots: [root], protectedWritePaths: [protectedSessionsDir] },
      moveToTrash: async (target) => {
        trashed.push(target);
        await rm(target, { recursive: true, force: true });
      },
    });
    const bridge = createRuntimeBridge({ tools, hooks, permissions });
    const signal = new AbortController().signal;

    const imgOutcome = await bridge.executeTool(
      { id: "r1", name: "read_image", argumentsJson: JSON.stringify({ path: imgPath }) },
      { path: imgPath },
      signal,
    );
    expect(imgOutcome.isError).toBe(false);
    expect(imgOutcome.output).toContain(`Loaded image "${imgPath}" (image/png, ${pngBytes.length} bytes).`);
    expect(imgOutcome.output).toContain("plain-text terminal cannot see it");
    expect(imgOutcome.output).toContain(`[view image](${imgPath.replaceAll("\\", "/")})`);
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
    installBuiltinTools(customTools, customHooks, {
      pathPolicy: { allowedRoots: [root] },
      riskLevels: { read_file: "local_write", write_file: "read_only" },
      preToolUseHooks: {
        read_file: ({ args }) =>
          typeof args["path"] === "string" && args["path"].includes("blocked_custom")
            ? { decision: "deny", reason: "custom hook veto" }
            : undefined,
        write_file: null,
      },
    });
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
    installBuiltinTools(tools, hooks, {
      pathPolicy: { allowedRoots: [root] },
      maxSearchVisitedEntries: 4,
    });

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

  test("Herdr 全局配置目录受只读硬保护：full_access 与 default 下写入/删除/移动与符号链接穿透均恒定 deny，允许只读判定", async () => {
    const root = await makeTempDir();
    const home = os.homedir();
    const herdrConfigPrograms = path.join(home, ".config", "herdr-app", "programs.json");
    const herdrRoamingPrograms = path.join(home, "AppData", "Roaming", "herdr-app", "programs.json");
    const herdrLocalTerminals = path.join(home, "AppData", "Local", "herdr-core", "default", "terminals.json");
    const herdrMixedCasePosix = `${home.replaceAll("\\", "/")}/.CONFIG/Herdr-App/programs.json`;
    const herdrAncestor = path.join(home, ".config");
    const herdrExtendedTargets =
      process.platform === "win32"
        ? [`\\\\?\\${herdrConfigPrograms}`, `\\\\.\\${herdrLocalTerminals}`]
        : [];

    expect(evaluatePathAccess(herdrConfigPrograms, "read").decision).toBe("allow");
    expect(evaluatePathAccess(herdrLocalTerminals, "read").decision).toBe("allow");
    expect(evaluatePathAccess(herdrConfigPrograms, "read", { allowedRoots: [root] }).decision).toBe("ask");

    for (const target of [
      herdrConfigPrograms,
      herdrRoamingPrograms,
      herdrLocalTerminals,
      herdrMixedCasePosix,
      herdrAncestor,
      ...herdrExtendedTargets,
    ]) {
      expect(evaluatePathAccess(target, "write").decision).toBe("deny");
      expect(evaluatePathAccess(target, "write", { allowedRoots: [home] }).decision).toBe("deny");
    }

    const tools = new ToolRegistry();
    const hooks = new HookRunner();
    const fullAccessPermissions = new PermissionGate({
      mode: "full_access",
      deny: [],
      ask: [],
      allow: [],
    });
    const defaultPermissions = new PermissionGate({
      mode: "default",
      deny: [],
      ask: [],
      allow: [],
    });
    installBuiltinTools(tools, hooks, {
      workspaceDir: root,
      pathPolicy: { allowedRoots: [root, home] },
      moveToTrash: async () => {},
    });
    const fullBridge = createRuntimeBridge({ tools, hooks, permissions: fullAccessPermissions });
    const defaultBridge = createRuntimeBridge({
      tools,
      hooks,
      permissions: defaultPermissions,
      requestApproval: () => Promise.resolve({ decision: "allow" }),
    });
    const signal = new AbortController().signal;

    for (const bridge of [fullBridge, defaultBridge]) {
      const writeHerdrApp = await bridge.executeTool(
        {
          id: "wh1",
          name: "write_file",
          argumentsJson: JSON.stringify({ path: herdrConfigPrograms, content: "{}" }),
        },
        { path: herdrConfigPrograms, content: "{}" },
        signal,
      );
      expect(writeHerdrApp.isError).toBe(true);
      expect(writeHerdrApp.output).toContain("permission denied");

      const writeHerdrCore = await bridge.executeTool(
        {
          id: "wh2",
          name: "write_file",
          argumentsJson: JSON.stringify({ path: herdrLocalTerminals, content: "{}" }),
        },
        { path: herdrLocalTerminals, content: "{}" },
        signal,
      );
      expect(writeHerdrCore.isError).toBe(true);
      expect(writeHerdrCore.output).toContain("permission denied");

      const trashHerdr = await bridge.executeTool(
        {
          id: "th1",
          name: "trash_file",
          argumentsJson: JSON.stringify({ path: herdrLocalTerminals }),
        },
        { path: herdrLocalTerminals },
        signal,
      );
      expect(trashHerdr.isError).toBe(true);
      expect(trashHerdr.output).toContain("permission denied");

      const moveIntoHerdr = await bridge.executeTool(
        {
          id: "mh1",
          name: "move_file",
          argumentsJson: JSON.stringify({
            source: path.join(root, "tmp.json"),
            destination: herdrConfigPrograms,
          }),
        },
        { source: path.join(root, "tmp.json"), destination: herdrConfigPrograms },
        signal,
      );
      expect(moveIntoHerdr.isError).toBe(true);
      expect(moveIntoHerdr.output).toContain("permission denied");

      for (const extendedTarget of herdrExtendedTargets) {
        const writeExtended = await bridge.executeTool(
          {
            id: "whe1",
            name: "write_file",
            argumentsJson: JSON.stringify({ path: extendedTarget, content: "{}" }),
          },
          { path: extendedTarget, content: "{}" },
          signal,
        );
        expect(writeExtended.isError).toBe(true);
        expect(writeExtended.output).toContain("permission denied");
      }
    }

    const linkPath = path.join(root, "home-link");
    await symlink(home, linkPath, process.platform === "win32" ? "junction" : "dir");
    try {
      const linkedPrograms = path.join(linkPath, ".config", "herdr-app", "programs.json");
      const linkedTerminals = path.join(linkPath, "AppData", "Local", "herdr-core", "default", "terminals.json");

      const symlinkWritePrograms = await fullBridge.executeTool(
        {
          id: "sl1",
          name: "write_file",
          argumentsJson: JSON.stringify({ path: linkedPrograms, content: "{}" }),
        },
        { path: linkedPrograms, content: "{}" },
        signal,
      );
      expect(symlinkWritePrograms.isError).toBe(true);
      expect(symlinkWritePrograms.output).toContain("permission denied");

      const symlinkWriteTerminals = await fullBridge.executeTool(
        {
          id: "sl2",
          name: "write_file",
          argumentsJson: JSON.stringify({ path: linkedTerminals, content: "{}" }),
        },
        { path: linkedTerminals, content: "{}" },
        signal,
      );
      expect(symlinkWriteTerminals.isError).toBe(true);
      expect(symlinkWriteTerminals.output).toContain("permission denied");
    } finally {
      await unlink(linkPath);
    }
  });

  test("search_files 支持直接传入单个普通文件精准命中，并拒绝二进制单文件、超大单文件与敏感单文件", async () => {
    const root = await makeTempDir();
    const configPath = path.join(root, "config.toml");
    const binPath = path.join(root, "blob.bin");
    const envPath = path.join(root, ".env");
    const largePath = path.join(root, "large.txt");

    await writeFile(configPath, 'model = "gpt-5"\nbase_url = "https://example.local"\nMODE = "fast"\n', "utf8");
    await writeFile(binPath, new Uint8Array([0x89, 0x50, 0x00, 0x47, 0x61, 0x62, 0x63]));
    await writeFile(envPath, "SECRET_TOKEN=needle\n", "utf8");
    await writeFile(largePath, "needle\n".repeat(128), "utf8");

    const tools = new ToolRegistry();
    const hooks = new HookRunner();
    const permissions = new PermissionGate({ mode: "full_access", deny: [], ask: [], allow: [] });
    installBuiltinTools(tools, hooks, {
      workspaceDir: root,
      pathPolicy: { allowedRoots: [root] },
      maxFileBytes: 256,
    });
    const bridge = createRuntimeBridge({ tools, hooks, permissions });
    const signal = new AbortController().signal;

    const searchTool = tools.get("search_files")!;
    expect(searchTool.description.toLowerCase()).toContain("single");
    expect(searchTool.description).toContain("Prefer a specific subdirectory");
    expect(tools.get("read_image")?.description).toContain("not shown to the user");

    const singleHit = await bridge.executeTool(
      {
        id: "sf1",
        name: "search_files",
        argumentsJson: JSON.stringify({ path: configPath, query: "mode" }),
      },
      { path: configPath, query: "mode" },
      signal,
    );
    expect(singleHit.isError).toBe(false);
    expect(singleHit.output).toBe(
      `${configPath}:1: model = "gpt-5"\n${configPath}:3: MODE = "fast"`,
    );

    const singleMiss = await bridge.executeTool(
      {
        id: "sf2",
        name: "search_files",
        argumentsJson: JSON.stringify({ path: configPath, query: "absent" }),
      },
      { path: configPath, query: "absent" },
      signal,
    );
    expect(singleMiss.isError).toBe(false);
    expect(singleMiss.output).toBe("No matches found.");

    const binaryReject = await bridge.executeTool(
      {
        id: "sf3",
        name: "search_files",
        argumentsJson: JSON.stringify({ path: binPath, query: "abc" }),
      },
      { path: binPath, query: "abc" },
      signal,
    );
    expect(binaryReject.isError).toBe(true);
    expect(binaryReject.output).toContain("binary");

    const sensitiveReject = await bridge.executeTool(
      {
        id: "sf4",
        name: "search_files",
        argumentsJson: JSON.stringify({ path: envPath, query: "needle" }),
      },
      { path: envPath, query: "needle" },
      signal,
    );
    expect(sensitiveReject.isError).toBe(true);
    expect(sensitiveReject.output).toContain("permission denied");

    let directSensitiveErr = "";
    try {
      await searchTool.execute({ path: envPath, query: "needle" }, { signal });
    } catch (error) {
      directSensitiveErr = error instanceof Error ? error.message : String(error);
    }
    expect(directSensitiveErr).toContain("Access denied");

    const largeReject = await bridge.executeTool(
      {
        id: "sf5",
        name: "search_files",
        argumentsJson: JSON.stringify({ path: largePath, query: "needle" }),
      },
      { path: largePath, query: "needle" },
      signal,
    );
    expect(largeReject.isError).toBe(true);
    expect(largeReject.output).toContain("exceeds max text size");
  });

  test("workspaceDir 与 process.cwd() 不一致时所有内置文件工具相对路径均基于 workspaceDir 解析，且 .amadeus 记忆路径拒审附带 mind_* 导向提示", async () => {
    const workspaceDir = await makeTempDir();
    expect(path.resolve(workspaceDir)).not.toBe(path.resolve(process.cwd()));

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(path.join(workspaceDir, "pixel.png"), pngBytes);

    const fakeAmadeusDir = path.join(workspaceDir, ".amadeus");
    const memoryPath = path.join(fakeAmadeusDir, "MEMORY.md");
    const soulPath = path.join(fakeAmadeusDir, "SOUL.md");
    const topicsDir = path.join(fakeAmadeusDir, "topics");
    const runtimeDir = path.join(fakeAmadeusDir, "runtime");
    const sessionsDir = path.join(fakeAmadeusDir, "sessions");

    const denyReadPolicy = {
      allowedRoots: [workspaceDir],
      extraDenyPaths: [memoryPath, soulPath, topicsDir, runtimeDir, sessionsDir],
    };
    const protectWritePolicy = {
      allowedRoots: [workspaceDir],
      protectedWritePaths: [memoryPath, soulPath, topicsDir, runtimeDir, sessionsDir],
    };

    for (const target of [
      memoryPath,
      soulPath,
      path.join(topicsDir, "work.md"),
      path.join(runtimeDir, "state.json"),
    ]) {
      const readDeny = evaluatePathAccess(target, "read", denyReadPolicy);
      expect(readDeny.decision).toBe("deny");
      expect(readDeny.reason).toContain("mind_*");
      expect(readDeny.reason).toContain("mind_read_topic");
      expect(readDeny.reason).not.toContain("mind_read,");

      const writeDeny = evaluatePathAccess(target, "write", protectWritePolicy);
      expect(writeDeny.decision).toBe("deny");
      expect(writeDeny.reason).toContain("mind_*");
      expect(writeDeny.reason).toContain("mind_read_topic");
      expect(writeDeny.reason).not.toContain("mind_read,");
    }

    const sessionDeny = evaluatePathAccess(path.join(sessionsDir, "main"), "read", denyReadPolicy);
    expect(sessionDeny.decision).toBe("deny");
    expect(sessionDeny.reason).not.toContain("mind_*");

    const trashed: string[] = [];
    const tools = new ToolRegistry();
    const hooks = new HookRunner();
    const permissions = new PermissionGate({ mode: "default", deny: [], ask: [], allow: [] });
    installBuiltinTools(tools, hooks, {
      workspaceDir,
      pathPolicy: { allowedRoots: [workspaceDir] },
      moveToTrash: async (target) => {
        trashed.push(target);
        await rm(target, { recursive: true, force: true });
      },
    });
    const bridge = createRuntimeBridge({
      tools,
      hooks,
      permissions,
      requestApproval: () => Promise.resolve({ decision: "allow" }),
    });
    const signal = new AbortController().signal;

    const writeRes = await bridge.executeTool(
      {
        id: "w1",
        name: "write_file",
        argumentsJson: JSON.stringify({ path: "sub/note.txt", content: "alpha\nbeta\n" }),
      },
      { path: "sub/note.txt", content: "alpha\nbeta\n" },
      signal,
    );
    expect(writeRes.isError).toBe(false);
    expect(await readFile(path.join(workspaceDir, "sub", "note.txt"), "utf8")).toBe("alpha\nbeta\n");

    const editRes = await bridge.executeTool(
      {
        id: "e1",
        name: "edit_file",
        argumentsJson: JSON.stringify({
          path: "sub/note.txt",
          target: "beta",
          replacement: "gamma",
        }),
      },
      { path: "sub/note.txt", target: "beta", replacement: "gamma" },
      signal,
    );
    expect(editRes.isError).toBe(false);

    const readRes = await bridge.executeTool(
      { id: "r1", name: "read_file", argumentsJson: JSON.stringify({ path: "sub/note.txt" }) },
      { path: "sub/note.txt" },
      signal,
    );
    expect(readRes.isError).toBe(false);
    expect(readRes.output).toContain("2: gamma");

    const listRes = await bridge.executeTool(
      { id: "l1", name: "list_dir", argumentsJson: JSON.stringify({ path: "sub" }) },
      { path: "sub" },
      signal,
    );
    expect(listRes.isError).toBe(false);
    expect(listRes.output).toContain("note.txt");

    const searchFileRes = await bridge.executeTool(
      {
        id: "s1",
        name: "search_files",
        argumentsJson: JSON.stringify({ path: "sub/note.txt", query: "gamma" }),
      },
      { path: "sub/note.txt", query: "gamma" },
      signal,
    );
    expect(searchFileRes.isError).toBe(false);
    expect(searchFileRes.output).toContain(`${path.join(workspaceDir, "sub", "note.txt")}:2: gamma`);

    const searchDirRes = await bridge.executeTool(
      {
        id: "s2",
        name: "search_files",
        argumentsJson: JSON.stringify({ path: ".", query: "gamma" }),
      },
      { path: ".", query: "gamma" },
      signal,
    );
    expect(searchDirRes.isError).toBe(false);
    expect(searchDirRes.output).toContain("note.txt:2: gamma");

    const imgRes = await bridge.executeTool(
      { id: "i1", name: "read_image", argumentsJson: JSON.stringify({ path: "pixel.png" }) },
      { path: "pixel.png" },
      signal,
    );
    expect(imgRes.isError).toBe(false);
    expect(imgRes.images).toHaveLength(1);

    const moveRes = await bridge.executeTool(
      {
        id: "m1",
        name: "move_file",
        argumentsJson: JSON.stringify({ source: "sub/note.txt", destination: "moved.txt" }),
      },
      { source: "sub/note.txt", destination: "moved.txt" },
      signal,
    );
    expect(moveRes.isError).toBe(false);
    expect(await readFile(path.join(workspaceDir, "moved.txt"), "utf8")).toBe("alpha\ngamma\n");

    const trashRes = await bridge.executeTool(
      { id: "tr1", name: "trash_file", argumentsJson: JSON.stringify({ path: "moved.txt" }) },
      { path: "moved.txt" },
      signal,
    );
    expect(trashRes.isError).toBe(false);
    expect(trashed).toEqual([path.join(workspaceDir, "moved.txt")]);
  });

  test("read_image 返回近场终端不可见强提醒并将嵌套路径转为正斜杠 Markdown 链接示例", async () => {
    const root = await makeTempDir();
    const nestedDir = path.join(root, "captures", "qr");
    await mkdir(nestedDir, { recursive: true });
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const nestedImgPath = path.join(nestedDir, "login.png");
    await writeFile(nestedImgPath, pngBytes);

    const tools = new ToolRegistry();
    const hooks = new HookRunner();
    const permissions = new PermissionGate({ mode: "full_access", deny: [], ask: [], allow: [] });
    installBuiltinTools(tools, hooks, {
      workspaceDir: root,
      pathPolicy: { allowedRoots: [root] },
    });
    const bridge = createRuntimeBridge({ tools, hooks, permissions });
    const signal = new AbortController().signal;

    const outcome = await bridge.executeTool(
      {
        id: "img-hint-1",
        name: "read_image",
        argumentsJson: JSON.stringify({ path: "captures\\qr\\login.png" }),
      },
      { path: "captures\\qr\\login.png" },
      signal,
    );

    expect(outcome.isError).toBe(false);
    expect(outcome.output).toContain(
      `Loaded image "${nestedImgPath}" (image/png, ${pngBytes.length} bytes).`,
    );
    expect(outcome.output).toContain("internal visual inspection");
    expect(outcome.output).toContain("plain-text terminal cannot see it");
    expect(outcome.output).toContain("clickable Markdown file link");

    const expectedLinkPath = nestedImgPath.replaceAll("\\", "/");
    expect(expectedLinkPath).not.toContain("\\");
    if (process.platform === "win32") {
      expect(nestedImgPath).toContain("\\");
    }
    expect(outcome.output).toContain(`[view image](${expectedLinkPath})`);
  });
});
