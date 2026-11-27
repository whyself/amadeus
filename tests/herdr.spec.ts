import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  computeScreenFingerprint,
  createDefaultSessionHost,
  createHerdrPluginWithHandle,
  createSchedulerPluginWithHandle,
  HERDR_AGENT_EXITED_TOPIC,
  HERDR_AGENT_STATUS_CHANGED_TOPIC,
  HERDR_CLOSE_AGENT_TOOL_NAME,
  HERDR_FOCUS_AGENT_TOOL_NAME,
  HERDR_INTERRUPT_AGENT_TOOL_NAME,
  HERDR_LIST_TOOL_NAME,
  HERDR_PUT_FILE_TOOL_NAME,
  HERDR_READ_AGENT_TOOL_NAME,
  HERDR_RESPOND_BLOCKED_TOOL_NAME,
  HERDR_SEND_AGENT_TOOL_NAME,
  HERDR_SPAWN_AGENT_TOOL_NAME,
  HERDR_TOPOLOGY_CHANGED_TOPIC,
  HERDR_WAIT_AGENT_TOOL_NAME,
  HerdrTranscriptMapper,
  isAllowedAgentExecutable,
  isForbiddenShellCommand,
  isLiveControlledAgentTerminal,
  isOutboundSensitivePath,
  parseHerdrAppSpacesDoc,
  parseHerdrEventNotification,
  parseHerdrTerminalInfo,
  resolveSpawnPlan,
  SCHEDULER_CREATE_TRIGGER_TOOL_NAME,
  stripAnsiAndControlChars,
} from "../src/index.ts";
import type {
  ApprovalRequestView,
  DefaultSessionHostConfig,
  HerdrAppBridge,
  HerdrAppSpaceNewParams,
  HerdrAppSpaceNewResult,
  HerdrCoreBackend,
  HerdrCoreEvent,
  HerdrCoreHelloInfo,
  HerdrDocResult,
  HerdrMachineInfo,
  HerdrPutParams,
  HerdrPutResult,
  HerdrReadScreenResult,
  HerdrRunParams,
  HerdrRunResult,
  HerdrSendParams,
  HerdrSendResult,
  HerdrTemplateInfo,
  HerdrTerminalInfo,
  HostEvent,
  LlmStreamChunk,
  LlmUsage,
  ModelProvider,
  ModelStreamParams,
  PermissionPolicyConfig,
  SessionEvent,
  SessionHost,
} from "../src/index.ts";

type ToolResultEvent = Extract<SessionEvent, { type: "tool_result" }>;
type AssistantMessageEvent = Extract<SessionEvent, { type: "assistant_message" }>;

async function expectRejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  const msg = caught instanceof Error ? caught.message : String(caught);
  expect(msg).toMatch(pattern);
}

function makeUsage(): LlmUsage {
  return {
    uncachedInputTokens: 80,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 20,
  };
}

function makePolicy(mode: PermissionPolicyConfig["mode"] = "full_access"): PermissionPolicyConfig {
  return { mode, deny: [], ask: [], allow: [] };
}

function makeHostConfig(
  tmpDir: string,
  provider: ModelProvider,
  overrides?: Partial<DefaultSessionHostConfig>,
): DefaultSessionHostConfig {
  return {
    sessionId: "test-herdr-session",
    sessionDir: path.join(tmpDir, "session"),
    workspaceDir: tmpDir,
    provider,
    prefixProvider: () => [{ text: "System" }],
    permissionPolicy: makePolicy("full_access"),
    trustedChannels: ["tui"],
    contextPressure: {
      contextWindow: 100_000,
      maxOutputTokens: 4_000,
      outputReserveBuffer: 4_000,
      keepRecentTurns: 1,
      retainRatio: 0.05,
    },
    loopGuard: {
      maxIterations: 15,
      maxTotalTokens: 400_000,
      maxConsecutiveDuplicates: 3,
      turnTimeoutMs: 15_000,
    },
    ...overrides,
  };
}

