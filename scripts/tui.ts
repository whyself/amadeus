import { createCliRenderer, EditBuffer, ResourceContext } from "@opentui/core";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  createDefaultSessionHost,
  createHerdrPluginWithHandle,
  createMcpPluginWithHandle,
  createMindPluginWithHandle,
  createPlatformAttachmentOpener,
  createSchedulerPluginWithHandle,
  FileMcpTokenStore,
  getMemoryPath,
  getRuntimeDir,
  getSoulPath,
  getTopicsDir,
  loadMcpConfigFile,
  resolveDefaultMindDataDir,
  resolveDefaultSchedulerDataDir,
} from "../src/index.ts";
import type {
  DsWebToolsConflictPolicy,
  HerdrPluginHandle,
  HostPlugin,
  McpPluginHandle,
  MindPluginHandle,
  PathPolicyConfig,
  PermissionMode,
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
import type { ClipboardWorkerResponse } from "../src/tui/platform/clipboard-worker.ts";
import { createFilePreferencesStore } from "../src/tui/platform/storage.ts";
import {
  resolveDefaultAmadeusIconPath,
  resolveWinToastWorkerUrl,
  type WindowsToastWorkerResponse,
} from "../src/tui/platform/win-toast.ts";
import { openSafeExternalUrl, resolveClipboardWorkerUrl } from "../src/tui/platform/windows.ts";
import { assembleModelRuntime } from "./model-assembly.ts";
import {
  AMADEUS_VERSION,
  formatTuiHelpText,
  parseTuiCliAction,
  type TuiCliAction,
} from "./tui-cli.ts";

export { AMADEUS_VERSION, formatTuiHelpText, parseTuiCliAction, type TuiCliAction };

const CORE_SYSTEM_PROMPT = [
  "你是 Amadeus，一个 Windows 原生个人助手。",
  "除非用户指定其他语言，默认使用简洁的简体中文回复。",
  "始终以当前声明的工具定义为准，涉及本地文件、当前时间、MCP 服务、网页浏览、外部编程助手或定时任务时直接调用可用工具。",
  "注重与用户的交流感，保持对话轻快及时，不要为了硬扛复杂耗时任务让用户久等；遇到多步排查、批量处理或重型工程任务时，先简明说明思路并经用户同意后交由外部 Agent 异步负责，你继续留在主会话与用户沟通跟进。",
  "你每轮回复结束即进入休眠，不会后台自检或自动醒来；严禁在未成功建立有效触发器或定时任务前向用户承诺“我会继续盯着 / 好了马上通知你 / 一有结果转给你”等空头承诺；若未建立订阅，必须诚实说明不会自动醒来。",
  "你运行在纯文本终端界面中，无法直接向用户展示图片；需要用户查看截图、二维码或本地文件时，必须在回复中给出可 Ctrl+Click 打开的 Markdown 链接（如 [说明](C:/绝对路径)）。",
  "临时草稿、中间转换文件、一次性脚本与非交付截图等中间产物一律写入环境声明的临时目录（scratch_dir），严禁散落在工作区根目录或源码目录；任务完成后主动用 trash_file 清理不再需要的临时文件；调用浏览器截图时若无指定交付路径，优先使用浏览器默认输出目录或写入 scratch_dir。",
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

export function resolveInitialPermissionMode(
  envRaw: string | undefined,
  savedMode?: PermissionMode,
): PermissionMode {
  const trimmed = envRaw?.trim();
  let envMode: PermissionMode | undefined;
  if (trimmed && trimmed.length > 0) {
    if (trimmed !== "default" && trimmed !== "full_access") {
      throw new Error(`Invalid AMADEUS_PERMISSION_MODE "${trimmed}".`);
    }
    envMode = trimmed;
  }
  if (savedMode === "default" || savedMode === "full_access") {
    return savedMode;
  }
  return envMode ?? "default";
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
    mcpConfigPath,
    pluginsConfigPath,
    mcpTokenPath,
  };
}

export function resolveScratchDir(
  workspaceDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env["AMADEUS_SCRATCH_DIR"]?.trim();
  if (custom && custom.length > 0) {
    return path.resolve(workspaceDir, custom);
  }
  return path.join(path.resolve(workspaceDir), ".tmp");
}

export function buildTuiPathPolicy(
  workspaceDir: string,
  paths: ResolvedTuiDataPaths,
  modelsConfigPath?: string,
  scratchDir?: string,
): PathPolicyConfig {
  const tokenDir = path.dirname(paths.mcpTokenPath);
  const isDedicatedSecretsDir = path.basename(tokenDir).toLowerCase() === "secrets";
  const resolvedWorkspace = path.resolve(workspaceDir);
  const allowedRoots = new Set<string>([resolvedWorkspace]);
  if (scratchDir && scratchDir.trim().length > 0) {
    allowedRoots.add(path.resolve(scratchDir));
  }
  const extraDenyPaths = new Set<string>([
    path.join(paths.dataDir, "sessions"),
    paths.tuiDataDir,
    path.join(paths.dataDir, "browser-profile"),
    ...(modelsConfigPath ? [modelsConfigPath] : []),
    paths.mcpConfigPath,
    path.join(paths.dataDir, "mcp.json"),
    paths.pluginsConfigPath,
    path.join(paths.dataDir, "plugins.yaml"),
    paths.mcpTokenPath,
    ...(isDedicatedSecretsDir ? [tokenDir] : []),
    getRuntimeDir(paths.mindDataDir),
    getSoulPath(paths.mindDataDir),
    getMemoryPath(paths.mindDataDir),
    getTopicsDir(paths.mindDataDir),
    paths.schedulerDataDir,
  ]);
  return {
    allowedRoots: [...allowedRoots],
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

function parseModelsConfigArg(argv: readonly string[] = process.argv.slice(2)): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--models-config" && argv[i + 1]) {
      return argv[i + 1];
    }
    if (arg?.startsWith("--models-config=")) {
      return arg.slice("--models-config=".length);
    }
  }
  return undefined;
}

