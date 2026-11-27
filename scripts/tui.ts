import { createCliRenderer } from "@opentui/core";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  createBrowserPluginWithHandle,
  createDefaultSessionHost,
  createDsWebToolsPluginWithHandle,
  createHerdrPluginWithHandle,
  createMcpPluginWithHandle,
  createMindPluginWithHandle,
  createModelProvider,
  createSchedulerPluginWithHandle,
  DS_WEB_SEARCH_TOOL_NAME,
  FileMcpTokenStore,
  getMemoryPath,
  getRuntimeDir,
  getSoulPath,
  getTopicsDir,
  loadMcpConfigFile,
  resolveDefaultDownloadDir,
  resolveDefaultMindDataDir,
  resolveDefaultSchedulerDataDir,
} from "../src/index.ts";
import type {
  DsWebToolsConflictPolicy,
  DsWebToolsPluginHandle,
  HerdrPluginHandle,
  HostPlugin,
  McpPluginHandle,
  MindPluginHandle,
  ModelProvider,
  ModelProviderConfig,
  PathPolicyConfig,
  PermissionMode,
  ProviderProtocol,
  SchedulerHandle,
} from "../src/index.ts";
import {
  bindHerdrPort,
  bindMcpPort,
  bindMindPort,
  bindSchedulerPort,
  createTuiApp,
  createTuiPortRegistry,
} from "../src/tui/app.ts";
import type { TuiController } from "../src/tui/control/controller.ts";
import { openSafeExternalUrl } from "../src/tui/platform/windows.ts";

const CORE_SYSTEM_PROMPT = [
  "你是 Amadeus，一个 Windows 原生个人助手。",
  "除非用户指定其他语言，默认使用简洁的简体中文回复。",
  "始终以当前声明的工具定义为准，涉及本地文件、当前时间、MCP 服务、网页浏览、外部编程助手或定时任务时直接调用可用工具。",
].join("\n");

function parsePositiveInt(key: string, fallback: number): number {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  const val = Number(raw);
  if (!Number.isInteger(val) || val < 1) {
    throw new Error(`Environment variable ${key} must be a positive integer, got "${raw}".`);
  }
  return val;
}

function parseBool(key: string, fallback: boolean): boolean {
  const raw = process.env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "1" || raw === "true" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "no") return false;
  throw new Error(`Invalid boolean for ${key}: "${raw}".`);
}

function parseProtocol(raw: string | undefined): ProviderProtocol {
  const val = raw?.trim() || "openai-completions";
  if (
    val === "anthropic-messages" ||
    val === "openai-completions" ||
    val === "openai-responses"
  ) {
    return val;
  }
  throw new Error(`Invalid AMADEUS_PROTOCOL "${val}".`);
}

function parsePermissionMode(raw: string | undefined): PermissionMode {
  const val = raw?.trim() || "default";
  if (val === "default" || val === "full_access") return val;
  throw new Error(`Invalid AMADEUS_PERMISSION_MODE "${val}".`);
}

function parseDsWebConflictPolicy(raw: string | undefined): DsWebToolsConflictPolicy {
  const val = raw?.trim().toLowerCase() || "yield_to_native";
  if (val === "yield_to_native" || val === "force_plugin") return val;
  throw new Error(
    `Invalid AMADEUS_DS_WEB_TOOLS_CONFLICT_POLICY "${val}": expected "yield_to_native" or "force_plugin".`,
  );
}

function parseCsvList(raw: string | undefined): readonly string[] | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
}

function resolveDefaultMcpTokenPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const base = env["LOCALAPPDATA"]?.trim() || path.join(homeDir, "AppData", "Local");
    return path.join(base, "Amadeus", "secrets", "mcp-auth.json");
  }
  return path.join(homeDir, ".config", "amadeus", "secrets", "mcp-auth.json");
}