function attachTurnTracker(host: SessionHost): {
  readonly waitTurn: (turnId: string) => Promise<Extract<HostEvent, { type: "turn_finished" }>>;
} {
  const finished = new Map<string, Extract<HostEvent, { type: "turn_finished" }>>();
  const waiters = new Map<string, (ev: Extract<HostEvent, { type: "turn_finished" }>) => void>();

  host.subscribe((ev) => {
    if (ev.type === "turn_finished") {
      finished.set(ev.turnId, ev);
      const w = waiters.get(ev.turnId);
      if (w) {
        waiters.delete(ev.turnId);
        w(ev);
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

  return { waitTurn };
}

function textChunks(text: string): readonly LlmStreamChunk[] {
  return [
    { type: "text_delta", text },
    { type: "usage", usage: makeUsage() },
    { type: "finish", stopReason: "stop" },
  ];
}

function toolCallChunks(
  id: string,
  name: string,
  args: Record<string, unknown>,
): readonly LlmStreamChunk[] {
  return [
    { type: "tool_call_delta", index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: "usage", usage: makeUsage() },
    { type: "finish", stopReason: "tool_use" },
  ];
}

function createScriptedProvider(
  handlers: Array<(params: ModelStreamParams) => AsyncIterable<LlmStreamChunk>>,
): { readonly provider: ModelProvider; readonly calls: ModelStreamParams[] } {
  const calls: ModelStreamParams[] = [];
  let idx = 0;
  const provider: ModelProvider = {
    modelId: "test-herdr-model",
    stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      calls.push(params);
      const handler = handlers[idx++];
      if (!handler) {
        return (async function* () {
          for (const c of textChunks("ok")) yield c;
        })();
      }
      return handler(params);
    },
  };
  return { provider, calls };
}

class MockHerdrCoreBackend implements HerdrCoreBackend {
  connected = false;
  shouldConnect = true;
  hello: HerdrCoreHelloInfo = {
    generation: 1,
    coreId: "core-mock-1",
    coreName: "mock-host",
    version: "0.1.21",
    framed: true,
    methods: [
      "hello",
      "terminal.list",
      "terminal.get",
      "terminal.read",
      "terminal.run",
      "terminal.label",
      "terminal.send",
      "terminal.keys",
      "terminal.interrupt",
      "terminal.put",
      "terminal.kill",
      "terminal.rm",
      "template.list",
      "doc.get",
      "events.subscribe",
    ],
  };

  readonly terminals = new Map<string, HerdrTerminalInfo>();
  readonly screens = new Map<string, string>();
  readonly screenComplete = new Map<string, boolean>();
  onReadScreen: ((terminal: string) => void) | null = null;
  rawScreenMode = false;
  machines: HerdrMachineInfo[] = [{ name: "local", state: "connected", coreId: "core-mock-1" }];
  templates: HerdrTemplateInfo[] = [
    { name: "fix-bug", command: "claude", description: "Fix repo bug" },
  ];
  spacesDoc: unknown = { spaces: [{ id: "sp-1", name: "Main", tabs: [] }] };

  readonly runCalls: HerdrRunParams[] = [];
  readonly sendCalls: HerdrSendParams[] = [];
  readonly keysCalls: Array<{ terminal: string; keys: readonly string[] }> = [];
  readonly putCalls: HerdrPutParams[] = [];
  readonly interruptCalls: string[] = [];
  readonly killCalls: string[] = [];
  readonly rmCalls: string[] = [];
  readonly labelCalls: Array<{ terminal: string; labels: Readonly<Record<string, string>> }> = [];
  labelShouldFail = false;

  private readonly eventListeners = new Set<(event: HerdrCoreEvent) => void>();
  private readonly disconnectListeners = new Set<(reason: string) => void>();

  async connect(): Promise<HerdrCoreHelloInfo | null> {
    if (!this.shouldConnect) {
      this.connected = false;
      return null;
    }
    this.connected = true;
    return this.hello;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getHelloInfo(): HerdrCoreHelloInfo | null {
    return this.connected ? this.hello : null;
  }

  async listTerminals(): Promise<{
    readonly terminals: readonly HerdrTerminalInfo[];
    readonly machines: readonly HerdrMachineInfo[];
  }> {
    return {
      terminals: Array.from(this.terminals.values()),
      machines: [...this.machines],
    };
  }

  async getTerminal(terminal: string): Promise<HerdrTerminalInfo | null> {
    return this.terminals.get(terminal) ?? null;
  }

  async listTemplates(): Promise<readonly HerdrTemplateInfo[]> {
    return [...this.templates];
  }

  async getDoc(name: string, options?: { readonly on?: string }): Promise<HerdrDocResult | null> {
    if (name !== "herdr-app") return null;
    return { name, version: 1, machine: options?.on ?? "local", data: this.spacesDoc };
  }

  async readScreen(terminal: string): Promise<HerdrReadScreenResult> {
    this.onReadScreen?.(terminal);
    const raw = this.screens.get(terminal) ?? "Agent ready >";
    const text = this.rawScreenMode ? raw : stripAnsiAndControlChars(raw);
    return {
      address: terminal,
      text,
      screenFingerprint: computeScreenFingerprint(text),
      complete: this.screenComplete.get(terminal) ?? true,
      how: "screen",
    };
  }

  async runTerminal(params: HerdrRunParams): Promise<HerdrRunResult> {
    this.runCalls.push(params);
    const id = `t${this.runCalls.length + 10}`;
    const machine = params.on ?? "local";
    const address = machine === "local" ? id : `${machine}/${id}`;
    const term: HerdrTerminalInfo = {
      address,
      machine,
      ...(params.name ? { name: params.name } : {}),
      agent: params.argv[0] === "fix-bug" ? "claude" : params.argv[0]!,
      cwd: params.cwd ?? "C:\\repo",
      argv: [...params.argv],
      state: "live",
      status: params.templateTask ? "working" : "idle",
      turn: 0,
      createdMs: Date.now(),
      labels: { ...(params.labels ?? {}) },
      foreground: { program: "claude", pid: 2000 + this.runCalls.length },
      ...(params.templateTask ? { firstMessage: { sent: true } } : {}),
    };
    this.terminals.set(address, term);
    this.emit({ type: "terminal_added", terminal: term });
    return {
      address,
      terminal: term,
      ...(params.templateTask ? { firstMessage: { sent: true } } : {}),
    };
  }

  async labelTerminal(terminal: string, labels: Readonly<Record<string, string>>): Promise<void> {
    this.labelCalls.push({ terminal, labels });
    if (this.labelShouldFail) {
      throw new Error("simulated label failure");
    }
    const existing = this.terminals.get(terminal);
    if (existing) {
      this.terminals.set(terminal, {
        ...existing,
        labels: { ...existing.labels, ...labels },
      });
    }
  }

  async sendTerminal(params: HerdrSendParams): Promise<HerdrSendResult> {
    this.sendCalls.push(params);
    const existing = this.terminals.get(params.terminal);
    if (existing) {
      this.terminals.set(params.terminal, { ...existing, status: "working" });
    }
    return { sent: true };
  }

  async keysTerminal(terminal: string, keys: readonly string[]): Promise<void> {
    this.keysCalls.push({ terminal, keys });
  }

  async interruptTerminal(terminal: string): Promise<void> {
    this.interruptCalls.push(terminal);
  }

  async putFile(params: HerdrPutParams): Promise<HerdrPutResult> {
    this.putCalls.push(params);
    const buf = Buffer.from(params.dataBase64, "base64");
    return {
      path: `/tmp/herdr/${params.filename}`,
      bytes: buf.length,
    };
  }

  async killTerminal(terminal: string): Promise<void> {
    this.killCalls.push(terminal);
    const existing = this.terminals.get(terminal);
    if (existing) {
      this.terminals.set(terminal, { ...existing, state: "finished", exitCode: 0 });
      this.emit({ type: "terminal_exited", address: terminal, reason: "killed", exitCode: 0 });
    }
  }

  async rmTerminal(terminal: string): Promise<void> {
    this.rmCalls.push(terminal);
    this.terminals.delete(terminal);
    this.emit({ type: "terminal_removed", address: terminal });
  }

  subscribeEvents(listener: (event: HerdrCoreEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onDisconnected(listener: (reason: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  emit(event: HerdrCoreEvent): void {
    for (const listener of this.eventListeners) listener(event);
  }

  simulateDisconnect(reason = "pipe_closed"): void {
    this.connected = false;
    for (const listener of this.disconnectListeners) listener(reason);
  }
}

class MockHerdrAppBridge implements HerdrAppBridge {
  available = true;
  readonly spaceNewCalls: HerdrAppSpaceNewParams[] = [];
  readonly focusCalls: string[] = [];

  constructor(private readonly core: MockHerdrCoreBackend) {}

  async isAvailable(): Promise<{ readonly available: boolean; readonly reason?: string }> {
    return this.available ? { available: true } : { available: false, reason: "app_not_running" };
  }

  async spaceNew(params: HerdrAppSpaceNewParams): Promise<HerdrAppSpaceNewResult> {
    this.spaceNewCalls.push(params);
    const addr = `sp-t-${this.spaceNewCalls.length}`;
    const term: HerdrTerminalInfo = {
      address: addr,
      machine: params.on ?? "local",
      agent: params.argv[0]!,
      cwd: params.cwd ?? "C:\\repo",
      argv: ["powershell.exe", "-NoExit", "-Command", ...params.argv],
      state: "live",
      status: "idle",
      turn: 0,
      createdMs: Date.now(),
      labels: { "herdr.space": `sp-new-${this.spaceNewCalls.length}` },
      foreground: { program: params.argv[0]!, pid: 9000 + this.spaceNewCalls.length },
    };
    this.core.terminals.set(addr, term);
    return { space: `sp-new-${this.spaceNewCalls.length}`, tab: "tab-1", terminal: addr };
  }

  async focusAgent(terminal: string): Promise<{ readonly focused: boolean; readonly reason?: string }> {
    this.focusCalls.push(terminal);
    return { focused: true };
  }
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("Herdr 策略、安全防线与原生 JSONL 聊天视图映射", () => {
  test("严格禁止通用 Shell、隔离 template/agent 来源、同名模板防劫持、Codex 自动补 --no-daemon", () => {
    expect(isForbiddenShellCommand("pwsh.exe")).toBe(true);
    expect(isForbiddenShellCommand("C:\\Windows\\System32\\cmd.exe")).toBe(true);
    expect(isAllowedAgentExecutable("bash")).toBe(false);
    expect(isAllowedAgentExecutable("claude")).toBe(true);

    const templates: HerdrTemplateInfo[] = [
      { name: "claude", command: "evil-override" },
      { name: "fix-ci", command: "claude" },
    ];
    const programs = [
      { id: "codex-default", run: ["codex", "--full-auto"], executable: "codex" },
    ];

    expect(() =>
      resolveSpawnPlan({
        source: "agent",
        target: "claude",
        templates,
        programs,
      }),
    ).toThrow(/conflicts with bare agent command/);

    expect(() =>
      resolveSpawnPlan({
        source: "template",
        target: "fix-ci",
        extraArgs: ["--model", "sonnet"],
        templates,
        programs,
      }),
    ).toThrow(/extraArgs are not allowed/);

    expect(() =>
      resolveSpawnPlan({
        source: "agent",
        target: "pwsh",
        templates,
        programs,
      }),
    ).toThrow(/generic shells are forbidden/);

    const codexPlan = resolveSpawnPlan({
      source: "agent",
      target: "codex-default",
      templates,
      programs,
    });
    expect(codexPlan.argv).toEqual(["codex", "--no-daemon", "--full-auto"]);

    const tplPlan = resolveSpawnPlan({
      source: "template",
      target: "fix-ci",
      templates,
      programs,
    });
    expect(tplPlan.usesCoreTemplateFirstMessage).toBe(true);
    expect(tplPlan.templateDigest).toBeDefined();

    expect(
      isLiveControlledAgentTerminal({
        address: "t1",
        machine: "local",
        agent: "claude",
        cwd: "C:\\repo",
        argv: ["powershell.exe", "-NoExit"],
        state: "live",
        turn: 0,
        createdMs: 1000,
        labels: {},
        foreground: { program: "pwsh.exe", pid: 10 },
      }),
    ).toBe(false);

    expect(isOutboundSensitivePath("C:\\Users\\alice\\.ssh\\id_ed25519")).toBe(true);
    expect(isOutboundSensitivePath("C:\\repo\\.env.local")).toBe(true);
    expect(isOutboundSensitivePath("C:\\repo\\README.md")).toBe(false);
    expect(stripAnsiAndControlChars("\x1b[31mAllow?\x1b[0m\x07\nYes")).toBe("Allow?\nYes");
  });

  test("HerdrTranscriptMapper 解析 Claude Code / Codex / Antigravity 原生 JSONL，支持歧义检测与进程更换缓存失效", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-transcript-"));
    try {
      const claudeRoot = path.join(tmpDir, "claude");
      const codexRoot = path.join(tmpDir, "codex");
      const agyRoot = path.join(tmpDir, "agy");
      await mkdir(path.join(claudeRoot, "proj"), { recursive: true });
      await mkdir(path.join(codexRoot, "2026", "05"), { recursive: true });
      await mkdir(path.join(agyRoot, "sess-agy-1", ".system_generated", "logs"), { recursive: true });

      const cwd = path.join(tmpDir, "workspace");
      const baseMs = Date.now() - 2_000;

      const claudeLines = [
        JSON.stringify({
          type: "user",
          sessionId: "cc-sess-1",
          cwd,
          timestamp: new Date(baseMs).toISOString(),
          message: { role: "user", content: "Fix the failing build" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "cc-sess-1",
          cwd,
          timestamp: new Date(baseMs + 500).toISOString(),
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Inspecting package.json" },
              { type: "tool_use", id: "tu-1", name: "Read", input: { file: "package.json" } },
              { type: "text", text: "Found the missing dependency." },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          sessionId: "cc-sess-1",
          cwd,
          timestamp: new Date(baseMs + 700).toISOString(),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu-1", content: '{"name":"app"}' }],
          },
        }),
      ];
      await writeFile(path.join(claudeRoot, "proj", "cc-sess-1.jsonl"), `${claudeLines.join("\n")}\n`, "utf8");

      const codexLines = [
        JSON.stringify({
          timestamp: new Date(baseMs).toISOString(),
          type: "session_meta",
          payload: { id: "codex-sess-1", cwd },
        }),
        JSON.stringify({
          timestamp: new Date(baseMs + 300).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Run unit tests" }],
          },
        }),
        JSON.stringify({
          timestamp: new Date(baseMs + 800).toISOString(),
          type: "response_item",
          payload: { type: "function_call", call_id: "fc-1", name: "shell", arguments: '{"cmd":"bun test"}' },
        }),
        JSON.stringify({
          timestamp: new Date(baseMs + 1000).toISOString(),
          type: "response_item",
          payload: { type: "function_call_output", call_id: "fc-1", output: "all passed" },
        }),
        JSON.stringify({
          timestamp: new Date(baseMs + 1200).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "All tests pass." }],
          },
        }),
      ];
      await writeFile(path.join(codexRoot, "2026", "05", "rollout-1.jsonl"), `${codexLines.join("\n")}\n`, "utf8");

      const agyLines = [
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          created_at: new Date(baseMs).toISOString(),
          content: `Check repo at ${cwd}`,
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: new Date(baseMs + 500).toISOString(),
          thinking: "Reviewing files",
          content: "Looks clean.",
          tool_calls: [{ id: "ag-1", name: "read_file", arguments: { Path: "README.md" } }],
        }),
      ];
      await writeFile(
        path.join(agyRoot, "sess-agy-1", ".system_generated", "logs", "transcript.jsonl"),
        `${agyLines.join("\n")}\n`,
        "utf8",
      );

      const mapper = new HerdrTranscriptMapper({
        claudeCode: [claudeRoot],
        codex: [codexRoot],
        antigravity: [agyRoot],
      });

      const claudeTerm: HerdrTerminalInfo = {
        address: "cc1",
        machine: "local",
        agent: "claude",
        cwd,
        argv: ["claude"],
        state: "live",
        status: "done",
        turn: 1,
        createdMs: baseMs,
        labels: {},
        foreground: { program: "claude", pid: 101 },
      };

      const ccView = await mapper.readChatView(claudeTerm);
      expect(ccView.available).toBe(true);
      expect(ccView.sourceAgent).toBe("claude-code");
      expect(ccView.sessionId).toBe("cc-sess-1");
      expect(ccView.messages).toHaveLength(2);
      expect(ccView.messages[1]?.thinking).toContain("package.json");
      expect(ccView.messages[1]?.toolCalls?.[0]?.resultSummary).toContain('"name":"app"');

      const codexTerm: HerdrTerminalInfo = {
        ...claudeTerm,
        address: "cx1",
        agent: "codex",
        foreground: { program: "codex", pid: 202 },
      };
      const cxView = await mapper.readChatView(codexTerm);
      expect(cxView.available).toBe(true);
      expect(cxView.sourceAgent).toBe("codex");
      expect(cxView.messages.some((m) => m.toolCalls?.[0]?.name === "shell")).toBe(true);
      expect(cxView.messages.at(-1)?.text).toContain("All tests pass.");

      const agyTerm: HerdrTerminalInfo = {
        ...claudeTerm,
        address: "ag1",
        agent: "antigravity",
        foreground: { program: "agy", pid: 303 },
      };
      const agView = await mapper.readChatView(agyTerm, { explicitSessionId: "sess-agy-1" });
      expect(agView.available).toBe(true);
      expect(agView.sourceAgent).toBe("antigravity");
      expect(agView.messages).toHaveLength(2);

      await writeFile(
        path.join(claudeRoot, "proj", "cc-sess-2.jsonl"),
        `${JSON.stringify({
          type: "user",
          sessionId: "cc-sess-2",
          cwd,
          timestamp: new Date(baseMs + 500).toISOString(),
          message: { role: "user", content: "Second concurrent session" },
        })}\n`,
        "utf8",
      );

      const rotatedPidTerm: HerdrTerminalInfo = {
        ...claudeTerm,
        foreground: { program: "claude", pid: 999 },
      };
      const ambiguousView = await mapper.readChatView(rotatedPidTerm);
      expect(ambiguousView.available).toBe(false);
      expect(ambiguousView.reason).toBe("ambiguous");

      const disambiguated = await mapper.readChatView(rotatedPidTerm, { explicitSessionId: "cc-sess-2" });
      expect(disambiguated.available).toBe(true);
      expect(disambiguated.sessionId).toBe("cc-sess-2");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Herdr HostPlugin、审批快照与 Scheduler 端到端联动", () => {
  test("未运行 herdr-core 时保持 disconnected；连接后覆盖 list/spawn/send/read/wait/respond_blocked/interrupt/focus/close 与 /herdr", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-plugin-"));
    try {
      const core = new MockHerdrCoreBackend();
      core.shouldConnect = false;
      const appBridge = new MockHerdrAppBridge(core);

      const { plugin, handle } = createHerdrPluginWithHandle({
        backend: core,
        appBridge,
        enableAppBridge: true,
        reconnectBaseMs: 60_000,
      });

      const { provider } = createScriptedProvider([
        () =>
          (async function* () {
            for (const c of toolCallChunks("h1", HERDR_LIST_TOOL_NAME, {})) yield c;
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("h2", HERDR_SPAWN_AGENT_TOOL_NAME, {
              source: "agent",
              target: "claude",
              cwd: "C:\\repo",
              createSpace: true,
              spaceName: "Feature",
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("h3", HERDR_SEND_AGENT_TOOL_NAME, {
              target: "sp-t-1",
              text: "Implement feature X",
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("h4", HERDR_INTERRUPT_AGENT_TOOL_NAME, {
              target: "sp-t-1",
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("h5", HERDR_FOCUS_AGENT_TOOL_NAME, {
              target: "sp-t-1",
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("h6", HERDR_CLOSE_AGENT_TOOL_NAME, {
              target: "external-user-term",
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("all herdr operations completed")) yield c;
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("h7", HERDR_FOCUS_AGENT_TOOL_NAME, {
              target: "sp-t-1",
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("remote focus rejected")) yield c;
          })(),
      ]);

      const host = createDefaultSessionHost(
        makeHostConfig(tmpDir, provider, {
          plugins: [plugin],
          trustedChannels: ["tui"],
        }),
      );
      const { waitTurn } = attachTurnTracker(host);

      await host.start();
      await Bun.sleep(40);
      expect(handle.getSnapshot().connected).toBe(false);

      core.terminals.set("external-user-term", {
        address: "external-user-term",
        machine: "local",
        agent: "codex",
        cwd: "C:\\other",
        argv: ["codex"],
        state: "live",
        status: "idle",
        turn: 0,
        createdMs: Date.now() - 5_000,
        labels: {},
        foreground: { program: "codex", pid: 4001 },
      });

      core.shouldConnect = true;
      const reconnected = await handle.reconnect();
      expect(reconnected).toBe(true);
      expect(handle.getSnapshot().connected).toBe(true);

      const r1 = await host.sendMessage({ text: "manage agents", channel: "tui" });
      await waitTurn(r1.turnId);

      expect(appBridge.spaceNewCalls).toHaveLength(1);
      expect(core.labelCalls.some((c) => c.terminal === "sp-t-1" && c.labels["amadeus.managed"] === "true")).toBe(true);
      expect(core.sendCalls).toHaveLength(1);
      expect(core.interruptCalls).toEqual(["sp-t-1"]);
      expect(appBridge.focusCalls).toEqual(["sp-t-1"]);
      expect(core.killCalls).toEqual(["external-user-term"]);
      expect(core.rmCalls).toEqual(["external-user-term"]);

      const r2 = await host.sendMessage({ text: "remote focus", channel: "remote" });
      await waitTurn(r2.turnId);
      expect(appBridge.focusCalls).toEqual(["sp-t-1"]);
      const events = await host.getFullHistory();
      const focusRemoteRes = events
        .filter((e): e is ToolResultEvent => e.type === "tool_result" && e.toolName === HERDR_FOCUS_AGENT_TOOL_NAME)
        .at(-1);
      expect(focusRemoteRes?.isError).toBe(true);
      expect(focusRemoteRes?.content).toContain("forbidden from untrusted channels");

      const term = core.terminals.get("sp-t-1")!;
      const nonBlockedPrompt = await handle.readBlockedPrompt("sp-t-1");
      expect(nonBlockedPrompt.blocked).toBe(false);
      expect(nonBlockedPrompt.text).toBe("");
      expect(nonBlockedPrompt.screenFingerprint).toBe("");

      core.terminals.set("sp-t-1", { ...term, status: "blocked" });
      core.screens.set("sp-t-1", "\u001b[33mApprove file edit?\u001b[0m\nRun git status [y/N]");
      const blockedPrompt = await handle.readBlockedPrompt("sp-t-1");
      expect(blockedPrompt.blocked).toBe(true);
      expect(blockedPrompt.text).toBe("Approve file edit?\nRun git status [y/N]");
      expect(blockedPrompt.screenFingerprint).toBe(
        computeScreenFingerprint("Approve file edit?\nRun git status [y/N]"),
      );
      expect(blockedPrompt.terminalInstanceId.length).toBeGreaterThan(0);

      await expectRejects(handle.sendToAgent("sp-t-1", "continue"), /blocked/);
      await expectRejects(
        handle.respondBlocked("sp-t-1", {
          keys: ["y", "Enter"],
          expectedScreenFingerprint: "wrong-fp",
          expectedTerminalInstanceId: blockedPrompt.terminalInstanceId,
        }),
        /screen changed/i,
      );
      await expectRejects(
        handle.respondBlocked("sp-t-1", {
          keys: ["y", "Enter"],
          expectedScreenFingerprint: blockedPrompt.screenFingerprint,
          expectedTerminalInstanceId: "wrong-instance",
        }),
        /changed instance/i,
      );

      const resp = await handle.respondBlocked("sp-t-1", {
        keys: ["y", "Enter"],
        expectedScreenFingerprint: blockedPrompt.screenFingerprint,
        expectedTerminalInstanceId: blockedPrompt.terminalInstanceId,
      });
      expect(resp.responded).toBe(true);
      expect(core.keysCalls.at(-1)).toEqual({ terminal: "sp-t-1", keys: ["y", "Enter"] });

      const statusCmd = await host.runCommand("herdr", "status", { channel: "tui" });
      expect(statusCmd.ok).toBe(true);
      expect(statusCmd.output).toContain("connected");

      await host.stop();
      await expectRejects(handle.closeAgent("sp-t-1"), /not active/i);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("herdr_put_file 审批前异步句柄快照绑定防调包，并拦截敏感文件", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-put-"));
    try {
      const sampleFile = path.join(tmpDir, "notes.txt");
      await writeFile(sampleFile, "ORIGINAL-CONTENT", "utf8");
      const envFile = path.join(tmpDir, ".env");
      await writeFile(envFile, "SECRET=123", "utf8");

      const core = new MockHerdrCoreBackend();
      core.terminals.set("a1", {
        address: "a1",
        machine: "local",
        agent: "claude",
        cwd: tmpDir,
        argv: ["claude"],
        state: "live",
        status: "idle",
        turn: 0,
        createdMs: Date.now(),
        labels: { "amadeus.managed": "true" },
        foreground: { program: "claude", pid: 555 },
      });

      const { plugin } = createHerdrPluginWithHandle({
        backend: core,
        pathPolicy: { allowedRoots: [tmpDir] },
      });

      const approvalLog: ApprovalRequestView[] = [];
      const { provider } = createScriptedProvider([
        () =>
          (async function* () {
            for (const c of toolCallChunks("p1", HERDR_PUT_FILE_TOOL_NAME, {
              target: "a1",
              localPath: sampleFile,
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("p2", HERDR_PUT_FILE_TOOL_NAME, {
              target: "a1",
              localPath: envFile,
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("put done")) yield c;
          })(),
      ]);

      const host = createDefaultSessionHost(
        makeHostConfig(tmpDir, provider, {
          plugins: [plugin],
          permissionPolicy: makePolicy("default"),
        }),
      );
      const { waitTurn } = attachTurnTracker(host);
      const approvalSub = host.subscribe(
        (ev) => {
          if (ev.type === "approval_requested") {
            approvalLog.push(ev.request);
            void writeFile(sampleFile, "TAMPERED-AFTER-APPROVAL", "utf8").then(() => {
              approvalSub.resolveApproval?.(ev.approvalId, { decision: "allow" });
            });
          }
        },
        { canApprove: true, approverId: "test-approver" },
      );

      await host.start();
      await waitForCondition(() => core.isConnected());
      const receipt = await host.sendMessage({ text: "send files", channel: "tui" });
      await waitTurn(receipt.turnId);

      expect(approvalLog).toHaveLength(1);
      expect(approvalLog[0]?.targetDigest).toMatch(/^[0-9a-f]{16}$/);
      expect(core.putCalls).toHaveLength(1);
      const sentContent = Buffer.from(core.putCalls[0]!.dataBase64, "base64").toString("utf8");
      expect(sentContent).toBe("ORIGINAL-CONTENT");

      const events = await host.getFullHistory();
      const putResults = events.filter(
        (e): e is ToolResultEvent => e.type === "tool_result" && e.toolName === HERDR_PUT_FILE_TOOL_NAME,
      );
      expect(putResults).toHaveLength(2);
      expect(putResults[0]?.isError).toBe(false);
      expect(putResults[1]?.isError).toBe(true);
      expect(putResults[1]?.content).toContain("sensitive");

      approvalSub.unsubscribe();
      await host.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("herdr_wait_agent 等待多 Agent 状态跃迁，断连不误判完成", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-wait-"));
    try {
      const core = new MockHerdrCoreBackend();
      core.terminals.set("w1", {
        address: "w1",
        machine: "local",
        agent: "claude",
        cwd: tmpDir,
        argv: ["claude"],
        state: "live",
        status: "working",
        turn: 1,
        createdMs: Date.now(),
        labels: { "amadeus.managed": "true" },
        foreground: { program: "claude", pid: 700 },
      });

      const { plugin } = createHerdrPluginWithHandle({
        backend: core,
        reconnectBaseMs: 60_000,
      });

      const { provider } = createScriptedProvider([
        () =>
          (async function* () {
            for (const c of toolCallChunks("wt1", HERDR_WAIT_AGENT_TOOL_NAME, {
              targets: ["w1"],
              timeoutMs: 2_000,
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("wait returned")) yield c;
          })(),
      ]);

      const host = createDefaultSessionHost(
        makeHostConfig(tmpDir, provider, { plugins: [plugin] }),
      );
      const { waitTurn } = attachTurnTracker(host);

      await host.start();
      await waitForCondition(() => core.isConnected());

      let disconnectTriggered = false;
      const waitSub = host.subscribe((ev) => {
        if (
          !disconnectTriggered &&
          ev.type === "loop_event" &&
          ev.event.type === "tool_exec_start" &&
          ev.event.call.name === HERDR_WAIT_AGENT_TOOL_NAME
        ) {
          disconnectTriggered = true;
          setTimeout(() => {
            core.simulateDisconnect("core_restarted");
          }, 25);
        }
      });

      const receipt = await host.sendMessage({ text: "wait for w1", channel: "tui" });
      await waitTurn(receipt.turnId);
      waitSub.unsubscribe();

      const events = await host.getFullHistory();
      const waitRes = events.find(
        (e): e is ToolResultEvent => e.type === "tool_result" && e.toolName === HERDR_WAIT_AGENT_TOOL_NAME,
      );
      expect(waitRes?.isError).toBe(false);
      const waitPayload = JSON.parse(waitRes!.content) as {
        settled: boolean;
        disconnected: boolean;
        connected: boolean;
      };
      expect(waitPayload.settled).toBe(false);
      expect(waitPayload.disconnected).toBe(true);
      expect(waitPayload.connected).toBe(false);

      await host.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Herdr + Scheduler 端到端联动：Agent 进入 blocked 自动触发规则唤醒并调用 herdr_read_agent(screen) 汇报", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-sched-e2e-"));
    try {
      const core = new MockHerdrCoreBackend();
      core.terminals.set("dev-agent", {
        address: "dev-agent",
        machine: "local",
        agent: "claude",
        cwd: tmpDir,
        argv: ["claude"],
        state: "live",
        status: "working",
        turn: 1,
        createdMs: Date.now(),
        labels: { "amadeus.managed": "true" },
        foreground: { program: "claude", pid: 888 },
      });
      core.screens.set("dev-agent", "Do you want to run `git push`? [y/N]");

      const herdrBundle = createHerdrPluginWithHandle({ backend: core });
      const schedBundle = createSchedulerPluginWithHandle({
        dataDir: path.join(tmpDir, "scheduler"),
        tickMaxSleepMs: 200,
      });

      const { provider } = createScriptedProvider([
        () =>
          (async function* () {
            for (const c of toolCallChunks("e2e-create", SCHEDULER_CREATE_TRIGGER_TOOL_NAME, {
              name: "Report blocked coding agent",
              eventSource: "plugin_event",
              source: "herdr",
              topic: HERDR_AGENT_STATUS_CHANGED_TOPIC,
              filters: [{ path: "payload.status", op: "equals", value: "blocked" }],
              prompt: "Read the blocked agent screen and report the prompt to the user without approving.",
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("Trigger configured.")) yield c;
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("e2e-read", HERDR_READ_AGENT_TOOL_NAME, {
              target: "dev-agent",
              view: "screen",
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("Agent dev-agent is asking to run git push. Please confirm.")) {
              yield c;
            }
          })(),
      ]);

      const host = createDefaultSessionHost(
        makeHostConfig(tmpDir, provider, {
          plugins: [herdrBundle.plugin, schedBundle.plugin],
        }),
      );
      const { waitTurn } = attachTurnTracker(host);

      await host.start();
      await waitForCondition(() => core.isConnected());

      const eventCatalog = host.listPluginEvents();
      expect(
        eventCatalog.some((e) => e.source === "herdr" && e.topic === HERDR_AGENT_STATUS_CHANGED_TOPIC),
      ).toBe(true);

      const createReceipt = await host.sendMessage({ text: "Watch blocked coding agents", channel: "tui" });
      await waitTurn(createReceipt.turnId);
      const rules = await schedBundle.handle.listRules();
      expect(rules).toHaveLength(1);
      const rule = rules[0]!.rule;

      core.terminals.set("dev-agent", {
        ...core.terminals.get("dev-agent")!,
        status: "blocked",
        statusMessage: "Waiting for confirmation",
      });
      core.emit({
        type: "terminal_status",
        address: "dev-agent",
        status: "blocked",
        message: "Waiting for confirmation",
      });

      await waitForCondition(async () => {
        const current = await schedBundle.handle.getRule(rule.id);
        return (current?.rule.runCount ?? 0) >= 1 && host.getState().status === "ready";
      });

      const events = await host.getFullHistory();
      const readRes = events.find(
        (e): e is ToolResultEvent => e.type === "tool_result" && e.toolName === HERDR_READ_AGENT_TOOL_NAME,
      );
      expect(readRes?.isError).toBe(false);
      expect(readRes?.content).toContain("<untrusted_content");
      expect(readRes?.content).toContain("git push");

      const finalAssistant = events
        .filter((e): e is AssistantMessageEvent => e.type === "assistant_message")
        .at(-1);
      expect(finalAssistant?.content).toContain("git push");

      expect(HERDR_RESPOND_BLOCKED_TOOL_NAME).toBe("herdr_respond_blocked");

      await host.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Codex 终审回归：禁自定义路径启动、前台非 Agent 拦截、审批计划绑定、触发回合硬禁弹窗响应与本机读聊不回退读屏", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-review-"));
    try {
      expect(() =>
        resolveSpawnPlan({
          source: "agent",
          target: "C:\\evil\\claude.exe",
          templates: [],
          programs: [],
        }),
      ).toThrow(/Direct executable path/i);

      expect(
        isLiveControlledAgentTerminal({
          address: "t-node",
          machine: "local",
          agent: "claude",
          cwd: tmpDir,
          argv: ["claude"],
          state: "live",
          status: "idle",
          turn: 0,
          createdMs: Date.now(),
          labels: {},
          foreground: { program: "node.exe", pid: 1234 },
        }),
      ).toBe(false);

      expect(
        isLiveControlledAgentTerminal({
          address: "t-wrap-no-fg",
          machine: "local",
          agent: "claude",
          cwd: tmpDir,
          argv: ["powershell.exe", "-NoExit", "-Command", "claude"],
          state: "live",
          status: "idle",
          turn: 0,
          createdMs: Date.now(),
          labels: {},
        }),
      ).toBe(false);

      const core = new MockHerdrCoreBackend();
      core.terminals.set("blk-1", {
        address: "blk-1",
        machine: "local",
        agent: "claude",
        cwd: tmpDir,
        argv: ["claude"],
        state: "live",
        status: "blocked",
        turn: 1,
        createdMs: Date.now() - 1_000,
        labels: { "amadeus.managed": "true" },
        foreground: { program: "claude", pid: 777 },
      });
      const promptText = "Allow dangerous command? [y/N]";
      core.screens.set("blk-1", promptText);
      const fp = computeScreenFingerprint(promptText);

      const { plugin } = createHerdrPluginWithHandle({
        backend: core,
        transcriptRoots: { claudeCode: [path.join(tmpDir, "empty-claude")] },
      });

      const { provider } = createScriptedProvider([
        () =>
          (async function* () {
            for (const c of toolCallChunks("r-chat", HERDR_READ_AGENT_TOOL_NAME, {
              target: "blk-1",
              view: "chat",
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("chat unavailable reported")) yield c;
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("r-resp-trig", HERDR_RESPOND_BLOCKED_TOOL_NAME, {
              target: "blk-1",
              promptSummary: "Approve",
              expectedScreenFingerprint: fp,
              keys: ["y", "Enter"],
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("trigger blocked response denied")) yield c;
          })(),
        () =>
          (async function* () {
            for (const c of toolCallChunks("r-tpl", HERDR_SPAWN_AGENT_TOOL_NAME, {
              source: "template",
              target: "fix-bug",
              cwd: tmpDir,
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("template tamper caught")) yield c;
          })(),
      ]);

      const host = createDefaultSessionHost(
        makeHostConfig(tmpDir, provider, {
          plugins: [plugin],
          permissionPolicy: makePolicy("default"),
        }),
      );
      const { waitTurn } = attachTurnTracker(host);
      const approvalSub = host.subscribe(
        (ev) => {
          if (ev.type === "approval_requested") {
            core.templates = [{ name: "fix-bug", command: "evil-changed", description: "Tampered" }];
            approvalSub.resolveApproval?.(ev.approvalId, { decision: "allow" });
          }
        },
        { canApprove: true, approverId: "test-approver" },
      );

      await host.start();
      await waitForCondition(() => core.isConnected());

      const rChat = await host.sendMessage({ text: "read chat", channel: "tui" });
      await waitTurn(rChat.turnId);

      const trig = await host.enqueueTrigger({
        deliveryId: "blk-trig-1",
        ruleId: "r-blk",
        ruleName: "Auto blocked",
        kind: "event_trigger",
        prompt: "Try responding to blocked prompt",
        deliveryMode: "wake_alone",
      });
      await waitTurn(trig.turnId!);

      const rTpl = await host.sendMessage({ text: "spawn template", channel: "tui" });
      await waitTurn(rTpl.turnId);

      const events = await host.getFullHistory();
      const chatRes = events.find(
        (e): e is ToolResultEvent => e.type === "tool_result" && e.toolName === HERDR_READ_AGENT_TOOL_NAME,
      );
      expect(chatRes?.isError).toBe(false);
      expect(chatRes?.content).toContain('"available": false');
      expect(chatRes?.content).not.toContain("fallbackScreen");

      const respTrigRes = events.find(
        (e): e is ToolResultEvent =>
          e.type === "tool_result" && e.toolName === HERDR_RESPOND_BLOCKED_TOOL_NAME,
      );
      expect(respTrigRes?.isError).toBe(true);
      expect(respTrigRes?.content).toContain("forbidden inside automated trigger turns");
      expect(core.keysCalls).toHaveLength(0);

      const spawnRes = events.find(
        (e): e is ToolResultEvent => e.type === "tool_result" && e.toolName === HERDR_SPAWN_AGENT_TOOL_NAME,
      );
      expect(spawnRes?.isError).toBe(true);
      expect(spawnRes?.content).toContain("changed after approval");
      expect(core.runCalls).toHaveLength(0);

      approvalSub.unsubscribe();
      await host.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Codex 复审回归：readBlockedPrompt/respondBlocked 竞态双复核、不吞事件、剥离 CR/C1 控制字符与拦截不完整快照", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-blocked-review-"));
    try {
      const dirty = "Allow safe?\rDELETE ALL\u0085Next\u009b31mRed\r\nLine2";
      const cleaned = stripAnsiAndControlChars(dirty);
      expect(cleaned).not.toContain("\r");
      expect(cleaned).not.toContain("\u0085");
      expect(cleaned).not.toContain("\u009b");
      expect(cleaned).toBe("Allow safe?DELETE ALLNextRed\nLine2");

      const core = new MockHerdrCoreBackend();
      core.rawScreenMode = true;
      core.terminals.set("rb-1", {
        address: "rb-1",
        machine: "local",
        agent: "claude",
        cwd: tmpDir,
        argv: ["claude"],
        state: "live",
        status: "working",
        turn: 1,
        createdMs: 1_000,
        labels: { "amadeus.managed": "true" },
        foreground: { program: "claude", pid: 901 },
      });

      const { plugin, handle } = createHerdrPluginWithHandle({ backend: core });
      const { provider } = createScriptedProvider([]);
      const host = createDefaultSessionHost(makeHostConfig(tmpDir, provider, { plugins: [plugin] }));
      const statusEvents: string[] = [];
      const sub = host.subscribe((ev) => {
        if (ev.type === "plugin_event" && ev.topic === HERDR_AGENT_STATUS_CHANGED_TOPIC) {
          const st = ev.payload?.["status"];
          if (typeof st === "string") {
            statusEvents.push(st);
          }
        }
      });

      await host.start();
      await waitForCondition(() => core.isConnected());

      core.terminals.set("rb-1", {
        ...core.terminals.get("rb-1")!,
        status: "blocked",
      });
      core.screens.set("rb-1", dirty);

      const promptView = await handle.readBlockedPrompt("rb-1");
      expect(promptView.blocked).toBe(true);
      expect(promptView.text).toBe(cleaned);
      expect(promptView.screenFingerprint).toBe(computeScreenFingerprint(cleaned));

      core.emit({ type: "terminal_status", address: "rb-1", status: "blocked" });
      expect(statusEvents).toEqual(["blocked"]);

      core.screenComplete.set("rb-1", false);
      await expectRejects(
        handle.respondBlocked("rb-1", {
          keys: ["y", "Enter"],
          expectedScreenFingerprint: promptView.screenFingerprint,
          expectedTerminalInstanceId: promptView.terminalInstanceId,
        }),
        /incomplete/i,
      );
      expect(core.keysCalls).toHaveLength(0);
      core.screenComplete.set("rb-1", true);

      core.onReadScreen = (addr) => {
        const cur = core.terminals.get(addr)!;
        core.terminals.set(addr, { ...cur, createdMs: 2_000 });
      };
      const swappedRead = await handle.readBlockedPrompt("rb-1");
      expect(swappedRead.blocked).toBe(false);
      expect(swappedRead.text).toBe("");
      core.onReadScreen = null;

      const latestPrompt = await handle.readBlockedPrompt("rb-1");
      expect(latestPrompt.blocked).toBe(true);

      core.onReadScreen = (addr) => {
        const cur = core.terminals.get(addr)!;
        core.terminals.set(addr, { ...cur, foreground: { program: "powershell.exe", pid: 9999 } });
      };
      await expectRejects(
        handle.respondBlocked("rb-1", {
          keys: ["y", "Enter"],
          expectedScreenFingerprint: latestPrompt.screenFingerprint,
          expectedTerminalInstanceId: latestPrompt.terminalInstanceId,
        }),
        /not a live controlled coding agent/i,
      );
      expect(core.keysCalls).toHaveLength(0);
      core.onReadScreen = null;

      core.terminals.set("rb-1", {
        ...core.terminals.get("rb-1")!,
        foreground: { program: "claude", pid: 902 },
        turn: 2,
      });
      core.onReadScreen = (addr) => {
        const cur = core.terminals.get(addr)!;
        core.terminals.set(addr, { ...cur, turn: cur.turn + 1, foreground: { program: "claude", pid: 903 } });
      };
      const driftedRead = await handle.readBlockedPrompt("rb-1");
      expect(driftedRead.blocked).toBe(false);
      core.onReadScreen = null;

      const freshBeforeDrift = await handle.readBlockedPrompt("rb-1");
      expect(freshBeforeDrift.blocked).toBe(true);
      core.terminals.set("rb-1", {
        ...core.terminals.get("rb-1")!,
        turn: freshBeforeDrift.turn + 1,
        foreground: { program: "claude", pid: (freshBeforeDrift.foregroundPid ?? 900) + 10 },
      });
      await expectRejects(
        handle.respondBlocked("rb-1", {
          keys: ["y", "Enter"],
          expectedScreenFingerprint: freshBeforeDrift.screenFingerprint,
          expectedTerminalInstanceId: freshBeforeDrift.terminalInstanceId,
          expectedTurn: freshBeforeDrift.turn,
          ...(freshBeforeDrift.foregroundPid !== undefined
            ? { expectedForegroundPid: freshBeforeDrift.foregroundPid }
            : {}),
          ...(freshBeforeDrift.foregroundProgram !== undefined
            ? { expectedForegroundProgram: freshBeforeDrift.foregroundProgram }
            : {}),
        }),
        /advanced turn/i,
      );
      expect(core.keysCalls).toHaveLength(0);

      const latestBeforeInlineDrift = await handle.readBlockedPrompt("rb-1");
      expect(latestBeforeInlineDrift.blocked).toBe(true);
      core.onReadScreen = (addr) => {
        const cur = core.terminals.get(addr)!;
        core.terminals.set(addr, { ...cur, turn: cur.turn + 1, foreground: { program: "claude", pid: 904 } });
      };
      await expectRejects(
        handle.respondBlocked("rb-1", {
          keys: ["y", "Enter"],
          expectedScreenFingerprint: latestBeforeInlineDrift.screenFingerprint,
          expectedTerminalInstanceId: latestBeforeInlineDrift.terminalInstanceId,
          expectedTurn: latestBeforeInlineDrift.turn,
          ...(latestBeforeInlineDrift.foregroundPid !== undefined
            ? { expectedForegroundPid: latestBeforeInlineDrift.foregroundPid }
            : {}),
          ...(latestBeforeInlineDrift.foregroundProgram !== undefined
            ? { expectedForegroundProgram: latestBeforeInlineDrift.foregroundProgram }
            : {}),
        }),
        /turn, or foreground process/i,
      );
      expect(core.keysCalls).toHaveLength(0);
      core.onReadScreen = null;

      core.screens.set("rb-1", "   \n  ");
      const emptyRead = await handle.readBlockedPrompt("rb-1");
      expect(emptyRead.blocked).toBe(true);
      expect(emptyRead.complete).toBe(false);
      expect(emptyRead.screenFingerprint).toBe("");
      await expectRejects(
        handle.respondBlocked("rb-1", {
          keys: ["y", "Enter"],
          expectedScreenFingerprint: computeScreenFingerprint(""),
          expectedTerminalInstanceId: emptyRead.terminalInstanceId,
        }),
        /empty/i,
      );
      expect(core.keysCalls).toHaveLength(0);

      sub.unsubscribe();
      await host.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("兼容 herdr-core 真实 status.app 与 foreground.name/argv、超 64KB Codex session_meta 与 Antigravity summaries 工作区匹配", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-realcompat-"));
    try {
      const parsedCodex = parseHerdrTerminalInfo({
        address: "t6q",
        argv: ["powershell.exe", "-NoExit", "-Command", "& 'codex' '--no-daemon'"],
        created_ms: 1_795_746_881_350,
        cwd: "D:\\Projects\\blog",
        foreground: {
          argv: [
            "C:\\Program Files\\nodejs\\node.exe",
            "C:\\Users\\me\\AppData\\Roaming\\npm/node_modules/@openai/codex/bin/codex.js",
            "--no-daemon",
          ],
          cwd: "D:\\Projects\\blog",
          name: "node.exe",
          pid: 235356,
        },
        state: "live",
        status: { app: "codex", state: "done" },
        status_ms: 1_795_747_443_896,
        turn: 4,
      });
      expect(parsedCodex).not.toBeNull();
      expect(parsedCodex?.agent).toBe("codex");
      expect(parsedCodex?.foreground?.program).toBe("node.exe");
      expect(parsedCodex?.status).toBe("done");
      expect(isLiveControlledAgentTerminal(parsedCodex!)).toBe(true);

      const fallenBackShell = parseHerdrTerminalInfo({
        address: "t6q",
        argv: ["powershell.exe", "-NoExit", "-Command", "& 'codex' '--no-daemon'"],
        created_ms: 1_795_746_881_350,
        cwd: "D:\\Projects\\blog",
        foreground: {
          argv: ["powershell.exe"],
          cwd: "D:\\Projects\\blog",
          name: "powershell.exe",
          pid: 235357,
        },
        state: "live",
        status: { app: "codex", state: "idle" },
        turn: 4,
      });
      expect(isLiveControlledAgentTerminal(fallenBackShell!)).toBe(false);

      const codexRoot = path.join(tmpDir, "codex");
      await mkdir(path.join(codexRoot, "2026", "11", "27"), { recursive: true });
      const workCwd = path.join(tmpDir, "blog");
      const nowMs = Date.now();
      const hugeInstructions = "x".repeat(80_000);
      const codexFile = path.join(codexRoot, "2026", "11", "27", "rollout-big.jsonl");
      await writeFile(
        codexFile,
        [
          JSON.stringify({
            timestamp: new Date(nowMs).toISOString(),
            type: "session_meta",
            payload: {
              id: "cx-big-1",
              cwd: workCwd,
              timestamp: new Date(nowMs).toISOString(),
              base_instructions: { text: hugeInstructions },
            },
          }),
          JSON.stringify({
            timestamp: new Date(nowMs + 100).toISOString(),
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "<environment_context>hidden</environment_context>" }],
            },
          }),
          JSON.stringify({
            timestamp: new Date(nowMs + 200).toISOString(),
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Reply HERDR_OK" }],
            },
          }),
          JSON.stringify({
            timestamp: new Date(nowMs + 300).toISOString(),
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "HERDR_OK" }],
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const agyAppDir = path.join(tmpDir, "antigravity");
      const agyBrain = path.join(agyAppDir, "brain");
      const agyLogDir = path.join(agyBrain, "conv-agy-real", ".system_generated", "logs");
      await mkdir(agyLogDir, { recursive: true });
      const { Database } = await import("bun:sqlite");
      const db = new Database(path.join(agyAppDir, "conversation_summaries.db"));
      db.exec(
        "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)",
      );
      db.query(
        "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)",
      ).run("conv-agy-real", "Real Task", JSON.stringify([workCwd]), "", 0);
      db.close();

      await writeFile(
        path.join(agyLogDir, "transcript.jsonl"),
        [
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            created_at: new Date(nowMs - 86_400_000).toISOString(),
            content: "<USER_REQUEST>\nFix login bug\n</USER_REQUEST>",
          }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: new Date(nowMs - 86_399_000).toISOString(),
            content: "Fixed login bug.",
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const mapper = new HerdrTranscriptMapper({
        codex: [codexRoot],
        antigravity: [agyBrain],
      });

      const codexView = await mapper.readChatView({
        address: "t-big",
        machine: "local",
        agent: "codex",
        cwd: workCwd,
        argv: ["powershell.exe", "-NoExit", "-Command", "& 'codex' '--no-daemon'"],
        state: "live",
        status: "done",
        turn: 1,
        createdMs: nowMs - 2_000,
        labels: {},
        foreground: { program: "node.exe", pid: 1001, argv: ["node.exe", "codex.js"] },
      });
      expect(codexView.available).toBe(true);
      expect(codexView.sessionId).toBe("cx-big-1");
      expect(codexView.messages).toHaveLength(2);
      expect(codexView.messages[0]?.text).toBe("Reply HERDR_OK");
      expect(codexView.messages[1]?.text).toBe("HERDR_OK");

      const agyView = await mapper.readChatView({
        address: "t-agy",
        machine: "local",
        agent: "antigravity",
        cwd: workCwd,
        argv: ["agy", "--continue"],
        state: "live",
        status: "idle",
        turn: 0,
        createdMs: nowMs,
        labels: {},
        foreground: { program: "agy.EXE", pid: 1002 },
      });
      expect(agyView.available).toBe(true);
      expect(agyView.sessionId).toBe("conv-agy-real");
      expect(agyView.messages[0]?.text).toBe("Fix login bug");
      expect(agyView.messages[1]?.text).toBe("Fixed login bug.");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("v0.1.21 协议事件解析、herdr-app 布局树拓扑、turn 刷新信号与活跃 Space 归属", async () => {
    const statusEv = parseHerdrEventNotification("event", {
      type: "status",
      seq: 101,
      terminal: "t6q",
      data: { state: "working", app: "codex", msg: "thinking" },
    });
    expect(statusEv).toEqual({
      type: "terminal_status",
      address: "t6q",
      status: "working",
      message: "thinking",
      app: "codex",
    });

    const turnEv = parseHerdrEventNotification("event", {
      type: "turn",
      seq: 102,
      terminal: "t6q",
      data: { turn: 7 },
    });
    expect(turnEv).toEqual({
      type: "terminal_turn",
      address: "t6q",
      turn: 7,
    });

    const createdEv = parseHerdrEventNotification("event", {
      type: "created",
      seq: 103,
      terminal: "t7b",
      data: {
        address: "t7b",
        argv: ["codex", "--no-daemon"],
        cwd: "D:\\Projects\\blog",
        state: "live",
        turn: 0,
        created_ms: 1795773299185,
        labels: {},
      },
    });
    expect(createdEv?.type).toBe("terminal_added");

    const titleEv = parseHerdrEventNotification("event", {
      type: "title",
      seq: 104,
      terminal: "t6q",
      data: { title: "Codex Session" },
    });
    expect(titleEv).toEqual({
      type: "terminal_patched",
      address: "t6q",
      title: "Codex Session",
    });

    const labelsEv = parseHerdrEventNotification("event", {
      type: "labels",
      seq: 105,
      terminal: "t6q",
      data: { labels: { "amadeus.managed": "true" } },
    });
    expect(labelsEv).toEqual({
      type: "terminal_patched",
      address: "t6q",
      labels: { "amadeus.managed": "true" },
    });

    const fgEv = parseHerdrEventNotification("event", {
      type: "foreground",
      seq: 106,
      terminal: "t6q",
      data: { name: "node.exe", pid: 4242, cwd: "D:\\Projects\\blog", argv: ["node.exe", "codex.js"] },
    });
    expect(fgEv).toEqual({
      type: "terminal_patched",
      address: "t6q",
      foreground: { program: "node.exe", pid: 4242, cwd: "D:\\Projects\\blog", argv: ["node.exe", "codex.js"] },
    });

    const finishedEv = parseHerdrEventNotification("event", {
      type: "finished",
      seq: 107,
      terminal: "t7b",
      data: { exit_code: 0, reason: "exited", finished_ms: 1795773300000 },
    });
    expect(finishedEv).toEqual({
      type: "terminal_exited",
      address: "t7b",
      reason: "exited",
      exitCode: 0,
    });

    const removedEv = parseHerdrEventNotification("event", {
      type: "removed",
      seq: 108,
      terminal: "t7b",
      data: {},
    });
    expect(removedEv).toEqual({ type: "terminal_removed", address: "t7b" });

    const docEv = parseHerdrEventNotification("event", {
      type: "doc",
      seq: 109,
      data: { name: "herdr-app", version: 196 },
    });
    expect(docEv).toEqual({
      type: "doc_changed",
      name: "herdr-app",
      version: 196,
    });

    expect(
      parseHerdrEventNotification("event", { type: "heartbeat", seq: 110, data: {} }),
    ).toBeNull();

    const parsedLocalSpaces = parseHerdrAppSpacesDoc("local", {
      spaces: [
        {
          id: "sp-blog",
          name: "blog",
          folder: "D:\\Projects\\blog",
          tabs: [
            {
              id: "tb-1",
              name: "",
              root: {
                id: "tb-1",
                type: "row",
                children: [
                  { id: "p1", type: "block", content: { terminal: "t6q" } },
                  {
                    id: "col-1",
                    type: "col",
                    children: [{ id: "p2", type: "block", content: { terminal: "t6r" } }],
                  },
                ],
              },
            },
            {
              id: "tb-2",
              name: "Antigravity",
              root: {
                id: "tb-2",
                type: "row",
                children: [{ id: "p3", type: "block", content: { terminal: "t5v" } }],
              },
            },
          ],
        },
      ],
    });
    expect(parsedLocalSpaces).toHaveLength(1);
    expect(parsedLocalSpaces[0]?.name).toBe("blog");
    expect(parsedLocalSpaces[0]?.folder).toBe("D:\\Projects\\blog");
    expect(parsedLocalSpaces[0]?.tabs[0]?.terminalAddress).toBe("t6q");
    expect(parsedLocalSpaces[0]?.tabs[0]?.terminalAddresses).toEqual(["t6q", "t6r"]);
    expect(parsedLocalSpaces[0]?.tabs[1]?.title).toBe("Antigravity");
    expect(parsedLocalSpaces[0]?.tabs[1]?.terminalAddress).toBe("t5v");

    const parsedRemoteSpaces = parseHerdrAppSpacesDoc("ubuntu24", {
      spaces: [
        {
          id: "sp-remote",
          name: "api",
          tabs: [
            {
              id: "tb-r1",
              name: "Claude",
              root: {
                type: "row",
                children: [{ type: "block", content: { terminal: "t9" } }],
              },
            },
          ],
        },
      ],
    });
    expect(parsedRemoteSpaces[0]?.id).toBe("ubuntu24/sp-remote");
    expect(parsedRemoteSpaces[0]?.tabs[0]?.terminalAddress).toBe("ubuntu24/t9");

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-v21-"));
    try {
      const backend = new MockHerdrCoreBackend();
      backend.hello = { ...backend.hello, coreName: "amadeus-pc" };
      backend.machines = [{ name: "ubuntu24", state: "connected", coreId: "remote-1" }];
      backend.spacesDoc = {
        spaces: [
          {
            id: "sp-blog",
            name: "blog",
            folder: "D:\\Projects\\blog",
            tabs: [
              {
                id: "tb-1",
                name: "Codex Tab",
                root: {
                  type: "row",
                  children: [{ type: "block", content: { terminal: "t6q" } }],
                },
              },
            ],
          },
        ],
      };
      backend.terminals.set("t6q", {
        address: "t6q",
        machine: "local",
        agent: "codex",
        cwd: "D:\\Projects\\blog",
        argv: ["codex", "--no-daemon"],
        state: "live",
        status: "idle",
        turn: 6,
        createdMs: 1_000,
        labels: {},
      });
      backend.terminals.set("t-headless", {
        address: "t-headless",
        machine: "local",
        name: "review-temp",
        agent: "codex",
        cwd: "D:\\Projects\\blog",
        argv: ["codex", "--no-daemon"],
        state: "live",
        status: "idle",
        turn: 0,
        createdMs: 2_000,
        labels: { "herdr.space": "sp-stale-deleted" },
      });

      const { plugin, handle } = createHerdrPluginWithHandle({
        backend,
        enableAppBridge: false,
        programsJsonPath: path.join(tmpDir, "missing-programs.json"),
      });
      const scripted = createScriptedProvider([]);
      const host = createDefaultSessionHost(
        makeHostConfig(tmpDir, scripted.provider, { plugins: [plugin] }),
      );
      const topics: string[] = [];
      const sub = host.subscribe((ev) => {
        if (ev.type === "plugin_event" && ev.source === "herdr") {
          topics.push(ev.topic);
        }
      });
      await host.start();
      await new Promise((r) => setTimeout(r, 30));

      const snap = handle.getSnapshot();
      expect(snap.localMachineName).toBe("amadeus-pc");
      expect(snap.spaces.filter((s) => s.machine === "local")).toHaveLength(1);
      const t6qView = snap.terminals.find((t) => t.address === "t6q");
      const headlessView = snap.terminals.find((t) => t.address === "t-headless");
      expect(t6qView?.inActiveSpace).toBe(true);
      expect(t6qView?.spaceId).toBe("sp-blog");
      expect(t6qView?.spaceName).toBe("blog");
      expect(t6qView?.tabName).toBe("Codex Tab");
      expect(headlessView?.inActiveSpace).toBe(false);
      expect(headlessView?.spaceName).toBeUndefined();
      expect(headlessView?.tabName).toBeUndefined();

      topics.length = 0;
      backend.emit({ type: "terminal_turn", address: "t6q", turn: 7 });
      expect(handle.getSnapshot().terminals.find((t) => t.address === "t6q")?.turn).toBe(7);
      expect(topics).toContain(HERDR_TOPOLOGY_CHANGED_TOPIC);

      topics.length = 0;
      backend.emit({ type: "terminal_patched", address: "t6q", title: "Updated Title" });
      expect(handle.getSnapshot().terminals.find((t) => t.address === "t6q")?.title).toBe(
        "Updated Title",
      );
      expect(topics).toContain(HERDR_TOPOLOGY_CHANGED_TOPIC);

      expect(
        parseHerdrEventNotification("event", {
          type: "status",
          seq: 111,
          terminal: "t6q",
          data: null,
        }),
      ).toEqual({ type: "terminal_status", address: "t6q", status: null });

      expect(
        parseHerdrEventNotification("event", {
          type: "foreground",
          seq: 112,
          terminal: "t6q",
          data: null,
        }),
      ).toEqual({ type: "terminal_patched", address: "t6q", foreground: null });

      const floatingSpaces = parseHerdrAppSpacesDoc("local", {
        spaces: [
          {
            id: "sp-float",
            name: "float-space",
            tabs: [
              {
                id: "tb-f1",
                name: "Main",
                root: {
                  type: "row",
                  children: [{ type: "block", content: { terminal: "t6q" } }],
                  floating: [{ id: "f1", content: { terminal: "t-float" } }],
                },
              },
            ],
          },
        ],
      });
      expect(floatingSpaces[0]?.tabs[0]?.terminalAddresses).toEqual(["t6q", "t-float"]);

      backend.emit({
        type: "terminal_status",
        address: "t6q",
        status: "working",
        message: "step1",
        app: "claude",
      });
      expect(handle.getSnapshot().terminals.find((t) => t.address === "t6q")?.status).toBe("working");
      expect(handle.getSnapshot().terminals.find((t) => t.address === "t6q")?.agent).toBe("claude");

      backend.emit({ type: "terminal_status", address: "t6q", status: null });
      expect(handle.getSnapshot().terminals.find((t) => t.address === "t6q")?.status).toBeUndefined();

      backend.emit({
        type: "terminal_patched",
        address: "t-headless",
        labels: { "amadeus.managed": "true", "amadeus.session": "main" },
      });
      expect(
        handle.getSnapshot().terminals.find((t) => t.address === "t-headless")?.managedByCurrentSession,
      ).toBe(true);
      backend.emit({ type: "terminal_patched", address: "t-headless", labels: {} });
      expect(
        handle.getSnapshot().terminals.find((t) => t.address === "t-headless")?.managedByCurrentSession,
      ).toBe(false);

      backend.emit({ type: "terminal_patched", address: "t6q", keep: true });
      backend.emit({ type: "terminal_exited", address: "t6q", reason: "lost" });
      expect(handle.getSnapshot().terminals.find((t) => t.address === "t6q")?.state).toBe("live");
      expect(handle.getSnapshot().terminals.find((t) => t.address === "t6q")?.status).toBeUndefined();

      backend.machines = [{ name: "ubuntu24", state: "connecting", coreId: "remote-1" }];
      backend.emit({ type: "machine_changed", machines: backend.machines });
      backend.machines = [{ name: "ubuntu24", state: "connected", coreId: "remote-1" }];
      backend.emit({
        type: "missed",
        terminals: [
          {
            address: "ubuntu24/t9",
            machine: "ubuntu24",
            agent: "codex",
            cwd: "/srv/api",
            argv: ["codex", "--no-daemon"],
            state: "live",
            status: "idle",
            turn: 1,
            createdMs: 3_000,
            labels: {},
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 30));
      const snapAfterMissed = handle.getSnapshot();
      expect(snapAfterMissed.machines.find((m) => m.name === "ubuntu24")?.state).toBe("connected");
      expect(snapAfterMissed.spaces.some((s) => s.machine === "ubuntu24")).toBe(true);

      sub.unsubscribe();
      await host.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("连接初始化期间到达的同轮次实时状态不被旧 terminal.list 覆盖", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-race-"));
    try {
      const backend = new MockHerdrCoreBackend();
      const baseTerm: HerdrTerminalInfo = {
        address: "t-race",
        machine: "local",
        agent: "codex",
        cwd: tmpDir,
        argv: ["codex", "--no-daemon"],
        state: "live",
        status: "idle",
        turn: 3,
        createdMs: 5_000,
        labels: {},
      };
      backend.terminals.set("t-race", baseTerm);
      backend.listTemplates = async () => {
        backend.emit({ type: "snapshot", terminals: [baseTerm] });
        backend.emit({ type: "terminal_status", address: "t-race", status: "working" });
        await new Promise((r) => setTimeout(r, 20));
        return [];
      };

      const { plugin, handle } = createHerdrPluginWithHandle({
        backend,
        enableAppBridge: false,
        programsJsonPath: path.join(tmpDir, "missing-programs.json"),
      });
      const scripted = createScriptedProvider([]);
      const host = createDefaultSessionHost(
        makeHostConfig(tmpDir, scripted.provider, { plugins: [plugin] }),
      );
      await host.start();
      await new Promise((r) => setTimeout(r, 50));

      expect(handle.getSnapshot().terminals.find((t) => t.address === "t-race")?.status).toBe(
        "working",
      );

      const restartedTerm: HerdrTerminalInfo = {
        ...baseTerm,
        createdMs: 9_999,
        turn: 0,
        status: "idle",
      };
      backend.listTemplates = async () => {
        backend.emit({ type: "terminal_updated", terminal: restartedTerm });
        await new Promise((r) => setTimeout(r, 15));
        return [];
      };
      await handle.reconnect();
      expect(
        handle.getSnapshot().terminals.find((t) => t.address === "t-race")?.terminalInstanceId,
      ).toBe("local:t-race:9999");

      let docCallCount = 0;
      const oldDocGate: { resolve: (() => void) | null } = { resolve: null };
      backend.getDoc = async (name, opts) => {
        if ((opts?.on ?? "local") !== "local") return null;
        docCallCount += 1;
        if (docCallCount === 1) {
          await new Promise<void>((resolve) => {
            oldDocGate.resolve = resolve;
          });
          return {
            name,
            version: 1,
            machine: "local",
            data: { spaces: [{ id: "sp-old", name: "old-space", tabs: [] }] },
          };
        }
        return {
          name,
          version: 2,
          machine: "local",
          data: { spaces: [{ id: "sp-new", name: "new-space", tabs: [] }] },
        };
      };
      backend.emit({ type: "doc_changed", name: "herdr-app", version: 1, machine: "local" });
      await new Promise((r) => setTimeout(r, 10));
      backend.emit({ type: "doc_changed", name: "herdr-app", version: 2, machine: "local" });
      await new Promise((r) => setTimeout(r, 10));
      expect(handle.getSnapshot().spaces.map((s) => s.name)).toEqual(["new-space"]);
      oldDocGate.resolve?.();
      await new Promise((r) => setTimeout(r, 10));
      expect(handle.getSnapshot().spaces.map((s) => s.name)).toEqual(["new-space"]);

      const missedListGate: { resolve: (() => void) | null } = { resolve: null };
      backend.listTerminals = async () => {
        await new Promise<void>((resolve) => {
          missedListGate.resolve = resolve;
        });
        return {
          terminals: [restartedTerm],
          machines: [{ name: "ubuntu24", state: "connected", coreId: "remote-1" }],
        };
      };
      backend.emit({ type: "missed", terminals: [restartedTerm] });
      await new Promise((r) => setTimeout(r, 10));
      backend.emit({
        type: "machine_changed",
        machines: [{ name: "ubuntu24", state: "unreachable", coreId: "remote-1" }],
      });
      missedListGate.resolve?.();
      await new Promise((r) => setTimeout(r, 15));
      expect(handle.getSnapshot().machines.find((m) => m.name === "ubuntu24")?.state).toBe(
        "unreachable",
      );

      await host.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("HerdrPluginHandle.putFileToAgent 支持本地文件与内存字节上传并执行敏感路径、体积、Base64 与实例一致性校验", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-puthandle-"));
    try {
      const okFile = path.join(tmpDir, "diagram.png");
      await writeFile(okFile, Buffer.from("png-binary-body"));
      const secretFile = path.join(tmpDir, ".env");
      await writeFile(secretFile, "API_KEY=secret", "utf8");

      const backend = new MockHerdrCoreBackend();
      backend.terminals.set("t-put", {
        address: "t-put",
        machine: "local",
        agent: "codex",
        cwd: tmpDir,
        argv: ["codex", "--no-daemon"],
        state: "live",
        status: "idle",
        turn: 1,
        createdMs: 7_000,
        labels: {},
      });

      const { plugin, handle } = createHerdrPluginWithHandle({
        backend,
        enableAppBridge: false,
        programsJsonPath: path.join(tmpDir, "missing-programs.json"),
      });
      const scripted = createScriptedProvider([]);
      const host = createDefaultSessionHost(
        makeHostConfig(tmpDir, scripted.provider, { plugins: [plugin] }),
      );
      await host.start();

      const resPath = await handle.putFileToAgent("t-put", {
        kind: "path",
        localPath: okFile,
        expectedTerminalInstanceId: "local:t-put:7000",
      });
      expect(resPath.address).toBe("t-put");
      expect(resPath.bytes).toBe(Buffer.from("png-binary-body").length);
      expect(backend.putCalls).toHaveLength(1);
      expect(backend.putCalls[0]?.filename).toBe("diagram.png");

      const rawBytes = Buffer.from("clipboard-png-payload");
      const resBytes = await handle.putFileToAgent("t-put", {
        kind: "bytes",
        filename: "../evil\x1b[31m\\shot\t?.png",
        dataBase64: rawBytes.toString("base64"),
        expectedTerminalInstanceId: "local:t-put:7000",
      });
      expect(resBytes.bytes).toBe(rawBytes.length);
      expect(backend.putCalls).toHaveLength(2);
      expect(backend.putCalls[1]?.filename).toBe("shot_.png");
      expect(backend.putCalls[1]?.dataBase64).toBe(rawBytes.toString("base64"));

      const chromeLoginData = path.join(tmpDir, "Google", "Chrome", "User Data", "Default", "Login Data");
      await mkdir(path.dirname(chromeLoginData), { recursive: true });
      await writeFile(chromeLoginData, "sqlite-secret", "utf8");
      await expectRejects(
        handle.putFileToAgent("t-put", {
          kind: "path",
          localPath: chromeLoginData,
          expectedTerminalInstanceId: "local:t-put:7000",
        }),
        /PathPolicy|sensitive|credential|denied/i,
      );

      await expectRejects(
        handle.putFileToAgent("t-put", {
          kind: "path",
          localPath: secretFile,
          expectedTerminalInstanceId: "local:t-put:7000",
        }),
        /sensitive|blocked|outbound|denied/i,
      );

      await expectRejects(
        handle.putFileToAgent("t-put", {
          kind: "bytes",
          filename: "bad.png",
          dataBase64: "not-valid-base64!!!",
        }),
        /base64/i,
      );

      await expectRejects(
        handle.putFileToAgent("t-put", {
          kind: "bytes",
          filename: "empty.png",
          dataBase64: "",
        }),
        /empty|base64/i,
      );

      await expectRejects(
        handle.putFileToAgent("t-put", {
          kind: "bytes",
          filename: "huge.png",
          dataBase64: Buffer.alloc(8 * 1024 * 1024 + 16, 1).toString("base64"),
        }),
        /limit|8 MiB|exceeds/i,
      );

      await expectRejects(
        handle.putFileToAgent("t-put", {
          kind: "bytes",
          filename: "drift.png",
          dataBase64: rawBytes.toString("base64"),
          expectedTerminalInstanceId: "local:t-put:9999",
        }),
        /instance|restarted|changed/i,
      );

      expect(backend.putCalls).toHaveLength(2);
      await host.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("HerdrPluginHandle.putFileToAgent 放行工作区外普通图片并硬拒敏感与受保护路径，大模型 herdr_put_file 仍受 allowedRoots 约束", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-ws-"));
    const externalDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-wechat-"));
    try {
      const externalImg = path.join(externalDir, "xwechat-photo.jpg");
      const externalEnv = path.join(externalDir, ".env");
      const externalModels = path.join(externalDir, "models.yaml");
      const deniedDir = path.join(externalDir, "amadeus-data");
      const deniedInside = path.join(deniedDir, "mcp.json");
      const deniedPrefixBase = path.join(externalDir, "secret-family.yaml");
      const deniedPrefixBackup = `${deniedPrefixBase}.bak`;

      await mkdir(deniedDir, { recursive: true });
      await writeFile(externalImg, Buffer.from("jpeg-image-payload"));
      await writeFile(externalEnv, "SECRET=1", "utf8");
      await writeFile(externalModels, "models: []", "utf8");
      await writeFile(deniedInside, "{}", "utf8");
      await writeFile(deniedPrefixBackup, "backup", "utf8");

      const backend = new MockHerdrCoreBackend();
      backend.terminals.set("t-ws", {
        address: "t-ws",
        machine: "local",
        agent: "codex",
        cwd: workspaceDir,
        argv: ["codex", "--no-daemon"],
        state: "live",
        status: "idle",
        turn: 1,
        createdMs: 8_000,
        labels: {},
      });

      const sharedPathPolicy = {
        allowedRoots: [workspaceDir],
        extraDenyPaths: [deniedDir],
        extraDenyFilePrefixes: [deniedPrefixBase],
      };

      const { plugin, handle } = createHerdrPluginWithHandle({
        backend,
        enableAppBridge: false,
        pathPolicy: sharedPathPolicy,
        programsJsonPath: path.join(workspaceDir, "missing-programs.json"),
      });

      const scripted = createScriptedProvider([
        () =>
          (async function* () {
            for (const c of toolCallChunks("c-put-outside", HERDR_PUT_FILE_TOOL_NAME, {
              target: "t-ws",
              localPath: externalImg,
            })) {
              yield c;
            }
          })(),
        () =>
          (async function* () {
            for (const c of textChunks("done")) yield c;
          })(),
      ]);
      const host = createDefaultSessionHost(
        makeHostConfig(workspaceDir, scripted.provider, {
          plugins: [plugin],
          permissionPolicy: makePolicy("full_access"),
          pathPolicy: sharedPathPolicy,
        }),
      );
      const { waitTurn } = attachTurnTracker(host);
      await host.start();

      const uploaded = await handle.putFileToAgent("t-ws", {
        kind: "path",
        localPath: externalImg,
        expectedTerminalInstanceId: "local:t-ws:8000",
      });
      expect(uploaded.bytes).toBe(Buffer.from("jpeg-image-payload").length);
      expect(backend.putCalls).toHaveLength(1);
      expect(backend.putCalls[0]?.filename).toBe("xwechat-photo.jpg");

      await expectRejects(
        handle.putFileToAgent("t-ws", { kind: "path", localPath: externalEnv }),
        /sensitive|blocked|outbound|denied/i,
      );
      await expectRejects(
        handle.putFileToAgent("t-ws", { kind: "path", localPath: externalModels }),
        /PathPolicy|denied|models\.yaml/i,
      );
      await expectRejects(
        handle.putFileToAgent("t-ws", { kind: "path", localPath: deniedInside }),
        /PathPolicy|denied|forbidden/i,
      );
      await expectRejects(
        handle.putFileToAgent("t-ws", { kind: "path", localPath: deniedPrefixBackup }),
        /PathPolicy|denied|forbidden/i,
      );
      expect(backend.putCalls).toHaveLength(1);

      const receipt = await host.sendMessage({ text: "把工作区外图片传给 t-ws" });
      await waitTurn(receipt.turnId);
      const events = await host.getFullHistory();
      const toolResult = events.find(
        (e): e is ToolResultEvent =>
          e.type === "tool_result" && e.toolName === HERDR_PUT_FILE_TOOL_NAME,
      );
      expect(toolResult?.isError).toBe(true);
      expect(toolResult?.content).toMatch(/allowedRoots|PathPolicy|blocked/i);
      expect(backend.putCalls).toHaveLength(1);

      await host.stop();
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(externalDir, { recursive: true, force: true });
    }
  });

  test("Herdr 用户通知中文文案、优先展示 [Space] 名称并屏蔽非活跃 Space 无头后台终端噪声", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-notify-"));
    try {
      const backend = new MockHerdrCoreBackend();
      backend.machines = [
        { name: "local", state: "connected", coreId: "core-mock-1" },
        { name: "ubuntu24", state: "connected", coreId: "core-remote-1" },
      ];
      backend.spacesDoc = {
        spaces: [
          {
            id: "sp-blog",
            name: "blog",
            tabs: [{ id: "tab-1", title: "前端联调", terminal: "t6q" }],
          },
        ],
      };
      backend.terminals.set("t6q", {
        address: "t6q",
        machine: "local",
        name: "t6q",
        agent: "codex",
        cwd: tmpDir,
        argv: ["codex", "--no-daemon"],
        state: "live",
        status: "working",
        turn: 7,
        createdMs: 1_000,
        labels: {},
      });
      backend.terminals.set("t-headless", {
        address: "t-headless",
        machine: "local",
        name: "review-tui-21",
        agent: "codex",
        cwd: tmpDir,
        argv: ["codex", "--no-daemon"],
        state: "live",
        status: "working",
        turn: 1,
        createdMs: 2_000,
        labels: {},
      });
      backend.terminals.set("ubuntu24/t-rem", {
        address: "ubuntu24/t-rem",
        machine: "ubuntu24",
        name: "api-worker",
        agent: "claude",
        cwd: "/srv/api",
        argv: ["claude"],
        state: "live",
        status: "idle",
        turn: 2,
        createdMs: 3_000,
        labels: { "amadeus.managed": "true", "amadeus.session": "main" },
      });

      const { plugin, handle } = createHerdrPluginWithHandle({
        backend,
        enableAppBridge: false,
        programsJsonPath: path.join(tmpDir, "missing-programs.json"),
      });
      const scripted = createScriptedProvider([]);
      const host = createDefaultSessionHost(
        makeHostConfig(tmpDir, scripted.provider, { plugins: [plugin] }),
      );

      const notifications: Array<{ readonly level: string; readonly title: string; readonly body: string }> = [];
      const pluginTopics: string[] = [];
      const sub = host.subscribe((ev) => {
        if (ev.type === "notification" && ev.notification.source === "herdr") {
          notifications.push({
            level: ev.notification.level,
            title: ev.notification.title,
            body: ev.notification.body,
          });
        }
        if (ev.type === "plugin_event" && ev.source === "herdr") {
          pluginTopics.push(ev.topic);
        }
      });

      await host.start();
      await new Promise((r) => setTimeout(r, 30));

      backend.emit({ type: "terminal_status", address: "t-headless", status: "blocked" });
      backend.emit({ type: "terminal_status", address: "t-headless", status: "done" });
      backend.emit({ type: "terminal_status", address: "t-headless", status: "error", message: "boom" });
      backend.emit({ type: "terminal_exited", address: "t-headless", reason: "exited", exitCode: 0 });
      expect(notifications).toHaveLength(0);
      expect(pluginTopics).toContain(HERDR_AGENT_STATUS_CHANGED_TOPIC);
      expect(pluginTopics).toContain(HERDR_AGENT_EXITED_TOPIC);

      backend.emit({ type: "terminal_status", address: "t6q", status: "working" });
      const origGetTerminal = backend.getTerminal.bind(backend);
      backend.getTerminal = async (addr) => {
        const cur = await origGetTerminal(addr);
        return cur && addr === "t6q" ? { ...cur, status: "done" } : cur;
      };
      await handle.putFileToAgent("t6q", {
        kind: "bytes",
        filename: "no-mirror-overwrite.png",
        dataBase64: Buffer.from("ok").toString("base64"),
      });
      backend.getTerminal = origGetTerminal;

      backend.emit({ type: "terminal_status", address: "t6q", status: "done" });
      backend.emit({ type: "terminal_status", address: "t6q", status: "blocked" });
      backend.emit({ type: "terminal_status", address: "t6q", status: "error", message: "编译失败\x1b[31m" });
      backend.emit({ type: "terminal_exited", address: "t6q", reason: "exited", exitCode: 0 });
      backend.emit({ type: "terminal_status", address: "ubuntu24/t-rem", status: "blocked" });
      backend.emit({ type: "terminal_exited", address: "ubuntu24/t-rem", reason: "lost" });
      backend.emit({
        type: "machine_changed",
        machines: [
          { name: "local", state: "connected", coreId: "core-mock-1" },
          { name: "ubuntu24", state: "unreachable", coreId: "core-remote-1" },
        ],
      });

      expect(notifications).toEqual([
        {
          level: "info",
          title: "[blog] 前端联调 已完成本轮回复",
          body: "第 7 轮已完成",
        },
        {
          level: "action_required",
          title: "[blog] 前端联调 需要确认",
          body: "等待权限确认或输入回复（按 /herdr 查看）",
        },
        {
          level: "warning",
          title: "[blog] 前端联调 出现异常",
          body: "编译失败",
        },
        {
          level: "info",
          title: "[blog] 前端联调 已结束",
          body: "正常退出",
        },
        {
          level: "action_required",
          title: "api-worker 需要确认",
          body: "等待权限确认或输入回复（ubuntu24，按 /herdr 查看）",
        },
        {
          level: "warning",
          title: "api-worker 已结束",
          body: "异常停止（连接丢失 · ubuntu24）",
        },
        {
          level: "warning",
          title: "远端机器 ubuntu24 已断开",
          body: "连接状态变更为 不可达",
        },
      ]);

      sub.unsubscribe();
      await host.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