export interface TuiRuntimeSelfCheckReport {
  readonly ok: boolean;
  readonly version: string;
  readonly opentuiNative: boolean;
  readonly opentuiLibPath: string | null;
  readonly iconPath: string;
  readonly iconExists: boolean;
  readonly attachmentWorker: boolean;
  readonly clipboardWorker: boolean;
  readonly toastWorker: boolean;
}

function probeWorkerRoundtrip<Req, Res>(
  workerUrl: string,
  payload: Req,
  predicate: (response: Res) => boolean,
  timeoutMs = 4_000,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let worker: Worker | null = null;
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        worker?.terminate();
      } catch {
        void 0;
      }
      worker = null;
      resolve(ok);
    };
    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    try {
      worker = new Worker(workerUrl);
      worker.onmessage = (event: MessageEvent<Res>) => {
        finish(predicate(event.data));
      };
      worker.onerror = () => {
        finish(false);
      };
      worker.postMessage(payload);
    } catch {
      finish(false);
    }
  });
}

export async function runTuiRuntimeSelfCheck(): Promise<TuiRuntimeSelfCheckReport> {
  let opentuiNative = false;
  const ctx = new ResourceContext({ objectCapacity: 16, renderCellsMax: 256 });
  try {
    const eb = EditBuffer.create("unicode", ctx);
    try {
      eb.setText("Amadeus");
      opentuiNative = eb.getText() === "Amadeus";
    } finally {
      eb.destroy();
    }
  } finally {
    ctx.destroy();
  }

  const iconPath = resolveDefaultAmadeusIconPath();
  const iconExists = existsSync(iconPath);

  let attachmentWorker = false;
  if (iconExists) {
    const opener = createPlatformAttachmentOpener();
    try {
      const handle = await opener.open(iconPath, { maxBytes: 128 * 1024 });
      try {
        const bytes = await handle.readWithLimit(128 * 1024);
        attachmentWorker =
          handle.isFile &&
          bytes.byteLength > 8 &&
          bytes[0] === 0x89 &&
          bytes[1] === 0x50 &&
          bytes[2] === 0x4e &&
          bytes[3] === 0x47;
      } finally {
        await handle.close();
      }
    } finally {
      await opener.close?.();
    }
  }

  const clipboardWorker =
    process.platform !== "win32"
      ? true
      : await probeWorkerRoundtrip<
          { readonly id: number; readonly action: "write"; readonly text: string },
          ClipboardWorkerResponse
        >(
          resolveClipboardWorkerUrl(),
          { id: 7, action: "write", text: "" },
          (res) => res?.id === 7 && res.written === false,
        );

  const toastWorker =
    process.platform !== "win32"
      ? true
      : await probeWorkerRoundtrip<
          {
            readonly id: number;
            readonly aumid: string;
            readonly displayName: string;
            readonly xml: string;
          },
          WindowsToastWorkerResponse
        >(
          resolveWinToastWorkerUrl(),
          { id: 8, aumid: "", displayName: "Amadeus", xml: "<toast/>" },
          (res) =>
            res?.id === 8 &&
            res.ok === false &&
            (res.reason === "invalid_aumid" || res.reason === "suppressed_in_test_env"),
        );

  const ok =
    opentuiNative && iconExists && attachmentWorker && clipboardWorker && toastWorker;

  return {
    ok,
    version: AMADEUS_VERSION,
    opentuiNative,
    opentuiLibPath: process.env["OPENTUI_LIB_PATH"]?.trim() || null,
    iconPath,
    iconExists,
    attachmentWorker,
    clipboardWorker,
    toastWorker,
  };
}