async function persistMcpServerEnabledToFile(
  mcpConfigPath: string,
  serverId: string,
  enabled: boolean,
): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(mcpConfigPath, "utf8");
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
  const doc = parsed as Record<string, unknown>;
  const servers = doc["servers"];
  if (!Array.isArray(servers)) return;

  let changed = false;
  const nextServers = servers.map((item) => {
    if (
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item) &&
      (item as Record<string, unknown>)["id"] === serverId
    ) {
      changed = true;
      return { ...(item as Record<string, unknown>), enabled };
    }
    return item;
  });
  if (!changed) return;

  const nextDoc = { ...doc, servers: nextServers };
  const tmpPath = `${mcpConfigPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(nextDoc, null, 2)}\n`, "utf8");
    await rename(tmpPath, mcpConfigPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

function buildProviderConfig(): {
  readonly baseConfig: ModelProviderConfig;
  readonly nativeConfig: ModelProviderConfig | null;
  readonly requestedNativeWebSearch: boolean;
  readonly contextWindow: number;
} {
  const protocol = parseProtocol(process.env["AMADEUS_PROTOCOL"]);
  const baseUrl = process.env["AMADEUS_BASE_URL"]?.trim() ?? "";
  const apiKey = process.env["AMADEUS_API_KEY"]?.trim() ?? "";
  const modelId = process.env["AMADEUS_MODEL"]?.trim() ?? "";
  if (!baseUrl || !apiKey || !modelId) {
    throw new Error(
      "Missing required environment variables: AMADEUS_BASE_URL, AMADEUS_API_KEY, AMADEUS_MODEL.",
    );
  }
  const maxOutputTokens = parsePositiveInt("AMADEUS_MAX_OUTPUT_TOKENS", 4_096);
  const contextWindow = parsePositiveInt("AMADEUS_CONTEXT_WINDOW", 128_000);
  const requestedNativeWebSearch = parseBool("AMADEUS_NATIVE_WEB_SEARCH", false);

  if (protocol === "anthropic-messages") {
    const baseConfig: ModelProviderConfig = {
      protocol,
      baseUrl,
      apiKey,
      modelId,
      maxOutputTokens,
    };
    const nativeConfig: ModelProviderConfig | null = requestedNativeWebSearch
      ? { ...baseConfig, nativeWebSearch: true }
      : null;
    return {
      baseConfig,
      nativeConfig,
      requestedNativeWebSearch,
      contextWindow,
    };
  }
  if (protocol === "openai-responses") {
    const baseConfig: ModelProviderConfig = {
      protocol,
      baseUrl,
      apiKey,
      modelId,
      maxOutputTokens,
    };
    const nativeConfig: ModelProviderConfig | null = requestedNativeWebSearch
      ? { ...baseConfig, nativeWebSearch: true }
      : null;
    return {
      baseConfig,
      nativeConfig,
      requestedNativeWebSearch,
      contextWindow,
    };
  }
  if (requestedNativeWebSearch) {
    throw new Error(
      'AMADEUS_NATIVE_WEB_SEARCH=true requires AMADEUS_PROTOCOL="anthropic-messages" or "openai-responses".',
    );
  }
  return {
    baseConfig: {
      protocol,
      baseUrl,
      apiKey,
      modelId,
      maxOutputTokens,
      sendReasoningContent: parseBool("AMADEUS_SEND_REASONING", false),
    },
    nativeConfig: null,
    requestedNativeWebSearch: false,
    contextWindow,
  };
}

function createSwitchableNativeSearchProvider(
  withoutNative: ModelProvider,
  withNative: ModelProvider | null,
  shouldUseNative: () => boolean,
): ModelProvider {
  return {
    modelId: withoutNative.modelId,
    stream(params) {
      const target = withNative && shouldUseNative() ? withNative : withoutNative;
      return target.stream(params);
    },
  };
}

function parseDataDirArg(argv: readonly string[] = process.argv.slice(2)): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      return argv[i + 1];
    }
    if (arg?.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length);
    }
  }
  return undefined;
}

