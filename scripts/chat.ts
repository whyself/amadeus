import { createInterface } from "node:readline/promises";
import path from "node:path";
import process from "node:process";
import {
  assemblePrompt,
  createBuiltinToolsPlugin,
  createContextEnginePlugin,
  createModelProvider,
  createRuntimeBridge,
  formatIsoDate,
  freezePrefix,
  HookRunner,
  JsonlSessionStore,
  PermissionGate,
  PluginHost,
  projectSessionMetrics,
  projectToLlmMessagesWithImages,
  ProviderError,
  relieveContextPressure,
  runAgentLoop,
  ToolRegistry,
  totalInputTokens,
} from "../src/index.ts";
import type {
  AgentLoopEvent,
  ApprovalHandler,
  FrozenPrefix,
  LlmUsage,
  ModelProvider,
  ModelProviderConfig,
  PermissionMode,
  ProviderProtocol,
} from "../src/index.ts";

const ANSI_RESET = "\x1b[0m";
const ANSI_DIM = "\x1b[2m";
const ANSI_CYAN = "\x1b[36m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_RED = "\x1b[31m";

const CORE_SYSTEM_PROMPT = [
  "You are Amadeus, a Windows-native personal assistant.",
  "Reply in concise Simplified Chinese unless the user asks for another language.",
  "Use the available tools directly when inspecting local files or checking the current time.",
].join("\n");

interface CliArgs {
  readonly sessionName: string;
  readonly permissionMode?: PermissionMode;
}

interface EnvConfig {
  readonly providerConfig: ModelProviderConfig;
  readonly permissionMode: PermissionMode;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly workspaceDir: string;
  readonly dataDir: string;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let sessionName = "";
  let permissionMode: PermissionMode | undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--session" && argv[i + 1]) {
      sessionName = argv[++i] ?? "";
    } else if (token === "--mode" && argv[i + 1]) {
      const raw = argv[++i];
      if (raw === "default" || raw === "full_access") {
        permissionMode = raw;
      } else {
        throw new Error(`Invalid --mode "${raw}": expected "default" or "full_access".`);
      }
    }
  }

  const sanitized = sessionName.replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    sessionName: sanitized.length > 0 ? sanitized : `chat_${Date.now()}`,
    ...(permissionMode ? { permissionMode } : {}),
  };
}

function parsePositiveIntEnv(key: string, fallback: number): number {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Environment variable ${key} must be a positive integer, got "${raw}".`);
  }
  return value;
}

function parseBooleanEnv(key: string, fallback: boolean): boolean {
  const raw = process.env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "1" || raw === "true" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "no") return false;
  throw new Error(`Environment variable ${key} must be true/false, got "${raw}".`);
}

function parseProtocol(raw: string | undefined): ProviderProtocol {
  const value = raw?.trim() || "openai-completions";
  if (
    value === "anthropic-messages" ||
    value === "openai-completions" ||
    value === "openai-responses"
  ) {
    return value;
  }
  throw new Error(
    `Invalid AMADEUS_PROTOCOL "${value}": expected anthropic-messages | openai-completions | openai-responses.`,
  );
}

function parsePermissionMode(raw: string | undefined): PermissionMode {
  const value = raw?.trim() || "default";
  if (value === "default" || value === "full_access") return value;
  throw new Error(`Invalid AMADEUS_PERMISSION_MODE "${value}": expected default | full_access.`);
}

function readEnvConfig(cli: CliArgs): EnvConfig {
  const protocol = parseProtocol(process.env["AMADEUS_PROTOCOL"]);
  const baseUrl = process.env["AMADEUS_BASE_URL"]?.trim() ?? "";
  const apiKey = process.env["AMADEUS_API_KEY"]?.trim() ?? "";
  const modelId = process.env["AMADEUS_MODEL"]?.trim() ?? "";

  if (!baseUrl || !apiKey || !modelId) {
    throw new Error(
      "Missing required environment variables: AMADEUS_BASE_URL, AMADEUS_API_KEY, AMADEUS_MODEL. Copy .env.example to .env and fill them in.",
    );
  }

  const maxOutputTokens = parsePositiveIntEnv("AMADEUS_MAX_OUTPUT_TOKENS", 4_096);
  const contextWindow = parsePositiveIntEnv("AMADEUS_CONTEXT_WINDOW", 128_000);
  const permissionMode = cli.permissionMode ?? parsePermissionMode(process.env["AMADEUS_PERMISSION_MODE"]);
  const workspaceDir = process.cwd();
  const dataDir = path.join(workspaceDir, ".agent-data");

  let providerConfig: ModelProviderConfig;
  switch (protocol) {
    case "anthropic-messages":
      providerConfig = {
        protocol,
        baseUrl,
        apiKey,
        modelId,
        maxOutputTokens,
      };
      break;
    case "openai-completions":
      providerConfig = {
        protocol,
        baseUrl,
        apiKey,
        modelId,
        maxOutputTokens,
        sendReasoningContent: parseBooleanEnv("AMADEUS_SEND_REASONING", false),
      };
      break;
    case "openai-responses":
      providerConfig = {
        protocol,
        baseUrl,
        apiKey,
        modelId,
        maxOutputTokens,
      };
      break;
  }

  return {
    providerConfig,
    permissionMode,
    contextWindow,
    maxOutputTokens,
    workspaceDir,
    dataDir,
  };
}

function sliceSafePreview(text: string, maxUnits: number): string {
  const normalized = text.replace(/\s+/g, " ");
  if (normalized.length <= maxUnits) return normalized;
  let end = maxUnits;
  const code = normalized.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${normalized.slice(0, end)}...`;
}