export async function runTuiMain(): Promise<void> {
  const cliAction = parseTuiCliAction(process.argv.slice(2));
  if (cliAction === "version") {
    process.stdout.write(`${AMADEUS_VERSION}\n`);
    return;
  }
  if (cliAction === "help") {
    process.stdout.write(`${formatTuiHelpText(AMADEUS_VERSION)}\n`);
    return;
  }
  if (cliAction === "self_check") {
    const report = await runTuiRuntimeSelfCheck();
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (!report.ok) {
      throw new Error(`Runtime self-check failed: ${JSON.stringify(report)}`);
    }
    return;
  }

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
  const workspaceDir = process.cwd();
  const scratchDir = resolveScratchDir(workspaceDir);
  const dataPaths = resolveTuiDataPaths({});
  const {
    tuiDataDir,
    sessionId,
    sessionDir,
    mindDataDir,
    schedulerDataDir,
    mcpConfigPath,
    mcpTokenPath,
  } = dataPaths;
  await mkdir(sessionDir, { recursive: true });
  await mkdir(tuiDataDir, { recursive: true });

  const preferencesStore = createFilePreferencesStore(tuiDataDir);
  const savedPrefs = await preferencesStore.load();

  const modelsConfigArg = parseModelsConfigArg()?.trim() || undefined;
  const mindFixedProfileId = process.env["AMADEUS_MIND_MODEL_PROFILE"]?.trim() || undefined;
  const modelRuntime = await assembleModelRuntime({
    env: process.env,
    ...(modelsConfigArg ? { configPath: path.resolve(modelsConfigArg) } : {}),
    ...(savedPrefs.lastModelProfileId ? { preferredProfileId: savedPrefs.lastModelProfileId } : {}),
    ...(savedPrefs.lastReasoningEffort
      ? { preferredEffort: savedPrefs.lastReasoningEffort }
      : {}),
    ...(mindFixedProfileId ? { mindFixedProfileId } : {}),
    dsWeb: {
      enabled: dsWebEnabled,
      apiKey: dsWebApiKey,
      ...(dsWebBaseUrl ? { baseUrl: dsWebBaseUrl } : {}),
      ...(dsWebTimeoutMs !== undefined ? { timeoutMs: dsWebTimeoutMs } : {}),
      ...(dsWebLocalization ? { localization: dsWebLocalization } : {}),
      conflictPolicy: dsWebConflictPolicy,
      ...(dsWebAllowedDomains ? { allowedDomains: dsWebAllowedDomains } : {}),
      ...(dsWebDenyDomains ? { denyDomains: dsWebDenyDomains } : {}),
    },
  });

  const pathPolicy = buildTuiPathPolicy(
    workspaceDir,
    dataPaths,
    modelRuntime.configPath,
    scratchDir,
  );

  let controllerRef: TuiController | null = null;
  const plugins: HostPlugin[] = [];
  const disabledPlugins: string[] = [];

  let mindHandle: MindPluginHandle | null = null;
  let mcpHandle: McpPluginHandle | null = null;
  let herdrHandle: HerdrPluginHandle | null = null;
  let schedulerHandle: SchedulerHandle | null = null;

  mindHandle = createMindPluginWithHandle({
    dataDir: mindDataDir,
    modelProvider: modelRuntime.mindModelProvider,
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

  plugins.push(modelRuntime.dsWebBundle.plugin);
  if (!dsWebEnabled) {
    disabledPlugins.push("ds-web-tools");
  }

  const permissionMode = resolveInitialPermissionMode(
    process.env["AMADEUS_PERMISSION_MODE"],
    savedPrefs.permissionMode,
  );

  const host = createDefaultSessionHost({
    sessionId,
    sessionDir,
    workspaceDir,
    scratchDir,
    provider: modelRuntime.initialProvider,
    initialModel: modelRuntime.initialModel,
    modelResolver: modelRuntime.modelResolver,
    onReconcileModelSwitch: modelRuntime.onReconcileModelSwitch,
    prefixProvider: () => [{ text: CORE_SYSTEM_PROMPT }],
    permissionPolicy: { mode: permissionMode, deny: [], ask: [], allow: [] },
    pathPolicy,
    contextPressure: {
      contextWindow: modelRuntime.initialContextWindow,
      maxOutputTokens: modelRuntime.initialMaxOutputTokens,
    },
    loopGuard: {
      maxTotalTokens: modelRuntime.initialContextWindow * 4,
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
    enableMouseMovement: true,
    screenMode: "alternate-screen",
    targetFps: 30,
  });

  let hostStopPromise: Promise<void> | null = null;
  const stopHostOnce = (): Promise<void> => {
    if (hostStopPromise) return hostStopPromise;
    hostStopPromise = (async () => {
      try {
        host.abort();
      } catch {
        void 0;
      }
      await host.stop().catch(() => undefined);
    })();
    return hostStopPromise;
  };

  let terminalClosedPromise: Promise<void> | null = null;
  const closeTerminalOnce = (): Promise<void> => {
    if (terminalClosedPromise) return terminalClosedPromise;
    terminalClosedPromise = (async () => {
      controllerRef?.skipExitAnimation();
      if (controllerRef) {
        await withBoundedTimeout(controllerRef.dispose().catch(() => undefined), 1_000);
      }
      try {
        renderer.destroy();
      } catch {
        void 0;
      }
      await withBoundedTimeout(renderer.closed.catch(() => undefined), 1_000);
    })();
    return terminalClosedPromise;
  };

  const cleanup = async (boundedHostWait: boolean): Promise<void> => {
    const hostStopping = stopHostOnce();
    await closeTerminalOnce();
    if (boundedHostWait) {
      await withBoundedTimeout(hostStopping, 5_000);
    } else {
      await hostStopping;
    }
  };

  let shutdownStarted = false;
  let forceBoundedExit = false;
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

  const shutdown = async (exitCode = 0, boundedHostWait = false): Promise<void> => {
    if (exitCode !== 0) {
      exitCodeToUse = exitCode;
    }
    if (boundedHostWait) {
      forceBoundedExit = true;
    }
    if (shutdownStarted) {
      if (forceBoundedExit) {
        await cleanup(true);
        detachProcessListeners();
        process.exit(exitCodeToUse);
      }
      return;
    }
    shutdownStarted = true;
    await cleanup(forceBoundedExit);
    detachProcessListeners();
    process.exit(exitCodeToUse);
  };

  const onSignal = (): void => {
    void shutdown(0, true);
  };

  const onFatalError = (error: unknown): void => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`[amadeus-tui] 异常退出: ${message}\n`);
    void shutdown(1, true);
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
      preferencesStore,
      terminalStdout: process.stdout,
      reducedMotion,
      onPrepareExit: () => {
        void stopHostOnce();
      },
      onExit: () => shutdown(0, false),
    });
    await controllerRef.start();
  } catch (error) {
    await cleanup(true);
    detachProcessListeners();
    throw error;
  }
}

if (import.meta.main) {
  runTuiMain().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[amadeus-tui] 启动失败: ${message}\n`);
    process.exit(1);
  });
}