export interface ResolvedTuiDataPaths {
  readonly dataDir: string;
  readonly isCustomDataDir: boolean;
  readonly tuiDataDir: string;
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly mindDataDir: string;
  readonly schedulerDataDir: string;
  readonly browserProfileDir: string;
  readonly browserDownloadDir: string;
  readonly mcpConfigPath: string;
  readonly pluginsConfigPath: string;
  readonly mcpTokenPath: string;
}

export function resolveTuiDataPaths(options: {
  readonly argv?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
}): ResolvedTuiDataPaths {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const rawDataDir = parseDataDirArg(argv)?.trim() || env["AMADEUS_DATA_DIR"]?.trim();
  const isCustomDataDir = Boolean(rawDataDir);
  const dataDir = rawDataDir ? path.resolve(rawDataDir) : path.join(homeDir, ".amadeus");
  const tuiDataDir = path.join(dataDir, "tui");
  const sessionId = "main";
  const sessionDir = path.join(dataDir, "sessions", sessionId);
  const mindDataDir =
    env["AMADEUS_MIND_DIR"]?.trim() ||
    (isCustomDataDir
      ? path.join(dataDir, "mind")
      : options.homeDir
        ? path.join(homeDir, ".amadeus")
        : resolveDefaultMindDataDir(env));
  const schedulerDataDir =
    env["AMADEUS_SCHEDULER_DIR"]?.trim() ||
    (isCustomDataDir
      ? path.join(dataDir, "scheduler")
      : options.homeDir
        ? path.join(homeDir, ".amadeus", "scheduler")
        : resolveDefaultSchedulerDataDir());
  const browserProfileDir =
    env["AMADEUS_BROWSER_PROFILE_DIR"]?.trim() ||
    (isCustomDataDir
      ? path.join(dataDir, "browser-profile")
      : path.join(homeDir, ".amadeus", "browser-profile"));
  const browserDownloadDir =
    env["AMADEUS_BROWSER_DOWNLOAD_DIR"]?.trim() || resolveDefaultDownloadDir();
  const mcpConfigPath = env["AMADEUS_MCP_CONFIG"]?.trim() || path.join(dataDir, "mcp.json");
  const pluginsConfigPath =
    env["AMADEUS_PLUGINS_CONFIG"]?.trim() || path.join(dataDir, "plugins.yaml");
  const mcpTokenPath =
    env["AMADEUS_MCP_TOKEN_STORE"]?.trim() ||
    (isCustomDataDir
      ? path.join(dataDir, "secrets", "mcp-auth.json")
      : resolveDefaultMcpTokenPath(env, homeDir, platform));

  return {
    dataDir,
    isCustomDataDir,
    tuiDataDir,
    sessionId,
    sessionDir,
    mindDataDir,
    schedulerDataDir,
    browserProfileDir,
    browserDownloadDir,
    mcpConfigPath,
    pluginsConfigPath,
    mcpTokenPath,
  };
}

export function buildTuiPathPolicy(
  workspaceDir: string,
  paths: ResolvedTuiDataPaths,
): PathPolicyConfig {
  const tokenDir = path.dirname(paths.mcpTokenPath);
  const isDedicatedSecretsDir = path.basename(tokenDir).toLowerCase() === "secrets";
  const extraDenyPaths = new Set<string>([
    path.join(paths.dataDir, "sessions"),
    paths.tuiDataDir,
    paths.mcpConfigPath,
    path.join(paths.dataDir, "mcp.json"),
    paths.pluginsConfigPath,
    path.join(paths.dataDir, "plugins.yaml"),
    paths.mcpTokenPath,
    ...(isDedicatedSecretsDir ? [tokenDir] : []),
    paths.browserProfileDir,
    getRuntimeDir(paths.mindDataDir),
    getSoulPath(paths.mindDataDir),
    getMemoryPath(paths.mindDataDir),
    getTopicsDir(paths.mindDataDir),
    paths.schedulerDataDir,
  ]);
  return {
    allowedRoots: [workspaceDir],
    extraDenyPaths: [...extraDenyPaths],
    extraDenyFilePrefixes: [paths.mcpTokenPath],
  };
}