function formatArgsPreview(rawJson: string, maxUnits = 220): string {
  const preview = sliceSafePreview(rawJson, maxUnits);
  return rawJson.length > maxUnits ? `${preview} (${rawJson.length} chars)` : preview;
}

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const normTarget =
    process.platform === "win32" ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const normDir =
    process.platform === "win32" ? path.resolve(dirPath).toLowerCase() : path.resolve(dirPath);
  const rel = path.relative(normDir, normTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function extractRequestPaths(args: Readonly<Record<string, unknown>>): readonly string[] {
  const paths: string[] = [];
  for (const key of ["path", "source", "destination"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(path.resolve(val));
    }
  }
  return paths;
}

function suggestAllowFolder(targetPath: string): string {
  const parent = path.dirname(targetPath);
  const parsed = path.parse(parent);
  return parsed.root === parent ? targetPath : parent;
}

function formatUsageLine(usage: LlmUsage): string {
  const totalIn = totalInputTokens(usage);
  const hitPct = totalIn > 0 ? ((usage.cacheReadTokens / totalIn) * 100).toFixed(1) : "0.0";
  return `in=${usage.uncachedInputTokens} cacheRead=${usage.cacheReadTokens} cacheWrite=${usage.cacheWriteTokens} out=${usage.outputTokens} (cache=${hitPct}%)`;
}

function createSessionRuntime(
  sessionName: string,
  env: EnvConfig,
  provider: ModelProvider,
  requestApproval: ApprovalHandler,
) {
  const sessionDir = path.join(env.dataDir, "sessions", sessionName);
  const sessionPath = path.join(sessionDir, "session.jsonl");
  const offloadDir = path.join(sessionDir, "offload");
  const store = new JsonlSessionStore(sessionPath);
  const tools = new ToolRegistry();
  const hooks = new HookRunner((hookName, error) => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${ANSI_RED}[hook:${hookName}] ${detail}${ANSI_RESET}\n`);
  });
  const permissions = new PermissionGate({
    mode: env.permissionMode,
    deny: [],
    ask: [],
    allow: [],
  });
  const host = new PluginHost(tools, hooks);
  const pendingOffloadPaths = new Map<string, string>();
  const bridge = createRuntimeBridge({
    tools,
    hooks,
    permissions,
    requestApproval,
    onBlocked: async (record) => {
      await store.append({
        type: "hook_blocked",
        hookName: record.hookName,
        toolName: record.toolName,
        reason: record.reason,
      });
    },
  });

  let frozenPrefix: FrozenPrefix | null = null;
  let lastActualInputTokens = 0;
  let lastTurnDate = formatIsoDate(new Date());

  const init = async (): Promise<number> => {
    await host.load(
      createBuiltinToolsPlugin({
        pathPolicy: {
          allowedRoots: [env.workspaceDir, sessionDir],
          protectedWritePaths: [path.join(env.dataDir, "sessions")],
        },
      }),
    );
    await host.load(
      createContextEnginePlugin({
        truncation: {
          offloadDir,
          onOffloaded: (callId, offloadPath) => {
            pendingOffloadPaths.set(callId, offloadPath);
          },
        },
      }),
    );

    const loaded = await store.load();
    if (loaded.warnings.length > 0) {
      process.stderr.write(
        `${ANSI_YELLOW}[session] skipped ${loaded.warnings.length} corrupt line(s) on load${ANSI_RESET}\n`,
      );
    }
    if (loaded.events.length === 0) {
      await store.append({
        type: "session_created",
        model: provider.modelId,
        workspace: env.workspaceDir,
      });
    } else {
      for (let i = loaded.events.length - 1; i >= 0; i--) {
        const ev = loaded.events[i];
        if (ev && ev.type === "usage_recorded") {
          lastActualInputTokens = totalInputTokens(ev.usage);
          break;
        }
      }
    }

    const startedDate = formatIsoDate(new Date());
    frozenPrefix = freezePrefix({
      systemBlocks: [
        { text: CORE_SYSTEM_PROMPT, cacheControl: "ephemeral" },
        {
          text: [
            "<session_environment>",
            `session_started_date: ${startedDate}`,
            `os: ${process.platform}`,
            `workspace: ${env.workspaceDir}`,
            "</session_environment>",
          ].join("\n"),
          cacheControl: "ephemeral",
        },
      ],
      tools: tools.getSchemas(),
    });
    lastTurnDate = startedDate;
    return loaded.events.length;
  };

  const runUserTurn = async (text: string, signal: AbortSignal): Promise<void> => {
    if (!frozenPrefix) throw new Error("Session runtime is not initialized.");

    await store.append({
      type: "user_message",
      content: text,
      channel: "cli",
    });

    const today = formatIsoDate(new Date());
    const turnDateBaseline = lastTurnDate;
    lastTurnDate = today;

    let inReasoning = false;
    let printedText = false;

    const handleEvent = bridge.wrapOnEvent((event: AgentLoopEvent) => {
      switch (event.type) {
        case "reasoning_delta":
          if (!inReasoning) {
            process.stdout.write(`${ANSI_DIM}[thinking] `);
            inReasoning = true;
          }
          process.stdout.write(event.text);
          break;
        case "text_delta":
          if (inReasoning) {
            process.stdout.write(`${ANSI_RESET}\n`);
            inReasoning = false;
          }
          process.stdout.write(event.text);
          printedText = true;
          break;
        case "tool_exec_start":
          if (inReasoning) {
            process.stdout.write(`${ANSI_RESET}\n`);
            inReasoning = false;
          } else if (printedText) {
            process.stdout.write("\n");
            printedText = false;
          }
          process.stdout.write(
            `${ANSI_CYAN}[tool:start] ${event.call.name}(${formatArgsPreview(event.call.argumentsJson)})${ANSI_RESET}\n`,
          );
          break;
        case "tool_exec_end": {
          const status = event.isError ? `${ANSI_RED}ERR${ANSI_RESET}` : `${ANSI_GREEN}OK${ANSI_RESET}`;
          const errorPreview = event.isError
            ? ` ${ANSI_DIM}${sliceSafePreview(event.output, 220)}${ANSI_RESET}`
            : "";
          process.stdout.write(
            `${ANSI_CYAN}[tool:end] ${event.name} ${status} ${ANSI_DIM}(${event.durationMs}ms)${ANSI_RESET}${errorPreview}\n`,
          );
          break;
        }
        case "usage":
          lastActualInputTokens = totalInputTokens(event.usage);
          if (inReasoning) {
            process.stdout.write(`${ANSI_RESET}\n`);
            inReasoning = false;
          } else if (printedText) {
            process.stdout.write("\n");
            printedText = false;
          }
          process.stdout.write(
            `${ANSI_DIM}[usage #${event.iteration}] ${formatUsageLine(event.usage)}${ANSI_RESET}\n`,
          );
          break;
        case "loop_aborted":
          if (inReasoning) {
            process.stdout.write(`${ANSI_RESET}\n`);
            inReasoning = false;
          } else if (printedText && event.reason !== "user_abort") {
            process.stdout.write("\n");
            printedText = false;
          }
          printedText = false;
          process.stdout.write(
            `${ANSI_YELLOW}[aborted] ${event.reason}${event.message ? `: ${event.message}` : ""}${ANSI_RESET}\n`,
          );
          break;
        case "turn_end":
          if (event.truncated) {
            process.stdout.write(`${ANSI_YELLOW}[truncated] reached max_tokens${ANSI_RESET}\n`);
          }
          break;
        case "turn_start":
          break;
      }
    });

    const getContext = bridge.wrapGetContext(async () => {
      if (!frozenPrefix) throw new Error("Session runtime is not initialized.");

      if (lastActualInputTokens > 0) {
        const probe = assemblePrompt(frozenPrefix, []);
        try {
          const relief = await relieveContextPressure({
            store,
            provider,
            system: probe.system,
            tools: probe.tools,
            lastActualInputTokens,
            config: {
              contextWindow: env.contextWindow,
              maxOutputTokens: env.maxOutputTokens,
            },
            signal,
          });
          if (relief.action === "tool_cleared") {
            lastActualInputTokens = 0;
            process.stdout.write(
              `${ANSI_YELLOW}[context] tool_cleared up to seq ${relief.clearedUpToSeq} (~${relief.savedTokens} tokens saved)${ANSI_RESET}\n`,
            );
          } else if (relief.action === "compacted") {
            lastActualInputTokens = 0;
            process.stdout.write(
              `${ANSI_YELLOW}[context] compacted up to seq ${relief.coveredUpToSeq} (summary ~${relief.summaryTokens} tokens)${ANSI_RESET}\n`,
            );
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          process.stderr.write(`${ANSI_YELLOW}[context] relief skipped: ${detail}${ANSI_RESET}\n`);
        }
      }

      const events = await store.loadAll();
      const projected = await projectToLlmMessagesWithImages(events, sessionDir);
      const turnMetaLines = today !== turnDateBaseline ? [`current_date: ${today}`] : [];
      return assemblePrompt(frozenPrefix, projected, { turnMetaLines });
    });

    await runAgentLoop({
      provider,
      getContext,
      executeTool: bridge.executeTool,
      isConcurrencySafe: bridge.isConcurrencySafe,
      onEvent: handleEvent,
      appendTurn: async (turn) => {
        const offloadPaths =
          pendingOffloadPaths.size > 0
            ? Object.fromEntries(pendingOffloadPaths.entries())
            : undefined;
        pendingOffloadPaths.clear();
        await store.appendTurn(turn, offloadPaths ? { offloadPaths } : undefined);
      },
      guard: {
        maxIterations: 15,
        maxTotalTokens: env.contextWindow * 4,
        maxConsecutiveDuplicates: 3,
        turnTimeoutMs: 120_000,
      },
      signal,
    });
  };

  const printStats = async (): Promise<void> => {
    const events = await store.loadAll();
    const metrics = projectSessionMetrics(events);
    process.stdout.write(
      [
        `${ANSI_CYAN}--- Session Stats (${sessionName}) ---${ANSI_RESET}`,
        `file: ${sessionPath}`,
        `prefixHash: ${frozenPrefix?.prefixHash ?? "none"} | mode: ${permissions.getMode()}`,
        `turns: ${metrics.turnCount} | toolCalls: ${metrics.toolCallCount} (errors: ${metrics.toolErrorCount}) | blocked: ${metrics.hookBlockedCount}`,
        `usage: ${formatUsageLine(metrics.totalUsage)}`,
      ].join("\n") + "\n",
    );
  };

  return {
    sessionName,
    sessionPath,
    permissions,
    init,
    runUserTurn,
    printStats,
    dispose: () => host.unloadAll(),
  };
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const env = readEnvConfig(cli);
  const provider = createModelProvider(env.providerConfig);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const pendingLines: string[] = [];
  let closed = false;
  let lineWaiter: {
    readonly resolve: (line: string | null) => void;
    readonly reject: (error: Error) => void;
  } | null = null;

  rl.on("line", (line) => {
    if (lineWaiter) {
      const waiter = lineWaiter;
      lineWaiter = null;
      waiter.resolve(line);
      return;
    }
    pendingLines.push(line);
  });

  rl.on("close", () => {
    closed = true;
    if (lineWaiter) {
      const waiter = lineWaiter;
      lineWaiter = null;
      waiter.resolve(null);
    }
  });

  const readNextLine = (prompt: string, signal?: AbortSignal): Promise<string | null> => {
    if (pendingLines.length > 0) {
      return Promise.resolve(pendingLines.shift() ?? null);
    }
    if (closed) return Promise.resolve(null);
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    process.stdout.write(prompt);
    return new Promise<string | null>((resolve, reject) => {
      const onAbort = (): void => {
        if (lineWaiter?.resolve === wrappedResolve) {
          lineWaiter = null;
        }
        reject(new DOMException("Aborted", "AbortError"));
      };
      const wrappedResolve = (line: string | null): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve(line);
      };
      const wrappedReject = (error: Error): void => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      };
      lineWaiter = { resolve: wrappedResolve, reject: wrappedReject };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  let activeAbort: AbortController | null = null;
  let awaitingApproval = false;
  const sessionAllowedTools = new Set<string>();
  const sessionAllowedDirs: string[] = [];

  rl.on("SIGINT", () => {
    if (activeAbort && !activeAbort.signal.aborted) {
      activeAbort.abort();
      if (!awaitingApproval) {
        process.stdout.write(`\n${ANSI_YELLOW}[signal] aborting current turn...${ANSI_RESET}\n`);
      }
      return;
    }
    process.stdout.write("\nBye.\n");
    rl.close();
  });

  const requestApproval: ApprovalHandler = async (req, signal) => {
    if (signal.aborted) {
      return { decision: "deny", reason: "Aborted before approval." };
    }

    const isOutsidePathAsk = req.riskDetail.includes("outside allowedRoots");
    const targetPaths = isOutsidePathAsk ? extractRequestPaths(req.args) : [];

    if (isOutsidePathAsk && targetPaths.length > 0) {
      const allCovered = targetPaths.every((p) =>
        sessionAllowedDirs.some((dir) => isPathInsideDir(p, dir)),
      );
      if (allCovered) {
        return { decision: "allow" };
      }
    } else if (!isOutsidePathAsk && sessionAllowedTools.has(req.call.name)) {
      return { decision: "allow" };
    }

    awaitingApproval = true;
    try {
      const folderSuggestion =
        isOutsidePathAsk && targetPaths[0] ? suggestAllowFolder(targetPaths[0]) : null;
      process.stdout.write(
        `\n${ANSI_YELLOW}[approval] ${req.promptTitle}\n  ${req.riskDetail}\n  tool=${req.call.name} args=${formatArgsPreview(req.call.argumentsJson)}${ANSI_RESET}\n`,
      );
      const promptText = folderSuggestion
        ? `Allow? [y] once / [d] allow "${folderSuggestion}" in session / [n] deny: `
        : `Allow? [y] once / [s] allow "${req.call.name}" in session / [n] deny: `;
      const raw = await readNextLine(promptText, signal);
      if (raw === null) return { decision: "deny", reason: "Approval stream closed." };
      const answer = raw.trim().toLowerCase();
      if (answer === "y" || answer === "yes") return { decision: "allow" };
      if (folderSuggestion && (answer === "d" || answer === "dir")) {
        sessionAllowedDirs.push(folderSuggestion);
        return { decision: "allow" };
      }
      if (!folderSuggestion && (answer === "s" || answer === "session")) {
        sessionAllowedTools.add(req.call.name);
        return { decision: "allow" };
      }
      return { decision: "deny", reason: "User denied in CLI." };
    } catch {
      return { decision: "deny", reason: "Approval cancelled." };
    } finally {
      awaitingApproval = false;
    }
  };

  let session = createSessionRuntime(cli.sessionName, env, provider, requestApproval);
  const restoredCount = await session.init();

  const helpText = [
    `${ANSI_CYAN}Available commands:${ANSI_RESET}`,
    "  /help          show this command list",
    "  /stats         show session metrics and cache hit ratio",
    "  /mode          toggle permission mode (default <-> full_access)",
    "  /new [name]    start or switch to a session (preserves current mode)",
    "  /exit, /quit   exit CLI",
  ].join("\n");

  process.stdout.write(
    [
      `${ANSI_GREEN}Amadeus CLI Chat${ANSI_RESET}`,
      `model: ${env.providerConfig.modelId} (${env.providerConfig.protocol})`,
      `session: ${session.sessionName} (${restoredCount > 0 ? `restored ${restoredCount} events` : "new"})`,
      `file: ${session.sessionPath}`,
      `mode: ${session.permissions.getMode()} | commands: /help /stats /mode /new /exit`,
      "",
    ].join("\n"),
  );

  try {
    while (true) {
      let line: string | null;
      try {
        line = await readNextLine(`${ANSI_GREEN}you> ${ANSI_RESET}`);
      } catch {
        break;
      }
      if (line === null) break;

      const trimmed = line.trim();
      if (trimmed.length === 0) continue;

      if (trimmed === "/exit" || trimmed === "/quit") {
        break;
      }
      if (trimmed === "/help") {
        process.stdout.write(`${helpText}\n`);
        continue;
      }
      if (trimmed === "/stats") {
        await session.printStats();
        continue;
      }
      if (trimmed === "/mode") {
        const nextMode: PermissionMode =
          session.permissions.getMode() === "default" ? "full_access" : "default";
        session.permissions.setMode(nextMode);
        process.stdout.write(`${ANSI_CYAN}[mode] switched to ${nextMode}${ANSI_RESET}\n`);
        continue;
      }
      if (trimmed === "/new" || trimmed.startsWith("/new ")) {
        const currentMode = session.permissions.getMode();
        const customName = trimmed.slice(4).trim().replace(/[^a-zA-Z0-9_-]/g, "_");
        await session.dispose();
        sessionAllowedTools.clear();
        sessionAllowedDirs.length = 0;
        session = createSessionRuntime(
          customName.length > 0 ? customName : `chat_${Date.now()}`,
          { ...env, permissionMode: currentMode },
          provider,
          requestApproval,
        );
        const nextRestored = await session.init();
        const label =
          nextRestored > 0
            ? `restored session "${session.sessionName}" (${nextRestored} events)`
            : `started new session "${session.sessionName}"`;
        process.stdout.write(
          `${ANSI_GREEN}[session] ${label} | mode=${session.permissions.getMode()} (${session.sessionPath})${ANSI_RESET}\n`,
        );
        continue;
      }
      if (trimmed.startsWith("/")) {
        process.stdout.write(
          `${ANSI_YELLOW}[command] unknown command "${trimmed.split(/\s+/)[0]}"; type /help for available commands.${ANSI_RESET}\n`,
        );
        continue;
      }

      activeAbort = new AbortController();
      try {
        await session.runUserTurn(trimmed, activeAbort.signal);
      } catch (error) {
        if (error instanceof ProviderError) {
          process.stderr.write(
            `${ANSI_RED}[provider:${error.code}${error.statusCode ? ` ${error.statusCode}` : ""}] ${error.message}${ANSI_RESET}\n`,
          );
        } else {
          const detail = error instanceof Error ? error.message : String(error);
          process.stderr.write(`${ANSI_RED}[error] ${detail}${ANSI_RESET}\n`);
        }
      } finally {
        activeAbort = null;
      }
    }
  } finally {
    await session.dispose();
    rl.close();
  }
}

if (import.meta.main) {
  main().catch((error) => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${ANSI_RED}[fatal] ${detail}${ANSI_RESET}\n`);
    process.exitCode = 1;
  });
}