function withBoundedTimeout(task: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    task.then(finish, finish);
  });
}

const EXIT_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"];

async function main(): Promise<void> {
  const dsWebEnabled = parseBool("AMADEUS_DS_WEB_TOOLS_ENABLED", true);
  const dsWebApiKey = process.env["AMADEUS_DS_WEB_TOOLS_API_KEY"]?.trim() ?? "";
  const dsWebBaseUrl = process.env["AMADEUS_DS_WEB_TOOLS_BASE_URL"]?.trim() || undefined;
  const dsWebConflictPolicy = parseDsWebConflictPolicy(
    process.env["AMADEUS_DS_WEB_TOOLS_CONFLICT_POLICY"],
  );
  const dsWebAllowedDomains = parseCsvList(process.env["AMADEUS_DS_WEB_TOOLS_ALLOWED_DOMAINS"]);
  const dsWebDenyDomains = parseCsvList(process.env["AMADEUS_DS_WEB_TOOLS_DENY_DOMAINS"]);
  const dsWebLocalization = process.env["AMADEUS_DS_WEB_TOOLS_LOCALIZATION"]?.trim() || undefined;
  const dsWebTimeoutMs = process.env["AMADEUS_DS_WEB_TOOLS_TIMEOUT_MS"]?.trim()
    ? parsePositiveInt("AMADEUS_DS_WEB_TOOLS_TIMEOUT_MS", 20_000)
    : undefined;

  const {
    baseConfig: providerConfig,
    nativeConfig,
    requestedNativeWebSearch,
    contextWindow,
  } = buildProviderConfig();
  let dsWebHandleRef: DsWebToolsPluginHandle | null = null;
  const isNativeWebSearchEffective = (): boolean => {
    if (!requestedNativeWebSearch || !nativeConfig) return false;
    const status = dsWebHandleRef?.getStatus();
    if (status?.active && status.registeredTools.includes(DS_WEB_SEARCH_TOOL_NAME)) {
      return false;
    }
    return true;
  };
  const providerWithoutNative = createModelProvider(providerConfig);
  const providerWithNative = nativeConfig ? createModelProvider(nativeConfig) : null;
  const provider = createSwitchableNativeSearchProvider(
    providerWithoutNative,
    providerWithNative,
    isNativeWebSearchEffective,
  );

  const workspaceDir = process.cwd();
  const dataPaths = resolveTuiDataPaths({});
  const {
    tuiDataDir,
    sessionId,
    sessionDir,
    mindDataDir,
    schedulerDataDir,
    browserProfileDir,
    browserDownloadDir,
    mcpConfigPath,
    mcpTokenPath,
  } = dataPaths;
  await mkdir(sessionDir, { recursive: true });
  await mkdir(tuiDataDir, { recursive: true });

  const pathPolicy = buildTuiPathPolicy(workspaceDir, dataPaths);

  let controllerRef: TuiController | null = null;
  const plugins: HostPlugin[] = [];
  const disabledPlugins: string[] = [];

  let mindHandle: MindPluginHandle | null = null;
  let mcpHandle: McpPluginHandle | null = null;
  let herdrHandle: HerdrPluginHandle | null = null;
  let schedulerHandle: SchedulerHandle | null = null;
  let detachScheduler: (() => void) | null = null;

  mindHandle = createMindPluginWithHandle({
    dataDir: mindDataDir,
    modelProvider: provider,
    initialToggles: {
      injectSoul: parseBool("AMADEUS_MIND_INJECT_SOUL", true),
      injectMemory: parseBool("AMADEUS_MIND_INJECT_MEMORY", true),
      autoDaydream: parseBool("AMADEUS_MIND_AUTO_DAYDREAM", true),
      indexExternalSessions: parseBool("AMADEUS_MIND_INDEX_EXTERNAL_SESSIONS", true),
    },
  });
  plugins.push(mindHandle.plugin);
  if (!parseBool("AMADEUS_MIND_ENABLED", true)) {
    disabledPlugins.push("mind");
  }

  let mcpServers = [] as Awaited<ReturnType<typeof loadMcpConfigFile>>["servers"];
  try {
    const loaded = await loadMcpConfigFile(mcpConfigPath);
    mcpServers = loaded.servers;
  } catch {
    mcpServers = [];
  }
  mcpHandle = createMcpPluginWithHandle({
    servers: mcpServers,
    tokenStore: new FileMcpTokenStore(mcpTokenPath),
    oauthInteraction: {
      openAuthorizationUrl: async (url, serverId) => {
        controllerRef?.pushMcpAuthPrompt({
          serverId,
          verificationUrl: url,
        });
        await openSafeExternalUrl(url);
      },
      showDeviceCode: (prompt) => {
        controllerRef?.pushMcpAuthPrompt({
          serverId: prompt.serverId,
          verificationUrl: prompt.verificationUriComplete ?? prompt.verificationUri,
          userCode: prompt.userCode,
          expiresAtMs: Date.now() + prompt.expiresInSec * 1000,
        });
      },
    },
  });
  plugins.push(mcpHandle.plugin);
  if (!parseBool("AMADEUS_MCP_ENABLED", true)) {
    disabledPlugins.push("mcp");
  }

  const browserExecutable = process.env["AMADEUS_BROWSER_EXECUTABLE"]?.trim();
  const browserBundle = createBrowserPluginWithHandle({
    cdp: {
      ...(browserExecutable ? { executablePath: browserExecutable } : {}),
      profileDir: browserProfileDir,
      defaultMode: parseBool("AMADEUS_BROWSER_HEADLESS", true) ? "headless" : "headed",
      download: { downloadDir: browserDownloadDir },
      pathPolicy,
    },
    pathPolicy,
  });
  plugins.push(browserBundle.plugin);
  if (!parseBool("AMADEUS_BROWSER_ENABLED", true)) {
    disabledPlugins.push("browser");
  }

  const herdrBundle = createHerdrPluginWithHandle({
    sessionId,
    pathPolicy,
  });
  herdrHandle = herdrBundle.handle;
  plugins.push(herdrBundle.plugin);
  if (!parseBool("AMADEUS_HERDR_ENABLED", true)) {
    disabledPlugins.push("herdr");
  }

  const schedulerBundle = createSchedulerPluginWithHandle({
    dataDir: schedulerDataDir,
    sessionId,
  });
  schedulerHandle = schedulerBundle.handle;
  plugins.push(schedulerBundle.plugin);
  if (!parseBool("AMADEUS_SCHEDULER_ENABLED", true)) {
    disabledPlugins.push("scheduler");
  }

  const dsWebBundle = createDsWebToolsPluginWithHandle({
    ...(dsWebApiKey.length > 0 ? { apiKey: dsWebApiKey } : {}),
    ...(dsWebBaseUrl ? { baseUrl: dsWebBaseUrl } : {}),
    ...(dsWebTimeoutMs !== undefined ? { timeoutMs: dsWebTimeoutMs } : {}),
    ...(dsWebLocalization ? { localization: dsWebLocalization } : {}),
    conflictPolicy: dsWebConflictPolicy,
    nativeCapabilities: {
      webSearch: requestedNativeWebSearch,
      webFetch: false,
    },
    ...(dsWebAllowedDomains || dsWebDenyDomains
      ? {
          policy: {
            ...(dsWebAllowedDomains ? { allowedDomains: dsWebAllowedDomains } : {}),
            ...(dsWebDenyDomains ? { denyDomains: dsWebDenyDomains } : {}),
          },
        }
      : {}),
  });
  dsWebHandleRef = dsWebBundle;
  plugins.push(dsWebBundle.plugin);
  if (!dsWebEnabled) {
    disabledPlugins.push("ds-web-tools");
  }

  const permissionMode = parsePermissionMode(process.env["AMADEUS_PERMISSION_MODE"]);

  const host = createDefaultSessionHost({
    sessionId,
    sessionDir,
    workspaceDir,
    provider,
    prefixProvider: () => [{ text: CORE_SYSTEM_PROMPT }],
    permissionPolicy: { mode: permissionMode, deny: [], ask: [], allow: [] },
    pathPolicy,
    contextPressure: {
      contextWindow,
      maxOutputTokens: providerConfig.maxOutputTokens ?? 4_096,
    },
    loopGuard: {
      maxTotalTokens: contextWindow * 4,
      maxConsecutiveDuplicates: 3,
    },
    plugins,
    disabledPlugins,
  });

  const ports = createTuiPortRegistry({
    getMind: () => bindMindPort(() => mindHandle),
    getMcp: () =>
      bindMcpPort(
        () => mcpHandle,
        (serverId, enabled) => persistMcpServerEnabledToFile(mcpConfigPath, serverId, enabled),
      ),
    getHerdr: () => bindHerdrPort(() => herdrHandle),
    getScheduler: () => bindSchedulerPort(() => schedulerHandle),
    pluginControl: {
      setPluginEnabled: (name, enabled) => host.setPluginEnabled(name, enabled, { channel: "cli" }),
      reloadPlugins: async () => "已刷新当前插件状态",
    },
  });

  const isInteractiveTerminal = Boolean(process.stdout.isTTY || process.stdin.isTTY);
  const reducedMotion =
    process.env["AMADEUS_TUI_REDUCED_MOTION"] === "1" || !isInteractiveTerminal;

  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    exitSignals: [],
    useMouse: true,
    screenMode: "alternate-screen",
    targetFps: 30,
  });

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      detachScheduler?.();
      detachScheduler = null;
      try {
        host.abort();
      } catch {
        void 0;
      }
      if (controllerRef) {
        await withBoundedTimeout(controllerRef.dispose().catch(() => undefined), 1_000);
      }
      await withBoundedTimeout(host.stop().catch(() => undefined), 5_000);
      try {
        renderer.destroy();
      } catch {
        void 0;
      }
      await withBoundedTimeout(renderer.closed.catch(() => undefined), 1_000);
    })();
    return cleanupPromise;
  };

  let shutdownStarted = false;
  let exitCodeToUse = 0;
  const registeredSignals: NodeJS.Signals[] = [];

  const detachProcessListeners = (): void => {
    for (const sig of registeredSignals) {
      try {
        process.off(sig, onSignal);
      } catch {
        void 0;
      }
    }
    registeredSignals.length = 0;
    process.off("uncaughtException", onFatalError);
    process.off("unhandledRejection", onFatalError);
  };

  const shutdown = async (exitCode = 0): Promise<void> => {
    if (exitCode !== 0) {
      exitCodeToUse = exitCode;
    }
    if (shutdownStarted) {
      await cleanup();
      return;
    }
    shutdownStarted = true;
    await cleanup();
    detachProcessListeners();
    process.exit(exitCodeToUse);
  };

  const onSignal = (): void => {
    void shutdown(0);
  };

  const onFatalError = (error: unknown): void => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`[amadeus-tui] 异常退出: ${message}\n`);
    void shutdown(1);
  };

  for (const sig of EXIT_SIGNALS) {
    try {
      process.on(sig, onSignal);
      registeredSignals.push(sig);
    } catch {
      void 0;
    }
  }
  process.on("uncaughtException", onFatalError);
  process.on("unhandledRejection", onFatalError);

  try {
    controllerRef = createTuiApp({
      renderer,
      host,
      ports,
      tuiDataDir,
      terminalStdout: process.stdout,
      reducedMotion,
      onBeforeStartHost: () => {
        detachScheduler = schedulerBundle.attachHost(host);
      },
      onExit: () => shutdown(0),
    });
    await controllerRef.start();
  } catch (error) {
    await cleanup();
    detachProcessListeners();
    throw error;
  }
}

if (import.meta.main) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[amadeus-tui] 启动失败: ${message}\n`);
    process.exit(1);
  });
}
