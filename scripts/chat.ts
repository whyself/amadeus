import { YAML } from "bun";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import {
  createBrowserPlugin,
  createDefaultSessionHost,
  createDsWebToolsPluginWithHandle,
  createHerdrPlugin,
  createMcpPlugin,
  createMindPlugin,
  createModelProvider,
  createSchedulerPluginWithHandle,
  DEFAULT_DS_WEB_TOOLS_BASE_URL,
  DS_WEB_FETCH_TOOL_NAME,
  DS_WEB_SEARCH_TOOL_NAME,
  FileMcpTokenStore,
  formatIsoDate,
  getMemoryPath,
  getRuntimeDir,
  getSoulPath,
  getTopicsDir,
  loadMcpConfigFile,
  MCP_CALL_TOOL_NAME,
  parseLeadingCommand,
  ProviderError,
  resolveDefaultDownloadDir,
  resolveDefaultMindDataDir,
  resolveDefaultModelsConfigPath,
  sanitizeTerminalAndMetaText,
  totalInputTokens,
  validateDsWebBaseUrl,
  validateDsWebPolicyConfig,
} from "../src/index.ts";
import type {
  AnthropicNativeWebToolsDialect,
  ApprovalRequestView,
  BrowserTabGroupColor,
  DsWebToolsConflictPolicy,
  DsWebToolsPluginHandle,
  HostEvent,
  HostPlugin,
  HostSubscription,
  LlmUsage,
  LoadedMcpConfig,
  ModelProvider,
  ModelProviderConfig,
  PathPolicyConfig,
  PermissionMode,
  PermissionPolicyConfig,
  PluginMeta,
  ProviderProtocol,
  SessionHost,
  UserAttachment,
} from "../src/index.ts";

const IMAGE_ATTACHMENT_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const CLI_BUILTIN_COMMANDS: readonly string[] = ["/stop", "/abort", "/new", "/exit", "/quit"];
const PERMISSION_MODES: readonly string[] = ["default", "full_access"];
const PLUGINS_SUBCOMMANDS: readonly string[] = [
  "list",
  "enable",
  "disable",
  "config",
  "set",
  "reload",
  "init",
];
const MCP_SUBCOMMANDS: readonly string[] = [
  "status",
  "login",
  "logout",
  "reconnect",
  "enable",
  "disable",
  "tools",
];
const BROWSER_SUBCOMMANDS: readonly string[] = [
  "status",
  "open",
  "headed",
  "headless",
  "tabs",
  "close",
];
const MIND_SUBCOMMANDS: readonly string[] = ["status", "sync", "toggle"];
const MIND_TOGGLE_TARGETS: readonly string[] = ["soul", "memory", "daydream", "external"];
const DSWEB_SUBCOMMANDS: readonly string[] = ["status"];
const DS_WEB_CONFLICT_POLICIES: readonly DsWebToolsConflictPolicy[] = [
  "yield_to_native",
  "force_plugin",
];
const BROWSER_GROUP_COLORS: readonly BrowserTabGroupColor[] = [
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
];
const BROWSER_GROUP_COLOR_SET = new Set<BrowserTabGroupColor>(BROWSER_GROUP_COLORS);
const BROWSER_MODES: readonly ("headless" | "headed")[] = ["headless", "headed"];
const BOOLEAN_LITERAL_VALUES: readonly string[] = ["true", "false"];
const PLUGIN_CONFIG_KEYS: Readonly<Record<CliPluginId, readonly string[]>> = {
  mind: ["dataDir", "injectSoul", "injectMemory", "autoDaydream", "indexExternalSessions"],
  mcp: ["configFile"],
  browser: [
    "defaultMode",
    "groupColor",
    "profileDir",
    "downloadDir",
    "executablePath",
    "allowedDomains",
    "allowPrivateNetwork",
  ],
  "ds-web-tools": [
    "conflictPolicy",
    "allowedDomains",
    "denyDomains",
    "localization",
  ],
};
const AT_TRAILING_PUNCT_RE = /[.,;:!?)\]}>]+$/;
const AT_STOP_CHAR_RE = /[\s，。；：！？（）【】《》、]/;
const AT_PRECEDING_WORD_RE = /[a-zA-Z0-9._+-]/;

const ANSI_RESET = "\x1b[0m";
const ANSI_DIM = "\x1b[2m";
const ANSI_CYAN = "\x1b[36m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_RED = "\x1b[31m";

const CORE_SYSTEM_PROMPT = [
  "你是 Amadeus，一个 Windows 原生个人助手。",
  "除非用户指定其他语言，默认使用简洁的简体中文回复。",
  "始终以当前声明的工具定义为准（优先于较早轮次的对话假设），涉及本地文件、当前时间、MCP 服务或网页浏览时直接调用可用工具。",
  "你每轮回复结束即进入休眠，不会后台自检或自动醒来；严禁在未成功建立有效触发器或定时任务前向用户承诺“我会继续盯着 / 好了马上通知你 / 一有结果转给你”等空头承诺；若未建立订阅，必须诚实说明不会自动醒来。",
].join("\n");

export type CliPluginId = "mind" | "mcp" | "browser" | "ds-web-tools";

const KNOWN_PLUGIN_IDS: readonly CliPluginId[] = ["mind", "mcp", "browser", "ds-web-tools"];

export interface CliMindPluginConfig {
  readonly dataDir: string;
  readonly injectSoul: boolean;
  readonly injectMemory: boolean;
  readonly autoDaydream: boolean;
  readonly indexExternalSessions: boolean;
}

export interface CliMcpPluginConfig {
  readonly configFile: string;
}

export interface CliBrowserPluginConfig {
  readonly executablePath?: string;
  readonly profileDir: string;
  readonly downloadDir: string;
  readonly defaultMode: "headless" | "headed";
  readonly groupColor: BrowserTabGroupColor;
  readonly allowedDomains?: readonly string[];
  readonly allowPrivateNetwork: boolean;
}

export interface CliDsWebToolsPluginConfig {
  readonly conflictPolicy: DsWebToolsConflictPolicy;
  readonly allowedDomains?: readonly string[];
  readonly denyDomains?: readonly string[];
  readonly localization?: string;
}

export type CliPluginEntry =
  | {
      readonly id: "mind";
      readonly enabled: boolean;
      readonly config: CliMindPluginConfig;
    }
  | {
      readonly id: "mcp";
      readonly enabled: boolean;
      readonly config: CliMcpPluginConfig;
    }
  | {
      readonly id: "browser";
      readonly enabled: boolean;
      readonly config: CliBrowserPluginConfig;
    }
  | {
      readonly id: "ds-web-tools";
      readonly enabled: boolean;
      readonly config: CliDsWebToolsPluginConfig;
    };

export interface CliPluginsConfig {
  readonly plugins: readonly CliPluginEntry[];
}

interface CliArgs {
  readonly sessionName: string;
  readonly dataDir?: string;
  readonly permissionMode?: PermissionMode;
  readonly mcpConfigPath?: string;
  readonly pluginsConfigPath?: string;
  readonly enablePlugins: readonly CliPluginId[];
  readonly disablePlugins: readonly CliPluginId[];
}

interface EnvConfig {
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly modelId: string;
  readonly allowInsecureHttp: boolean;
  readonly sendReasoningContent: boolean;
  readonly requestedNativeWebSearch: boolean;
  readonly requestedNativeWebFetch: boolean;
  readonly nativeWebToolsDialect?: AnthropicNativeWebToolsDialect;
  readonly providerConfig: ModelProviderConfig;
  readonly nativeWebSearch: boolean;
  readonly nativeWebFetch: boolean;
  readonly permissionMode: PermissionMode;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly workspaceDir: string;
  readonly dataDir: string;
  readonly pluginsConfigPath: string;
  readonly mcpConfigPath: string;
  readonly mcpTokenPath: string;
  readonly dsWebApiKey: string;
  readonly dsWebBaseUrl: string;
  readonly dsWebTimeoutMs?: number;
  readonly mindDefaults: {
    readonly enabled: boolean;
    readonly config: CliMindPluginConfig;
  };
  readonly browserDefaults: {
    readonly enabled: boolean;
    readonly config: CliBrowserPluginConfig;
  };
  readonly mcpDefaults: {
    readonly enabled: boolean;
    readonly config: CliMcpPluginConfig;
  };
  readonly dsWebDefaults: {
    readonly enabled: boolean;
    readonly config: CliDsWebToolsPluginConfig;
  };
}

function isCliPluginId(raw: string): raw is CliPluginId {
  return raw === "mind" || raw === "mcp" || raw === "browser" || raw === "ds-web-tools";
}

function parseCliPluginId(raw: string, flagName: string): CliPluginId {
  const normalized = raw.trim().toLowerCase();
  if (isCliPluginId(normalized)) return normalized;
  throw new Error(
    `Invalid ${flagName} "${raw}": expected one of ${KNOWN_PLUGIN_IDS.join(" | ")}.`,
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseStrictBoolean(raw: string, label: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  throw new Error(`Invalid boolean for ${label}: expected true/false, got "${raw}".`);
}

function resolveDefaultMcpTokenPath(): string {
  if (process.platform === "win32") {
    const base =
      process.env["LOCALAPPDATA"]?.trim() || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "Amadeus", "secrets", "mcp-auth.json");
  }
  return path.join(os.homedir(), ".config", "amadeus", "secrets", "mcp-auth.json");
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let sessionName = "";
  let dataDir: string | undefined;
  let permissionMode: PermissionMode | undefined;
  let mcpConfigPath: string | undefined;
  let pluginsConfigPath: string | undefined;
  const enablePlugins: CliPluginId[] = [];
  const disablePlugins: CliPluginId[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--session" && argv[i + 1]) {
      sessionName = argv[++i] ?? "";
    } else if (token === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (token?.startsWith("--data-dir=")) {
      dataDir = token.slice("--data-dir=".length);
    } else if (token === "--mode" && argv[i + 1]) {
      const raw = argv[++i];
      if (raw === "default" || raw === "full_access") {
        permissionMode = raw;
      } else {
        throw new Error(`Invalid --mode "${raw}": expected "default" or "full_access".`);
      }
    } else if (token === "--mcp-config" && argv[i + 1]) {
      mcpConfigPath = argv[++i];
    } else if (token === "--plugins-config" && argv[i + 1]) {
      pluginsConfigPath = argv[++i];
    } else if (token === "--enable-plugin" && argv[i + 1]) {
      enablePlugins.push(parseCliPluginId(argv[++i] ?? "", "--enable-plugin"));
    } else if (token === "--disable-plugin" && argv[i + 1]) {
      disablePlugins.push(parseCliPluginId(argv[++i] ?? "", "--disable-plugin"));
    }
  }

  const sanitized = sessionName.replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    sessionName: sanitized.length > 0 ? sanitized : "main",
    ...(dataDir ? { dataDir } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
    ...(pluginsConfigPath ? { pluginsConfigPath } : {}),
    enablePlugins,
    disablePlugins,
  };
}

export function resolveCliDataDir(
  cliDataDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): { readonly dataDir: string; readonly isCustomDataDir: boolean } {
  const raw = cliDataDir?.trim() || env["AMADEUS_DATA_DIR"]?.trim();
  if (raw) {
    return { dataDir: path.resolve(raw), isCustomDataDir: true };
  }
  return { dataDir: path.join(homeDir, ".amadeus"), isCustomDataDir: false };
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
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  return parseStrictBoolean(raw, `environment variable ${key}`);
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

function parseBrowserGroupColor(
  raw: string | undefined,
  label = "AMADEUS_BROWSER_GROUP_COLOR",
): BrowserTabGroupColor {
  const value = raw?.trim().toLowerCase() || "purple";
  if (BROWSER_GROUP_COLOR_SET.has(value as BrowserTabGroupColor)) {
    return value as BrowserTabGroupColor;
  }
  throw new Error(
    `Invalid ${label} "${value}": expected one of ${BROWSER_GROUP_COLORS.join(" | ")}.`,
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

function parseDsWebConflictPolicy(
  raw: string | undefined,
  label = "AMADEUS_DS_WEB_TOOLS_CONFLICT_POLICY",
): DsWebToolsConflictPolicy {
  const value = raw?.trim().toLowerCase() || "yield_to_native";
  if (value === "yield_to_native" || value === "force_plugin") {
    return value;
  }
  throw new Error(
    `Invalid ${label} "${value}": expected one of ${DS_WEB_CONFLICT_POLICIES.join(" | ")}.`,
  );
}

function buildModelProviderConfigFromParts(parts: {
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly modelId: string;
  readonly maxOutputTokens: number;
  readonly allowInsecureHttp: boolean;
  readonly sendReasoningContent: boolean;
  readonly nativeWebSearch: boolean;
  readonly nativeWebFetch: boolean;
  readonly nativeWebToolsDialect?: AnthropicNativeWebToolsDialect;
}): {
  readonly providerConfig: ModelProviderConfig;
  readonly nativeWebSearch: boolean;
  readonly nativeWebFetch: boolean;
} {
  switch (parts.protocol) {
    case "anthropic-messages":
      return {
        providerConfig: {
          protocol: parts.protocol,
          baseUrl: parts.baseUrl,
          apiKey: parts.apiKey,
          modelId: parts.modelId,
          maxOutputTokens: parts.maxOutputTokens,
          ...(parts.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          ...(parts.nativeWebSearch ? { nativeWebSearch: true } : {}),
          ...(parts.nativeWebFetch ? { nativeWebFetch: true } : {}),
          ...(parts.nativeWebToolsDialect
            ? { nativeWebToolsDialect: parts.nativeWebToolsDialect }
            : {}),
        },
        nativeWebSearch: parts.nativeWebSearch,
        nativeWebFetch: parts.nativeWebFetch,
      };
    case "openai-completions":
      if (parts.nativeWebSearch) {
        throw new Error(
          'AMADEUS_NATIVE_WEB_SEARCH=true requires AMADEUS_PROTOCOL="anthropic-messages" or "openai-responses".',
        );
      }
      if (parts.nativeWebFetch) {
        throw new Error(
          'AMADEUS_NATIVE_WEB_FETCH=true requires AMADEUS_PROTOCOL="anthropic-messages".',
        );
      }
      return {
        providerConfig: {
          protocol: parts.protocol,
          baseUrl: parts.baseUrl,
          apiKey: parts.apiKey,
          modelId: parts.modelId,
          maxOutputTokens: parts.maxOutputTokens,
          ...(parts.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          sendReasoningContent: parts.sendReasoningContent,
        },
        nativeWebSearch: false,
        nativeWebFetch: false,
      };
    case "openai-responses":
      if (parts.nativeWebFetch) {
        throw new Error(
          'AMADEUS_NATIVE_WEB_FETCH=true requires AMADEUS_PROTOCOL="anthropic-messages".',
        );
      }
      return {
        providerConfig: {
          protocol: parts.protocol,
          baseUrl: parts.baseUrl,
          apiKey: parts.apiKey,
          modelId: parts.modelId,
          maxOutputTokens: parts.maxOutputTokens,
          ...(parts.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          ...(parts.nativeWebSearch ? { nativeWebSearch: true } : {}),
        },
        nativeWebSearch: parts.nativeWebSearch,
        nativeWebFetch: false,
      };
  }
}

function resolveEffectiveEnvConfig(env: EnvConfig, pluginsConfig: CliPluginsConfig): EnvConfig {
  const dsWebEntry = pluginsConfig.plugins.find((entry) => entry.id === "ds-web-tools");
  const suppressNativeWeb =
    dsWebEntry?.id === "ds-web-tools" &&
    dsWebEntry.enabled &&
    env.dsWebApiKey.length > 0 &&
    dsWebEntry.config.conflictPolicy === "force_plugin";
  const effectiveNativeSearch = suppressNativeWeb ? false : env.requestedNativeWebSearch;
  const effectiveNativeFetch = suppressNativeWeb ? false : env.requestedNativeWebFetch;
  const { providerConfig, nativeWebSearch, nativeWebFetch } = buildModelProviderConfigFromParts({
    protocol: env.protocol,
    baseUrl: env.baseUrl,
    apiKey: env.apiKey,
    modelId: env.modelId,
    maxOutputTokens: env.maxOutputTokens,
    allowInsecureHttp: env.allowInsecureHttp,
    sendReasoningContent: env.sendReasoningContent,
    nativeWebSearch: effectiveNativeSearch,
    nativeWebFetch: effectiveNativeFetch,
    ...(env.nativeWebToolsDialect ? { nativeWebToolsDialect: env.nativeWebToolsDialect } : {}),
  });
  return {
    ...env,
    providerConfig,
    nativeWebSearch,
    nativeWebFetch,
  };
}

export function createDynamicNativeWebSearchProvider(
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

function buildProviderPair(
  env: EnvConfig,
  pluginsConfig: CliPluginsConfig,
): {
  readonly effectiveEnv: EnvConfig;
  readonly withoutNative: ModelProvider;
  readonly withNative: ModelProvider | null;
} {
  const effectiveEnv = resolveEffectiveEnvConfig(env, pluginsConfig);
  const baseBuilt = buildModelProviderConfigFromParts({
    protocol: env.protocol,
    baseUrl: env.baseUrl,
    apiKey: env.apiKey,
    modelId: env.modelId,
    maxOutputTokens: env.maxOutputTokens,
    allowInsecureHttp: env.allowInsecureHttp,
    sendReasoningContent: env.sendReasoningContent,
    nativeWebSearch: false,
    nativeWebFetch: false,
    ...(env.nativeWebToolsDialect ? { nativeWebToolsDialect: env.nativeWebToolsDialect } : {}),
  });
  const withoutNative = createModelProvider(baseBuilt.providerConfig);
  const canEnableNativeSearch =
    env.requestedNativeWebSearch &&
    (env.protocol === "anthropic-messages" || env.protocol === "openai-responses");
  const canEnableNativeFetch =
    env.requestedNativeWebFetch && env.protocol === "anthropic-messages";
  const withNative =
    canEnableNativeSearch || canEnableNativeFetch
      ? createModelProvider(
          buildModelProviderConfigFromParts({
            protocol: env.protocol,
            baseUrl: env.baseUrl,
            apiKey: env.apiKey,
            modelId: env.modelId,
            maxOutputTokens: env.maxOutputTokens,
            allowInsecureHttp: env.allowInsecureHttp,
            sendReasoningContent: env.sendReasoningContent,
            nativeWebSearch: canEnableNativeSearch,
            nativeWebFetch: canEnableNativeFetch,
            ...(env.nativeWebToolsDialect
              ? { nativeWebToolsDialect: env.nativeWebToolsDialect }
              : {}),
          }).providerConfig,
        )
      : null;
  return {
    effectiveEnv,
    withoutNative,
    withNative,
  };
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
  const permissionMode =
    cli.permissionMode ?? parsePermissionMode(process.env["AMADEUS_PERMISSION_MODE"]);
  const workspaceDir = process.cwd();
  const { dataDir, isCustomDataDir } = resolveCliDataDir(cli.dataDir, process.env);
  const pluginsConfigPath = path.resolve(
    cli.pluginsConfigPath ??
      process.env["AMADEUS_PLUGINS_CONFIG"]?.trim() ??
      path.join(dataDir, "plugins.yaml"),
  );
  const mcpConfigPath =
    cli.mcpConfigPath ??
    process.env["AMADEUS_MCP_CONFIG"]?.trim() ??
    path.join(dataDir, "mcp.json");
  const mcpTokenPath =
    process.env["AMADEUS_MCP_TOKEN_STORE"]?.trim() ||
    (isCustomDataDir
      ? path.join(dataDir, "secrets", "mcp-auth.json")
      : resolveDefaultMcpTokenPath());

  const allowInsecureHttp = parseBooleanEnv("AMADEUS_ALLOW_INSECURE_HTTP", false);
  const requestedNativeWebSearch = parseBooleanEnv("AMADEUS_NATIVE_WEB_SEARCH", false);
  const requestedNativeWebFetch = parseBooleanEnv("AMADEUS_NATIVE_WEB_FETCH", false);
  const rawNativeWebDialect = process.env["AMADEUS_NATIVE_WEB_TOOLS_DIALECT"]?.trim();
  let nativeWebToolsDialect: AnthropicNativeWebToolsDialect | undefined;
  if (rawNativeWebDialect) {
    if (protocol !== "anthropic-messages") {
      throw new Error(
        'AMADEUS_NATIVE_WEB_TOOLS_DIALECT requires AMADEUS_PROTOCOL="anthropic-messages".',
      );
    }
    if (rawNativeWebDialect !== "standard" && rawNativeWebDialect !== "deepseek") {
      throw new Error(
        `Invalid AMADEUS_NATIVE_WEB_TOOLS_DIALECT "${rawNativeWebDialect}": expected "standard" or "deepseek".`,
      );
    }
    nativeWebToolsDialect = rawNativeWebDialect;
  }
  const sendReasoningContent = parseBooleanEnv("AMADEUS_SEND_REASONING", false);
  if (protocol === "openai-completions" && requestedNativeWebSearch) {
    throw new Error(
      'AMADEUS_NATIVE_WEB_SEARCH=true requires AMADEUS_PROTOCOL="anthropic-messages" or "openai-responses".',
    );
  }
  if (protocol !== "anthropic-messages" && requestedNativeWebFetch) {
    throw new Error(
      'AMADEUS_NATIVE_WEB_FETCH=true requires AMADEUS_PROTOCOL="anthropic-messages".',
    );
  }

  const dsWebEnabled = parseBooleanEnv("AMADEUS_DS_WEB_TOOLS_ENABLED", true);
  const dsWebApiKey = process.env["AMADEUS_DS_WEB_TOOLS_API_KEY"]?.trim() ?? "";
  const dsWebBaseUrl = validateDsWebBaseUrl(
    process.env["AMADEUS_DS_WEB_TOOLS_BASE_URL"]?.trim() || DEFAULT_DS_WEB_TOOLS_BASE_URL,
  );
  const dsWebConflictPolicy = parseDsWebConflictPolicy(
    process.env["AMADEUS_DS_WEB_TOOLS_CONFLICT_POLICY"],
  );
  const dsWebAllowedDomains = parseCsvList(process.env["AMADEUS_DS_WEB_TOOLS_ALLOWED_DOMAINS"]);
  const dsWebDenyDomains = parseCsvList(process.env["AMADEUS_DS_WEB_TOOLS_DENY_DOMAINS"]);
  validateDsWebPolicyConfig({
    ...(dsWebAllowedDomains ? { allowedDomains: dsWebAllowedDomains } : {}),
    ...(dsWebDenyDomains ? { denyDomains: dsWebDenyDomains } : {}),
  });
  const dsWebLocalization = process.env["AMADEUS_DS_WEB_TOOLS_LOCALIZATION"]?.trim() || undefined;
  const dsWebTimeoutMs = process.env["AMADEUS_DS_WEB_TOOLS_TIMEOUT_MS"]?.trim()
    ? parsePositiveIntEnv("AMADEUS_DS_WEB_TOOLS_TIMEOUT_MS", 20_000)
    : undefined;

  const { providerConfig, nativeWebSearch, nativeWebFetch } = buildModelProviderConfigFromParts({
    protocol,
    baseUrl,
    apiKey,
    modelId,
    maxOutputTokens,
    allowInsecureHttp,
    sendReasoningContent,
    nativeWebSearch: false,
    nativeWebFetch: false,
    ...(nativeWebToolsDialect ? { nativeWebToolsDialect } : {}),
  });

  const mindEnabled = parseBooleanEnv("AMADEUS_MIND_ENABLED", true);
  const mindDataDir =
    process.env["AMADEUS_MIND_DIR"]?.trim() ||
    (isCustomDataDir ? path.join(dataDir, "mind") : resolveDefaultMindDataDir(process.env));
  const mindInjectSoul = parseBooleanEnv("AMADEUS_MIND_INJECT_SOUL", true);
  const mindInjectMemory = parseBooleanEnv("AMADEUS_MIND_INJECT_MEMORY", true);
  const mindAutoDaydream = parseBooleanEnv("AMADEUS_MIND_AUTO_DAYDREAM", true);
  const mindIndexExternalSessions = parseBooleanEnv("AMADEUS_MIND_INDEX_EXTERNAL_SESSIONS", true);
  const mcpEnabled = parseBooleanEnv("AMADEUS_MCP_ENABLED", true);
  const browserEnabled = parseBooleanEnv("AMADEUS_BROWSER_ENABLED", true);
  const browserExecutable = process.env["AMADEUS_BROWSER_EXECUTABLE"]?.trim();
  const browserProfileDir =
    process.env["AMADEUS_BROWSER_PROFILE_DIR"]?.trim() ||
    (isCustomDataDir
      ? path.join(dataDir, "browser-profile")
      : path.join(os.homedir(), ".amadeus", "browser-profile"));
  const browserDownloadDir =
    process.env["AMADEUS_BROWSER_DOWNLOAD_DIR"]?.trim() || resolveDefaultDownloadDir();
  const browserHeadless = parseBooleanEnv("AMADEUS_BROWSER_HEADLESS", true);
  const browserGroupColor = parseBrowserGroupColor(process.env["AMADEUS_BROWSER_GROUP_COLOR"]);
  const browserAllowedDomains = parseCsvList(process.env["AMADEUS_BROWSER_ALLOWED_DOMAINS"]);
  const browserAllowPrivate = parseBooleanEnv("AMADEUS_BROWSER_ALLOW_PRIVATE_NETWORK", false);

  return {
    protocol,
    baseUrl,
    apiKey,
    modelId,
    allowInsecureHttp,
    sendReasoningContent,
    requestedNativeWebSearch,
    requestedNativeWebFetch,
    ...(nativeWebToolsDialect ? { nativeWebToolsDialect } : {}),
    providerConfig,
    nativeWebSearch,
    nativeWebFetch,
    permissionMode,
    contextWindow,
    maxOutputTokens,
    workspaceDir,
    dataDir,
    pluginsConfigPath,
    mcpConfigPath,
    mcpTokenPath,
    dsWebApiKey,
    dsWebBaseUrl,
    ...(dsWebTimeoutMs !== undefined ? { dsWebTimeoutMs } : {}),
    mindDefaults: {
      enabled: mindEnabled,
      config: {
        dataDir: mindDataDir,
        injectSoul: mindInjectSoul,
        injectMemory: mindInjectMemory,
        autoDaydream: mindAutoDaydream,
        indexExternalSessions: mindIndexExternalSessions,
      },
    },
    mcpDefaults: {
      enabled: mcpEnabled,
      config: {
        configFile: mcpConfigPath,
      },
    },
    browserDefaults: {
      enabled: browserEnabled,
      config: {
        ...(browserExecutable ? { executablePath: browserExecutable } : {}),
        profileDir: browserProfileDir,
        downloadDir: browserDownloadDir,
        defaultMode: browserHeadless ? "headless" : "headed",
        groupColor: browserGroupColor,
        ...(browserAllowedDomains ? { allowedDomains: browserAllowedDomains } : {}),
        allowPrivateNetwork: browserAllowPrivate,
      },
    },
    dsWebDefaults: {
      enabled: dsWebEnabled,
      config: {
        conflictPolicy: dsWebConflictPolicy,
        ...(dsWebAllowedDomains ? { allowedDomains: dsWebAllowedDomains } : {}),
        ...(dsWebDenyDomains ? { denyDomains: dsWebDenyDomains } : {}),
        ...(dsWebLocalization ? { localization: dsWebLocalization } : {}),
      },
    },
  };
}

function createDefaultPluginsConfig(env: EnvConfig): CliPluginsConfig {
  const pluginsDir = path.dirname(env.pluginsConfigPath);
  const relMcp = path.relative(pluginsDir, env.mcpDefaults.config.configFile);
  const defaultMcpRef =
    relMcp.length > 0 && !relMcp.startsWith("..") && !path.isAbsolute(relMcp)
      ? `./${relMcp.replaceAll("\\", "/")}`
      : env.mcpDefaults.config.configFile;
  return {
    plugins: [
      {
        id: "mind",
        enabled: env.mindDefaults.enabled,
        config: env.mindDefaults.config,
      },
      {
        id: "mcp",
        enabled: env.mcpDefaults.enabled,
        config: {
          configFile: defaultMcpRef,
        },
      },
      {
        id: "browser",
        enabled: env.browserDefaults.enabled,
        config: env.browserDefaults.config,
      },
      {
        id: "ds-web-tools",
        enabled: env.dsWebDefaults.enabled,
        config: env.dsWebDefaults.config,
      },
    ],
  };
}

export function resolvePluginConfigPath(rawFilePath: string, pluginsConfigPath: string): string {
  const trimmed = rawFilePath.trim();
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  return path.resolve(path.dirname(pluginsConfigPath), trimmed);
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  context: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new Error(
        `Unknown key "${key}" at ${context}. Allowed keys: ${allowed.join(", ")}.`,
      );
    }
  }
}

function parseMindPluginConfigObject(
  raw: unknown,
  fallback: CliMindPluginConfig,
  fieldPath: string,
): CliMindPluginConfig {
  if (raw === undefined) return fallback;
  if (!isPlainRecord(raw)) {
    throw new Error(`Expected object at ${fieldPath}.`);
  }
  assertAllowedKeys(raw, PLUGIN_CONFIG_KEYS.mind, fieldPath);

  let dataDir = fallback.dataDir;
  if (raw["dataDir"] !== undefined) {
    if (typeof raw["dataDir"] !== "string" || raw["dataDir"].trim().length === 0) {
      throw new Error(`Expected non-empty string at ${fieldPath}.dataDir.`);
    }
    dataDir = path.resolve(raw["dataDir"].trim());
  }

  let injectSoul = fallback.injectSoul;
  if (raw["injectSoul"] !== undefined) {
    if (typeof raw["injectSoul"] !== "boolean") {
      throw new Error(`Expected boolean at ${fieldPath}.injectSoul.`);
    }
    injectSoul = raw["injectSoul"];
  }

  let injectMemory = fallback.injectMemory;
  if (raw["injectMemory"] !== undefined) {
    if (typeof raw["injectMemory"] !== "boolean") {
      throw new Error(`Expected boolean at ${fieldPath}.injectMemory.`);
    }
    injectMemory = raw["injectMemory"];
  }

  let autoDaydream = fallback.autoDaydream;
  if (raw["autoDaydream"] !== undefined) {
    if (typeof raw["autoDaydream"] !== "boolean") {
      throw new Error(`Expected boolean at ${fieldPath}.autoDaydream.`);
    }
    autoDaydream = raw["autoDaydream"];
  }

  let indexExternalSessions = fallback.indexExternalSessions;
  if (raw["indexExternalSessions"] !== undefined) {
    if (typeof raw["indexExternalSessions"] !== "boolean") {
      throw new Error(`Expected boolean at ${fieldPath}.indexExternalSessions.`);
    }
    indexExternalSessions = raw["indexExternalSessions"];
  }

  return { dataDir, injectSoul, injectMemory, autoDaydream, indexExternalSessions };
}

function parseMcpPluginConfigObject(
  raw: unknown,
  fallback: CliMcpPluginConfig,
  fieldPath: string,
): CliMcpPluginConfig {
  if (raw === undefined) return fallback;
  if (!isPlainRecord(raw)) {
    throw new Error(`Expected object at ${fieldPath}.`);
  }
  assertAllowedKeys(raw, PLUGIN_CONFIG_KEYS.mcp, fieldPath);
  const rawFile = raw["configFile"];
  if (rawFile === undefined) return fallback;
  if (typeof rawFile !== "string" || rawFile.trim().length === 0) {
    throw new Error(`Expected non-empty string at ${fieldPath}.configFile.`);
  }
  return { configFile: rawFile.trim() };
}

function parseBrowserPluginConfigObject(
  raw: unknown,
  fallback: CliBrowserPluginConfig,
  fieldPath: string,
): CliBrowserPluginConfig {
  if (raw === undefined) return fallback;
  if (!isPlainRecord(raw)) {
    throw new Error(`Expected object at ${fieldPath}.`);
  }
  assertAllowedKeys(raw, PLUGIN_CONFIG_KEYS.browser, fieldPath);

  let defaultMode = fallback.defaultMode;
  if (raw["defaultMode"] !== undefined) {
    if (raw["defaultMode"] === "headless" || raw["defaultMode"] === "headed") {
      defaultMode = raw["defaultMode"];
    } else {
      throw new Error(
        `Invalid ${fieldPath}.defaultMode: expected "headless" | "headed".`,
      );
    }
  }

  let groupColor = fallback.groupColor;
  if (raw["groupColor"] !== undefined) {
    if (typeof raw["groupColor"] !== "string") {
      throw new Error(`Expected string at ${fieldPath}.groupColor.`);
    }
    groupColor = parseBrowserGroupColor(raw["groupColor"], `${fieldPath}.groupColor`);
  }

  let profileDir = fallback.profileDir;
  if (raw["profileDir"] !== undefined) {
    if (typeof raw["profileDir"] !== "string" || raw["profileDir"].trim().length === 0) {
      throw new Error(`Expected non-empty string at ${fieldPath}.profileDir.`);
    }
    profileDir = raw["profileDir"].trim();
  }

  let downloadDir = fallback.downloadDir;
  if (raw["downloadDir"] !== undefined) {
    if (typeof raw["downloadDir"] !== "string" || raw["downloadDir"].trim().length === 0) {
      throw new Error(`Expected non-empty string at ${fieldPath}.downloadDir.`);
    }
    downloadDir = raw["downloadDir"].trim();
  }

  let executablePath = fallback.executablePath;
  if ("executablePath" in raw) {
    if (raw["executablePath"] === undefined || raw["executablePath"] === null || raw["executablePath"] === "") {
      executablePath = undefined;
    } else if (typeof raw["executablePath"] === "string" && raw["executablePath"].trim().length > 0) {
      executablePath = raw["executablePath"].trim();
    } else {
      throw new Error(`Expected non-empty string or null at ${fieldPath}.executablePath.`);
    }
  }

  let allowedDomains = fallback.allowedDomains;
  if ("allowedDomains" in raw) {
    const rawDomains = raw["allowedDomains"];
    if (rawDomains === undefined || rawDomains === null) {
      allowedDomains = undefined;
    } else if (
      Array.isArray(rawDomains) &&
      rawDomains.every((item) => typeof item === "string" && item.trim().length > 0)
    ) {
      const cleaned = rawDomains.map((item) => item.trim());
      allowedDomains = cleaned.length > 0 ? cleaned : undefined;
    } else {
      throw new Error(`Expected array of non-empty strings at ${fieldPath}.allowedDomains.`);
    }
  }

  let allowPrivateNetwork = fallback.allowPrivateNetwork;
  if (raw["allowPrivateNetwork"] !== undefined) {
    if (typeof raw["allowPrivateNetwork"] !== "boolean") {
      throw new Error(`Expected boolean at ${fieldPath}.allowPrivateNetwork.`);
    }
    allowPrivateNetwork = raw["allowPrivateNetwork"];
  }

  return {
    ...(executablePath ? { executablePath } : {}),
    profileDir,
    downloadDir,
    defaultMode,
    groupColor,
    ...(allowedDomains ? { allowedDomains } : {}),
    allowPrivateNetwork,
  };
}

function parseDsWebToolsPluginConfigObject(
  raw: unknown,
  fallback: CliDsWebToolsPluginConfig,
  fieldPath: string,
): CliDsWebToolsPluginConfig {
  if (raw === undefined) return fallback;
  if (!isPlainRecord(raw)) {
    throw new Error(`Expected object at ${fieldPath}.`);
  }
  assertAllowedKeys(raw, PLUGIN_CONFIG_KEYS["ds-web-tools"], fieldPath);

  let conflictPolicy = fallback.conflictPolicy;
  if (raw["conflictPolicy"] !== undefined) {
    if (typeof raw["conflictPolicy"] !== "string") {
      throw new Error(`Expected string at ${fieldPath}.conflictPolicy.`);
    }
    conflictPolicy = parseDsWebConflictPolicy(raw["conflictPolicy"], `${fieldPath}.conflictPolicy`);
  }

  let allowedDomains = fallback.allowedDomains;
  if ("allowedDomains" in raw) {
    const rawDomains = raw["allowedDomains"];
    if (rawDomains === undefined || rawDomains === null) {
      allowedDomains = undefined;
    } else if (
      Array.isArray(rawDomains) &&
      rawDomains.every((item) => typeof item === "string" && item.trim().length > 0)
    ) {
      const cleaned = rawDomains.map((item) => item.trim());
      allowedDomains = cleaned.length > 0 ? cleaned : undefined;
    } else {
      throw new Error(`Expected array of non-empty strings at ${fieldPath}.allowedDomains.`);
    }
  }

  let denyDomains = fallback.denyDomains;
  if ("denyDomains" in raw) {
    const rawDomains = raw["denyDomains"];
    if (rawDomains === undefined || rawDomains === null) {
      denyDomains = undefined;
    } else if (
      Array.isArray(rawDomains) &&
      rawDomains.every((item) => typeof item === "string" && item.trim().length > 0)
    ) {
      const cleaned = rawDomains.map((item) => item.trim());
      denyDomains = cleaned.length > 0 ? cleaned : undefined;
    } else {
      throw new Error(`Expected array of non-empty strings at ${fieldPath}.denyDomains.`);
    }
  }

  validateDsWebPolicyConfig({
    ...(allowedDomains ? { allowedDomains } : {}),
    ...(denyDomains ? { denyDomains } : {}),
  });

  let localization = fallback.localization;
  if ("localization" in raw) {
    if (
      raw["localization"] === undefined ||
      raw["localization"] === null ||
      raw["localization"] === ""
    ) {
      localization = undefined;
    } else if (typeof raw["localization"] === "string" && raw["localization"].trim().length > 0) {
      localization = raw["localization"].trim();
    } else {
      throw new Error(`Expected non-empty string or null at ${fieldPath}.localization.`);
    }
  }

  return {
    conflictPolicy,
    ...(allowedDomains ? { allowedDomains } : {}),
    ...(denyDomains ? { denyDomains } : {}),
    ...(localization ? { localization } : {}),
  };
}

export function parseCliPluginsYaml(
  rawText: string,
  defaults: CliPluginsConfig,
): CliPluginsConfig {
  const parsed: unknown = YAML.parse(rawText);
  if (parsed === null || parsed === undefined) {
    return defaults;
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("Invalid plugins.yaml: root value must be an object with a 'plugins' list.");
  }
  assertAllowedKeys(parsed, ["plugins"], "plugins.yaml");
  const rawPlugins = parsed["plugins"];
  if (!Array.isArray(rawPlugins)) {
    throw new Error("Invalid plugins.yaml: 'plugins' must be an array.");
  }

  const defaultById = new Map<CliPluginId, CliPluginEntry>();
  for (const entry of defaults.plugins) {
    defaultById.set(entry.id, entry);
  }

  const seen = new Set<CliPluginId>();
  const resolved: CliPluginEntry[] = [];

  for (let i = 0; i < rawPlugins.length; i++) {
    const item = rawPlugins[i];
    const itemPath = `plugins[${i}]`;
    if (!isPlainRecord(item)) {
      throw new Error(`Invalid ${itemPath}: expected an object.`);
    }
    assertAllowedKeys(item, ["id", "enabled", "config"], itemPath);
    const rawId = item["id"];
    if (typeof rawId !== "string" || !isCliPluginId(rawId.trim().toLowerCase())) {
      throw new Error(
        `Invalid ${itemPath}.id "${String(rawId)}": expected one of ${KNOWN_PLUGIN_IDS.join(" | ")}.`,
      );
    }
    const id = rawId.trim().toLowerCase() as CliPluginId;
    if (seen.has(id)) {
      throw new Error(`Duplicate plugin entry "${id}" in plugins.yaml.`);
    }
    seen.add(id);

    const fallbackEntry = defaultById.get(id);
    if (!fallbackEntry) {
      throw new Error(`Missing default entry for plugin "${id}".`);
    }

    let enabled = fallbackEntry.enabled;
    if (item["enabled"] !== undefined) {
      if (typeof item["enabled"] !== "boolean") {
        throw new Error(`Expected boolean at ${itemPath}.enabled.`);
      }
      enabled = item["enabled"];
    }

    if (id === "mind" && fallbackEntry.id === "mind") {
      resolved.push({
        id: "mind",
        enabled,
        config: parseMindPluginConfigObject(item["config"], fallbackEntry.config, `${itemPath}.config`),
      });
    } else if (id === "mcp" && fallbackEntry.id === "mcp") {
      resolved.push({
        id: "mcp",
        enabled,
        config: parseMcpPluginConfigObject(item["config"], fallbackEntry.config, `${itemPath}.config`),
      });
    } else if (id === "browser" && fallbackEntry.id === "browser") {
      resolved.push({
        id: "browser",
        enabled,
        config: parseBrowserPluginConfigObject(
          item["config"],
          fallbackEntry.config,
          `${itemPath}.config`,
        ),
      });
    } else if (id === "ds-web-tools" && fallbackEntry.id === "ds-web-tools") {
      resolved.push({
        id: "ds-web-tools",
        enabled,
        config: parseDsWebToolsPluginConfigObject(
          item["config"],
          fallbackEntry.config,
          `${itemPath}.config`,
        ),
      });
    }
  }

  for (const fallbackEntry of defaults.plugins) {
    if (!seen.has(fallbackEntry.id)) {
      resolved.push(fallbackEntry);
    }
  }

  return { plugins: resolved };
}

export function serializeCliPluginsYaml(config: CliPluginsConfig): string {
  const normalized = {
    plugins: config.plugins.map((entry) => {
      if (entry.id === "mind") {
        return {
          id: entry.id,
          enabled: entry.enabled,
          config: {
            dataDir: entry.config.dataDir,
            injectSoul: entry.config.injectSoul,
            injectMemory: entry.config.injectMemory,
            autoDaydream: entry.config.autoDaydream,
            indexExternalSessions: entry.config.indexExternalSessions,
          },
        };
      }
      if (entry.id === "mcp") {
        return {
          id: entry.id,
          enabled: entry.enabled,
          config: {
            configFile: entry.config.configFile,
          },
        };
      }
      if (entry.id === "ds-web-tools") {
        const dsCfg: Record<string, unknown> = {
          conflictPolicy: entry.config.conflictPolicy,
          allowedDomains: entry.config.allowedDomains ? [...entry.config.allowedDomains] : [],
          denyDomains: entry.config.denyDomains ? [...entry.config.denyDomains] : [],
          localization: entry.config.localization ?? null,
        };
        return {
          id: entry.id,
          enabled: entry.enabled,
          config: dsCfg,
        };
      }
      const cfg: Record<string, unknown> = {
        defaultMode: entry.config.defaultMode,
        groupColor: entry.config.groupColor,
        profileDir: entry.config.profileDir,
        downloadDir: entry.config.downloadDir,
        allowPrivateNetwork: entry.config.allowPrivateNetwork,
      };
      if (entry.config.executablePath) {
        cfg["executablePath"] = entry.config.executablePath;
      }
      if (entry.config.allowedDomains && entry.config.allowedDomains.length > 0) {
        cfg["allowedDomains"] = [...entry.config.allowedDomains];
      }
      return {
        id: entry.id,
        enabled: entry.enabled,
        config: cfg,
      };
    }),
  };
  const body = YAML.stringify(normalized, null, 2);
  return body.endsWith("\n") ? body : `${body}\n`;
}

export async function loadCliPluginsConfig(
  filePath: string,
  defaults: CliPluginsConfig,
): Promise<{ readonly config: CliPluginsConfig; readonly existsOnDisk: boolean }> {
  if (!existsSync(filePath)) {
    return { config: defaults, existsOnDisk: false };
  }
  const rawText = await readFile(filePath, "utf8");
  return {
    config: parseCliPluginsYaml(rawText, defaults),
    existsOnDisk: true,
  };
}

export async function saveCliPluginsConfig(
  filePath: string,
  config: CliPluginsConfig,
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.plugins.${process.pid}.${Date.now()}.tmp`);
  const content = serializeCliPluginsYaml(config);
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export function setCliPluginEnabledInConfig(
  config: CliPluginsConfig,
  pluginId: CliPluginId,
  enabled: boolean,
): CliPluginsConfig {
  return {
    plugins: config.plugins.map((entry) =>
      entry.id === pluginId ? { ...entry, enabled } : entry,
    ),
  };
}

export function updateCliPluginSetting(
  config: CliPluginsConfig,
  pluginId: CliPluginId,
  rawKey: string,
  rawValue: string,
): { readonly nextConfig: CliPluginsConfig; readonly summary: string } {
  const key = rawKey.trim();
  const value = rawValue.trim();
  const clearRequested =
    value.length === 0 || value.toLowerCase() === "clear" || value.toLowerCase() === "none";

  const entry = config.plugins.find((item) => item.id === pluginId);
  if (!entry) {
    throw new Error(`Unknown plugin "${pluginId}".`);
  }

  let nextEntry: CliPluginEntry;
  let summary: string;

  if (entry.id === "mind") {
    switch (key) {
      case "dataDir": {
        if (value.length === 0) {
          throw new Error('Setting "mind.dataDir" requires a non-empty directory path.');
        }
        const resolvedDir = path.resolve(value);
        nextEntry = {
          ...entry,
          config: { ...entry.config, dataDir: resolvedDir },
        };
        summary = `mind.dataDir = ${resolvedDir}`;
        break;
      }
      case "injectSoul":
      case "injectMemory":
      case "autoDaydream":
      case "indexExternalSessions": {
        const lowerVal = value.toLowerCase();
        if (lowerVal !== "true" && lowerVal !== "false") {
          throw new Error(`Setting "mind.${key}" must be "true" or "false".`);
        }
        const boolVal = lowerVal === "true";
        nextEntry = {
          ...entry,
          config: { ...entry.config, [key]: boolVal },
        };
        summary = `mind.${key} = ${boolVal}`;
        break;
      }
      default:
        throw new Error(
          `Unknown setting "${key}" for plugin "mind". Supported keys: ${PLUGIN_CONFIG_KEYS.mind.join(", ")}.`,
        );
    }
  } else if (entry.id === "mcp") {
    if (key !== "configFile") {
      throw new Error(
        `Unknown setting "${key}" for plugin "mcp". Supported keys: ${PLUGIN_CONFIG_KEYS.mcp.join(", ")}.`,
      );
    }
    if (value.length === 0) {
      throw new Error('Setting "mcp.configFile" requires a non-empty file path.');
    }
    nextEntry = {
      ...entry,
      config: { configFile: value },
    };
    summary = `mcp.configFile = ${value}`;
  } else if (entry.id === "ds-web-tools") {
    switch (key) {
      case "conflictPolicy": {
        const policy = parseDsWebConflictPolicy(value, "ds-web-tools.conflictPolicy");
        nextEntry = {
          ...entry,
          config: { ...entry.config, conflictPolicy: policy },
        };
        summary = `ds-web-tools.conflictPolicy = ${policy}`;
        break;
      }
      case "allowedDomains": {
        const domains = clearRequested ? undefined : parseCsvList(value);
        validateDsWebPolicyConfig({
          ...(domains ? { allowedDomains: domains } : {}),
          ...(entry.config.denyDomains ? { denyDomains: entry.config.denyDomains } : {}),
        });
        const nextCfg: CliDsWebToolsPluginConfig = {
          conflictPolicy: entry.config.conflictPolicy,
          ...(domains ? { allowedDomains: domains } : {}),
          ...(entry.config.denyDomains ? { denyDomains: entry.config.denyDomains } : {}),
          ...(entry.config.localization ? { localization: entry.config.localization } : {}),
        };
        nextEntry = { ...entry, config: nextCfg };
        summary = domains
          ? `ds-web-tools.allowedDomains = [${domains.join(", ")}]`
          : "ds-web-tools.allowedDomains = []";
        break;
      }
      case "denyDomains": {
        const domains = clearRequested ? undefined : parseCsvList(value);
        validateDsWebPolicyConfig({
          ...(entry.config.allowedDomains ? { allowedDomains: entry.config.allowedDomains } : {}),
          ...(domains ? { denyDomains: domains } : {}),
        });
        const nextCfg: CliDsWebToolsPluginConfig = {
          conflictPolicy: entry.config.conflictPolicy,
          ...(entry.config.allowedDomains ? { allowedDomains: entry.config.allowedDomains } : {}),
          ...(domains ? { denyDomains: domains } : {}),
          ...(entry.config.localization ? { localization: entry.config.localization } : {}),
        };
        nextEntry = { ...entry, config: nextCfg };
        summary = domains
          ? `ds-web-tools.denyDomains = [${domains.join(", ")}]`
          : "ds-web-tools.denyDomains = []";
        break;
      }
      case "localization": {
        const nextCfg: CliDsWebToolsPluginConfig = {
          conflictPolicy: entry.config.conflictPolicy,
          ...(entry.config.allowedDomains ? { allowedDomains: entry.config.allowedDomains } : {}),
          ...(entry.config.denyDomains ? { denyDomains: entry.config.denyDomains } : {}),
          ...(!clearRequested ? { localization: value } : {}),
        };
        nextEntry = { ...entry, config: nextCfg };
        summary = clearRequested
          ? "ds-web-tools.localization = (default)"
          : `ds-web-tools.localization = ${value}`;
        break;
      }
      default:
        throw new Error(
          `Unknown setting "${key}" for plugin "ds-web-tools". Supported keys: ${PLUGIN_CONFIG_KEYS["ds-web-tools"].join(", ")}.`,
        );
    }
  } else {
    switch (key) {
      case "defaultMode": {
        const mode = value.toLowerCase();
        if (mode !== "headless" && mode !== "headed") {
          throw new Error('Setting "browser.defaultMode" must be "headless" or "headed".');
        }
        nextEntry = {
          ...entry,
          config: { ...entry.config, defaultMode: mode },
        };
        summary = `browser.defaultMode = ${mode}`;
        break;
      }
      case "groupColor": {
        const color = parseBrowserGroupColor(value, "browser.groupColor");
        nextEntry = {
          ...entry,
          config: { ...entry.config, groupColor: color },
        };
        summary = `browser.groupColor = ${color}`;
        break;
      }
      case "profileDir": {
        if (value.length === 0) {
          throw new Error('Setting "browser.profileDir" requires a non-empty directory path.');
        }
        nextEntry = {
          ...entry,
          config: { ...entry.config, profileDir: value },
        };
        summary = `browser.profileDir = ${value}`;
        break;
      }
      case "downloadDir": {
        if (value.length === 0) {
          throw new Error('Setting "browser.downloadDir" requires a non-empty directory path.');
        }
        nextEntry = {
          ...entry,
          config: { ...entry.config, downloadDir: value },
        };
        summary = `browser.downloadDir = ${value}`;
        break;
      }
      case "executablePath": {
        const nextCfg: CliBrowserPluginConfig = {
          profileDir: entry.config.profileDir,
          downloadDir: entry.config.downloadDir,
          defaultMode: entry.config.defaultMode,
          groupColor: entry.config.groupColor,
          allowPrivateNetwork: entry.config.allowPrivateNetwork,
          ...(entry.config.allowedDomains ? { allowedDomains: entry.config.allowedDomains } : {}),
          ...(!clearRequested ? { executablePath: value } : {}),
        };
        nextEntry = { ...entry, config: nextCfg };
        summary = clearRequested
          ? "browser.executablePath = (auto-detect)"
          : `browser.executablePath = ${value}`;
        break;
      }
      case "allowedDomains": {
        const domains = clearRequested ? undefined : parseCsvList(value);
        const nextCfg: CliBrowserPluginConfig = {
          ...(entry.config.executablePath ? { executablePath: entry.config.executablePath } : {}),
          profileDir: entry.config.profileDir,
          downloadDir: entry.config.downloadDir,
          defaultMode: entry.config.defaultMode,
          groupColor: entry.config.groupColor,
          allowPrivateNetwork: entry.config.allowPrivateNetwork,
          ...(domains ? { allowedDomains: domains } : {}),
        };
        nextEntry = { ...entry, config: nextCfg };
        summary = domains
          ? `browser.allowedDomains = [${domains.join(", ")}]`
          : "browser.allowedDomains = []";
        break;
      }
      case "allowPrivateNetwork": {
        const parsedBool = parseStrictBoolean(value, "browser.allowPrivateNetwork");
        nextEntry = {
          ...entry,
          config: { ...entry.config, allowPrivateNetwork: parsedBool },
        };
        summary = `browser.allowPrivateNetwork = ${parsedBool}`;
        break;
      }
      default:
        throw new Error(
          `Unknown setting "${key}" for plugin "browser". Supported keys: ${PLUGIN_CONFIG_KEYS.browser.join(", ")}.`,
        );
    }
  }

  return {
    nextConfig: {
      plugins: config.plugins.map((item) => (item.id === pluginId ? nextEntry : item)),
    },
    summary,
  };
}

function applyCliPluginOverrides(
  config: CliPluginsConfig,
  cli: CliArgs,
): CliPluginsConfig {
  let next = config;
  if (cli.mcpConfigPath) {
    next = updateCliPluginSetting(next, "mcp", "configFile", cli.mcpConfigPath).nextConfig;
  }
  for (const id of cli.enablePlugins) {
    next = setCliPluginEnabledInConfig(next, id, true);
  }
  for (const id of cli.disablePlugins) {
    next = setCliPluginEnabledInConfig(next, id, false);
  }
  return next;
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

function isSafeBrowserLaunchUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username.length > 0 || parsed.password.length > 0) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      return host === "127.0.0.1" || host === "::1";
    }
    return false;
  } catch {
    return false;
  }
}

function openSystemBrowser(url: string): void {
  if (!isSafeBrowserLaunchUrl(url)) {
    process.stderr.write(
      `${ANSI_RED}[mcp:oauth] Refused to open unsafe browser URL (only HTTPS is allowed).${ANSI_RESET}\n`,
    );
    return;
  }
  try {
    if (process.platform === "win32") {
      Bun.spawn(["rundll32", "url.dll,FileProtocolHandler", url], {
        stdout: "ignore",
        stderr: "ignore",
      });
    } else if (process.platform === "darwin") {
      Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
    } else {
      Bun.spawn(["xdg-open", url], { stdout: "ignore", stderr: "ignore" });
    }
  } catch {
    void 0;
  }
}

function resolveApprovalDisplayName(req: ApprovalRequestView): string {
  if (req.targetToolName && req.targetToolName.trim().length > 0) {
    return req.targetToolName.trim();
  }
  if (req.toolName === MCP_CALL_TOOL_NAME && typeof req.args["tool"] === "string") {
    const target = req.args["tool"].trim();
    if (target.length > 0) return target;
  }
  return req.toolName;
}

function resolveApprovalMemoryKey(req: ApprovalRequestView): string {
  const name = resolveApprovalDisplayName(req);
  return req.targetDigest ? `${name}@${req.targetDigest}` : name;
}

interface BuiltPluginResult {
  readonly plugin: HostPlugin | null;
  readonly reason?: string;
  readonly mcpServerCount?: number;
  readonly dsWebHandle?: DsWebToolsPluginHandle;
}

async function loadMcpConfigForEntry(
  entry: Extract<CliPluginEntry, { readonly id: "mcp" }>,
  pluginsConfigPath: string,
): Promise<{ readonly config: LoadedMcpConfig | null; readonly resolvedPath: string }> {
  const resolvedPath = resolvePluginConfigPath(entry.config.configFile, pluginsConfigPath);
  if (!existsSync(resolvedPath)) {
    return { config: null, resolvedPath };
  }
  const loaded = await loadMcpConfigFile(resolvedPath, process.env);
  return { config: loaded, resolvedPath };
}

async function buildConfiguredPlugin(
  entry: CliPluginEntry,
  env: EnvConfig,
  provider: ModelProvider,
  pathPolicy: PathPolicyConfig,
): Promise<BuiltPluginResult> {
  if (entry.id === "mind") {
    return {
      plugin: createMindPlugin({
        dataDir: entry.config.dataDir,
        modelProvider: provider,
        trustedChannels: ["cli"],
        initialToggles: {
          injectSoul: entry.config.injectSoul,
          injectMemory: entry.config.injectMemory,
          autoDaydream: entry.config.autoDaydream,
          indexExternalSessions: entry.config.indexExternalSessions,
        },
        onError: (source, error) => {
          const detail = error instanceof Error ? error.message : String(error);
          process.stderr.write(`${ANSI_RED}[${source}] ${detail}${ANSI_RESET}\n`);
        },
      }),
    };
  }
  if (entry.id === "mcp") {
    const { config: mcpConfig, resolvedPath } = await loadMcpConfigForEntry(
      entry,
      env.pluginsConfigPath,
    );
    if (!mcpConfig) {
      return { plugin: null, reason: `config file not found (${resolvedPath})`, mcpServerCount: 0 };
    }
    if (mcpConfig.servers.length === 0) {
      return { plugin: null, reason: `no servers configured (${resolvedPath})`, mcpServerCount: 0 };
    }
    return {
      mcpServerCount: mcpConfig.servers.length,
      plugin: createMcpPlugin({
        servers: mcpConfig.servers,
        initialRedactedSecrets: mcpConfig.redactedSecrets,
        parentEnv: process.env,
        tokenStore: new FileMcpTokenStore(env.mcpTokenPath),
        oauthInteraction: {
          showDeviceCode: (prompt) => {
            const safeUri = isSafeBrowserLaunchUrl(
              prompt.verificationUriComplete ?? prompt.verificationUri,
            )
              ? (prompt.verificationUriComplete ?? prompt.verificationUri)
              : "(blocked unsafe verification URL)";
            process.stdout.write(
              `\n${ANSI_YELLOW}[mcp:oauth] Authorize "${prompt.serverId}" in your browser:\n` +
                `  URL : ${safeUri}\n` +
                `  Code: ${prompt.userCode}\n` +
                `  Waiting up to ${Math.round(prompt.expiresInSec / 60)} min...${ANSI_RESET}\n`,
            );
          },
          openAuthorizationUrl: (url, serverId) => {
            if (!isSafeBrowserLaunchUrl(url)) {
              process.stderr.write(
                `${ANSI_RED}[mcp:oauth] Blocked unsafe authorization URL for "${serverId}".${ANSI_RESET}\n`,
              );
              return;
            }
            process.stdout.write(
              `${ANSI_CYAN}[mcp:oauth] Opening browser for "${serverId}": ${url}${ANSI_RESET}\n`,
            );
            openSystemBrowser(url);
          },
        },
        onError: (source, error) => {
          const detail = error instanceof Error ? error.message : String(error);
          process.stderr.write(`${ANSI_RED}[${source}] ${detail}${ANSI_RESET}\n`);
        },
      }),
    };
  }

  if (entry.id === "ds-web-tools") {
    const canModelUseNativeSearch =
      env.requestedNativeWebSearch &&
      (env.protocol === "anthropic-messages" || env.protocol === "openai-responses");
    const canModelUseNativeFetch =
      env.requestedNativeWebFetch && env.protocol === "anthropic-messages";
    const bundle = createDsWebToolsPluginWithHandle({
      ...(env.dsWebApiKey.length > 0 ? { apiKey: env.dsWebApiKey } : {}),
      baseUrl: env.dsWebBaseUrl,
      ...(env.dsWebTimeoutMs !== undefined ? { timeoutMs: env.dsWebTimeoutMs } : {}),
      ...(entry.config.localization ? { localization: entry.config.localization } : {}),
      conflictPolicy: entry.config.conflictPolicy,
      nativeCapabilities: {
        webSearch: canModelUseNativeSearch,
        webFetch: canModelUseNativeFetch,
      },
      ...(entry.config.allowedDomains || entry.config.denyDomains
        ? {
            policy: {
              ...(entry.config.allowedDomains
                ? { allowedDomains: entry.config.allowedDomains }
                : {}),
              ...(entry.config.denyDomains ? { denyDomains: entry.config.denyDomains } : {}),
            },
          }
        : {}),
      onError: (source, error) => {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`${ANSI_RED}[${source}] ${detail}${ANSI_RESET}\n`);
      },
    });
    return {
      ...(env.dsWebApiKey.length === 0 ? { reason: "API key not configured (standby)" } : {}),
      plugin: bundle.plugin,
      dsWebHandle: bundle,
    };
  }

  return {
    plugin: createBrowserPlugin({
      cdp: {
        ...(entry.config.executablePath ? { executablePath: entry.config.executablePath } : {}),
        profileDir: entry.config.profileDir,
        defaultMode: entry.config.defaultMode,
        tabGroup: {
          enabled: true,
          title: "Amadeus",
          color: entry.config.groupColor,
        },
      },
      policy: {
        ...(entry.config.allowedDomains ? { allowedDomains: entry.config.allowedDomains } : {}),
        allowPrivateNetwork: entry.config.allowPrivateNetwork,
      },
      download: {
        downloadDir: entry.config.downloadDir,
      },
      pathPolicy,
      onError: (source, error) => {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`${ANSI_RED}[${source}] ${detail}${ANSI_RESET}\n`);
      },
    }),
  };
}

export function buildSharedPathPolicy(
  env: Pick<EnvConfig, "pluginsConfigPath" | "mcpConfigPath" | "mcpTokenPath" | "dataDir" | "mindDefaults">,
  pluginsConfig: CliPluginsConfig,
): {
  readonly pathPolicy: PathPolicyConfig;
  readonly protectedMindDataDir: string;
} {
  const tokenDir = path.dirname(env.mcpTokenPath);
  const isDedicatedSecretsDir = path.basename(tokenDir).toLowerCase() === "secrets";
  const extraDenyPaths = new Set<string>([
    env.pluginsConfigPath,
    env.mcpConfigPath,
    env.mcpTokenPath,
    ...(isDedicatedSecretsDir ? [tokenDir] : []),
    path.join(env.dataDir, "mcp-auth.json"),
    path.join(env.dataDir, "sessions"),
    path.join(env.dataDir, "tui"),
    path.join(env.dataDir, "mcp.json"),
    path.join(env.dataDir, "plugins.yaml"),
    resolveDefaultModelsConfigPath(process.env),
  ]);
  const mindEntry = pluginsConfig.plugins.find((entry) => entry.id === "mind");
  const protectedMindDataDir = path.resolve(
    mindEntry?.id === "mind" ? mindEntry.config.dataDir : env.mindDefaults.config.dataDir,
  );
  const protectedWritePaths = new Set<string>([
    path.join(env.dataDir, "sessions"),
    path.join(env.dataDir, "scheduler"),
    getSoulPath(protectedMindDataDir),
    getMemoryPath(protectedMindDataDir),
    getTopicsDir(protectedMindDataDir),
    getRuntimeDir(protectedMindDataDir),
  ]);
  for (const entry of pluginsConfig.plugins) {
    if (entry.id === "mcp") {
      extraDenyPaths.add(resolvePluginConfigPath(entry.config.configFile, env.pluginsConfigPath));
    } else if (entry.id === "browser") {
      extraDenyPaths.add(path.resolve(entry.config.profileDir));
    }
  }
  return {
    protectedMindDataDir,
    pathPolicy: {
      protectedWritePaths: [...protectedWritePaths],
      extraDenyPaths: [...extraDenyPaths],
      extraDenyFilePrefixes: [env.mcpTokenPath],
    },
  };
}

async function buildSessionHost(
  sessionName: string,
  env: EnvConfig,
  provider: ModelProvider,
  pluginsConfig: CliPluginsConfig,
): Promise<{
  readonly host: SessionHost;
  readonly sessionName: string;
  readonly sessionDir: string;
  readonly protectedMindDataDir: string;
  readonly pluginNotes: ReadonlyMap<CliPluginId, string>;
  readonly dsWebHandle?: DsWebToolsPluginHandle;
}> {
  const sessionDir = path.join(env.dataDir, "sessions", sessionName);
  const permissionPolicy: PermissionPolicyConfig = {
    mode: env.permissionMode,
    deny: [],
    ask: [],
    allow: [],
  };
  const extraPlugins: HostPlugin[] = [];
  const disabledPlugins: string[] = [];
  const pluginNotes = new Map<CliPluginId, string>();
  let dsWebHandle: DsWebToolsPluginHandle | undefined;
  const { pathPolicy: sharedPathPolicy, protectedMindDataDir } = buildSharedPathPolicy(
    env,
    pluginsConfig,
  );
  for (const entry of pluginsConfig.plugins) {
    if (entry.id === "mind" && sessionName !== "main") {
      pluginNotes.set("mind", 'bound to "main" session only');
      continue;
    }
    const built = await buildConfiguredPlugin(entry, env, provider, sharedPathPolicy);
    if (built.plugin) {
      extraPlugins.push(built.plugin);
      if (built.dsWebHandle) {
        dsWebHandle = built.dsWebHandle;
      }
      if (!entry.enabled) {
        disabledPlugins.push(entry.id);
      }
      if (entry.id === "mcp" && built.mcpServerCount !== undefined) {
        pluginNotes.set(entry.id, `${built.mcpServerCount} server(s)`);
      } else if (built.reason) {
        pluginNotes.set(entry.id, built.reason);
      }
    } else if (built.reason) {
      pluginNotes.set(entry.id, built.reason);
    }
  }

  const onPluginError = (source: string, error: unknown): void => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${ANSI_RED}[${source}] ${detail}${ANSI_RESET}\n`);
  };

  extraPlugins.push(
    createHerdrPlugin({
      sessionId: sessionName,
      pathPolicy: sharedPathPolicy,
      onError: onPluginError,
    }),
  );

  if (sessionName === "main") {
    const schedulerBundle = createSchedulerPluginWithHandle({
      dataDir: path.join(env.dataDir, "scheduler"),
      sessionId: sessionName,
      onError: onPluginError,
    });
    extraPlugins.push(schedulerBundle.plugin);
  }

  const host = createDefaultSessionHost({
    sessionId: sessionName,
    sessionDir,
    workspaceDir: env.workspaceDir,
    provider,
    prefixProvider: () => [
      { text: CORE_SYSTEM_PROMPT, cacheControl: "ephemeral" },
      {
        text: [
          "<session_environment>",
          `session_started_date: ${formatIsoDate(new Date())}`,
          `os: ${process.platform}`,
          `home_dir: ${os.homedir()}`,
          "</session_environment>",
        ].join("\n"),
        cacheControl: "ephemeral",
      },
    ],
    permissionPolicy,
    pathPolicy: sharedPathPolicy,
    contextPressure: {
      contextWindow: env.contextWindow,
      maxOutputTokens: env.maxOutputTokens,
    },
    loopGuard: {
      maxTotalTokens: env.contextWindow * 4,
      maxConsecutiveDuplicates: 3,
    },
    plugins: extraPlugins,
    ...(disabledPlugins.length > 0 ? { disabledPlugins } : {}),
    onError: onPluginError,
  });
  return {
    host,
    sessionName,
    sessionDir,
    protectedMindDataDir,
    pluginNotes,
    ...(dsWebHandle ? { dsWebHandle } : {}),
  };
}

function formatCompletionPath(raw: string, withAtPrefix: boolean): string {
  const needsQuotes = /\s/.test(raw);
  if (withAtPrefix) {
    return needsQuotes ? `@"${raw}"` : `@${raw}`;
  }
  return needsQuotes ? `"${raw}"` : raw;
}

function listPathCompletions(
  rawPathInput: string,
  workspaceDir: string,
  withAtPrefix: boolean,
): string[] {
  const unquoted =
    rawPathInput.startsWith('"') || rawPathInput.startsWith("'")
      ? rawPathInput.slice(1)
      : rawPathInput;
  const usesBackslash = unquoted.includes("\\") && !unquoted.includes("/");
  const sep = usesBackslash ? "\\" : "/";
  const lastSepIdx = Math.max(unquoted.lastIndexOf("/"), unquoted.lastIndexOf("\\"));
  const dirPart = lastSepIdx >= 0 ? unquoted.slice(0, lastSepIdx + 1) : "";
  const basePrefix = lastSepIdx >= 0 ? unquoted.slice(lastSepIdx + 1) : unquoted;
  const lowerPrefix = basePrefix.toLowerCase();

  const searchDir =
    dirPart.length === 0
      ? path.resolve(workspaceDir)
      : path.isAbsolute(dirPart)
        ? path.resolve(dirPart)
        : path.resolve(workspaceDir, dirPart);

  let entries;
  try {
    entries = readdirSync(searchDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const hits: string[] = [];
  const sorted = [...entries].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
  for (const entry of sorted) {
    if (lowerPrefix.length > 0 && !entry.name.toLowerCase().startsWith(lowerPrefix)) {
      continue;
    }
    if (lowerPrefix.length === 0 && entry.name === ".git") {
      continue;
    }
    const suffix = entry.isDirectory() ? sep : "";
    const candidate = `${dirPart}${entry.name}${suffix}`;
    hits.push(formatCompletionPath(candidate, withAtPrefix));
    if (hits.length >= 60) break;
  }
  return hits;
}

function extractTrailingToken(line: string): string {
  let inQuote: '"' | "'" | null = null;
  let tokenStart = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (inQuote !== null) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      tokenStart = i + 1;
    }
  }
  return line.slice(tokenStart);
}

export interface CliCompletionContext {
  readonly commands: readonly string[];
  readonly plugins?: readonly string[];
  readonly sessionsDir: string;
  readonly workspaceDir: string;
  readonly recentFiles: readonly string[];
}

export function completeCliInput(
  line: string,
  ctx: CliCompletionContext,
): [string[], string] {
  const trimmedStart = line.trimStart();
  if (trimmedStart.startsWith("/")) {
    const firstSpace = trimmedStart.search(/\s/);
    if (firstSpace === -1) {
      const prefix = trimmedStart.toLowerCase();
      const allCommands = [...new Set([...ctx.commands, ...CLI_BUILTIN_COMMANDS])].sort();
      const hits = allCommands.filter((cmd) => cmd.toLowerCase().startsWith(prefix));
      return [hits, trimmedStart];
    }

    const cmd = trimmedStart.slice(0, firstSpace).toLowerCase();
    const rest = trimmedStart.slice(firstSpace + 1);
    if (cmd === "/mode" && !/\s/.test(rest)) {
      const lower = rest.toLowerCase();
      const hits = PERMISSION_MODES.filter((mode) => mode.startsWith(lower));
      return [hits, rest];
    }
    if (cmd === "/plugins") {
      const pluginNames =
        ctx.plugins && ctx.plugins.length > 0 ? [...ctx.plugins] : [...KNOWN_PLUGIN_IDS];
      const parts = rest.split(/\s+/);
      const endsWithSpace = /\s$/.test(rest);
      const tokens = parts.filter((part) => part.length > 0);

      if (tokens.length === 0 || (tokens.length === 1 && !endsWithSpace)) {
        const prefix = (tokens[0] ?? "").toLowerCase();
        const hits = PLUGINS_SUBCOMMANDS.filter((sub) => sub.startsWith(prefix));
        return [hits, tokens[0] ?? ""];
      }

      const sub = (tokens[0] ?? "").toLowerCase();
      if (
        sub === "enable" ||
        sub === "disable" ||
        sub === "config" ||
        sub === "reload" ||
        sub === "set"
      ) {
        if ((tokens.length === 1 && endsWithSpace) || (tokens.length === 2 && !endsWithSpace)) {
          const partial = tokens.length === 2 ? (tokens[1] ?? "") : "";
          const lower = partial.toLowerCase();
          const hits = pluginNames.filter((name) => name.toLowerCase().startsWith(lower));
          return [hits, partial];
        }
      }

      if (sub === "set") {
        const pluginArg = (tokens[1] ?? "").toLowerCase();
        if (isCliPluginId(pluginArg)) {
          const keys = PLUGIN_CONFIG_KEYS[pluginArg];
          if ((tokens.length === 2 && endsWithSpace) || (tokens.length === 3 && !endsWithSpace)) {
            const partial = tokens.length === 3 ? (tokens[2] ?? "") : "";
            const lower = partial.toLowerCase();
            const hits = keys.filter((key) => key.toLowerCase().startsWith(lower));
            return [hits, partial];
          }
          if ((tokens.length === 3 && endsWithSpace) || (tokens.length === 4 && !endsWithSpace)) {
            const keyArg = tokens[2] ?? "";
            const partial = tokens.length === 4 ? (tokens[3] ?? "") : "";
            const lower = partial.toLowerCase();
            if (
              pluginArg === "mind" &&
              (keyArg === "injectSoul" ||
                keyArg === "injectMemory" ||
                keyArg === "autoDaydream" ||
                keyArg === "indexExternalSessions")
            ) {
              return [BOOLEAN_LITERAL_VALUES.filter((val) => val.startsWith(lower)), partial];
            }
            if (pluginArg === "browser" && keyArg === "defaultMode") {
              return [BROWSER_MODES.filter((mode) => mode.startsWith(lower)), partial];
            }
            if (pluginArg === "browser" && keyArg === "groupColor") {
              return [BROWSER_GROUP_COLORS.filter((color) => color.startsWith(lower)), partial];
            }
            if (pluginArg === "browser" && keyArg === "allowPrivateNetwork") {
              return [BOOLEAN_LITERAL_VALUES.filter((val) => val.startsWith(lower)), partial];
            }
            if (pluginArg === "browser" && (keyArg === "executablePath" || keyArg === "allowedDomains")) {
              return [["clear"].filter((val) => val.startsWith(lower)), partial];
            }
            if (pluginArg === "ds-web-tools" && keyArg === "conflictPolicy") {
              return [
                DS_WEB_CONFLICT_POLICIES.filter((policy) => policy.startsWith(lower)),
                partial,
              ];
            }
            if (
              pluginArg === "ds-web-tools" &&
              (keyArg === "allowedDomains" ||
                keyArg === "denyDomains" ||
                keyArg === "localization")
            ) {
              return [["clear"].filter((val) => val.startsWith(lower)), partial];
            }
          }
        }
      }

      return [[], rest];
    }
    if (cmd === "/dsweb" && !/\s/.test(rest)) {
      const lower = rest.toLowerCase();
      const hits = DSWEB_SUBCOMMANDS.filter((sub) => sub.startsWith(lower));
      return [hits, rest];
    }
    if (cmd === "/mcp" && !/\s/.test(rest)) {
      const lower = rest.toLowerCase();
      const hits = MCP_SUBCOMMANDS.filter((sub) => sub.startsWith(lower));
      return [hits, rest];
    }
    if (cmd === "/browser" && !/\s/.test(rest)) {
      const lower = rest.toLowerCase();
      const hits = BROWSER_SUBCOMMANDS.filter((sub) => sub.startsWith(lower));
      return [hits, rest];
    }
    if (cmd === "/mind") {
      const endsWithSpace = /\s$/.test(rest);
      const tokens = rest.trim().length > 0 ? rest.trim().split(/\s+/) : [];
      if (tokens.length === 0 || (tokens.length === 1 && !endsWithSpace)) {
        const partial = tokens[0] ?? "";
        const lower = partial.toLowerCase();
        return [MIND_SUBCOMMANDS.filter((sub) => sub.startsWith(lower)), partial];
      }
      if ((tokens[0] ?? "").toLowerCase() === "toggle") {
        if ((tokens.length === 1 && endsWithSpace) || (tokens.length === 2 && !endsWithSpace)) {
          const partial = tokens.length === 2 ? (tokens[1] ?? "") : "";
          const lower = partial.toLowerCase();
          return [MIND_TOGGLE_TARGETS.filter((t) => t.startsWith(lower)), partial];
        }
      }
      return [[], rest];
    }
    if (cmd === "/new" && !/\s/.test(rest)) {
      const lower = rest.toLowerCase();
      try {
        const dirs = readdirSync(ctx.sessionsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .filter((name) => name.toLowerCase().startsWith(lower))
          .sort();
        return [dirs, rest];
      } catch {
        return [[], rest];
      }
    }
  }

  const token = extractTrailingToken(line);
  if (token.startsWith("@")) {
    const rawPart = token.slice(1);
    const unquoted =
      rawPart.startsWith('"') || rawPart.startsWith("'") ? rawPart.slice(1) : rawPart;
    const lowerPart = unquoted.toLowerCase();
    const seen = new Set<string>();
    const combined: string[] = [];

    for (const recent of ctx.recentFiles) {
      const normalized = recent.replaceAll("\\", "/");
      const base = path.basename(normalized).toLowerCase();
      if (
        lowerPart.length === 0 ||
        normalized.toLowerCase().startsWith(lowerPart) ||
        base.startsWith(lowerPart)
      ) {
        const formatted = formatCompletionPath(normalized, true);
        if (!seen.has(formatted)) {
          seen.add(formatted);
          combined.push(formatted);
        }
      }
    }

    for (const fsHit of listPathCompletions(rawPart, ctx.workspaceDir, true)) {
      if (!seen.has(fsHit)) {
        seen.add(fsHit);
        combined.push(fsHit);
      }
    }
    return [combined, token];
  }

  if (
    token.includes("/") ||
    token.includes("\\") ||
    token === "." ||
    token === ".."
  ) {
    const hits = listPathCompletions(token, ctx.workspaceDir, false);
    return [hits, token];
  }

  return [[], line];
}

function splitNonCodeSegments(text: string): readonly string[] {
  const out: string[] = [];
  const lines = text.split(/(\r?\n)/);
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let plain = "";

  const flushPlain = (): void => {
    if (plain.length === 0) return;
    let i = 0;
    let start = 0;
    while (i < plain.length) {
      if (plain[i] === "`") {
        let ticks = 1;
        while (i + ticks < plain.length && plain[i + ticks] === "`") ticks++;
        const closer = plain.indexOf("`".repeat(ticks), i + ticks);
        if (closer !== -1) {
          if (i > start) out.push(plain.slice(start, i));
          i = closer + ticks;
          start = i;
          continue;
        }
        i += ticks;
        continue;
      }
      i++;
    }
    if (start < plain.length) out.push(plain.slice(start));
    plain = "";
  };

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? "";
    const nl = lines[i + 1] ?? "";
    const trimmed = line.trimStart();
    if (fenceChar === null) {
      const bt = /^`{3,}/.exec(trimmed)?.[0].length ?? 0;
      const til = /^~{3,}/.exec(trimmed)?.[0].length ?? 0;
      if (bt >= 3 || til >= 3) {
        flushPlain();
        fenceChar = bt >= 3 ? "`" : "~";
        fenceLen = bt >= 3 ? bt : til;
      } else {
        plain += line + nl;
      }
    } else {
      const ch = fenceChar;
      let run = 0;
      while (run < trimmed.length && trimmed[run] === ch) run++;
      if (run >= fenceLen && trimmed.slice(run).trim().length === 0) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  flushPlain();
  return out;
}

const WIN_ABS_PATH_PREFIX_RE = /^[a-zA-Z]:[\\/]/;

export function extractAtAttachments(
  rawText: string,
  workspaceDir: string,
  recentFiles: readonly string[] = [],
): readonly UserAttachment[] {
  const attachments: UserAttachment[] = [];
  const seenPaths = new Set<string>();
  const resolvedWorkspace = path.resolve(workspaceDir);

  const tryPushResolvedFile = (absPath: string): boolean => {
    const normalized = path.resolve(absPath);
    const key = normalized.toLowerCase();
    if (seenPaths.has(key)) return true;
    if (!existsSync(normalized)) return false;
    let info;
    try {
      info = statSync(normalized);
    } catch {
      return false;
    }
    if (!info.isFile()) return false;
    seenPaths.add(key);
    const ext = path.extname(normalized).toLowerCase();
    attachments.push(
      IMAGE_ATTACHMENT_EXTS.has(ext)
        ? { kind: "image_path", path: normalized }
        : { kind: "file", path: normalized },
    );
    return true;
  };

  const tryPushAtCandidate = (candidateRaw: string): void => {
    const cleaned = candidateRaw.trim();
    if (cleaned.length === 0) return;
    const directAbs = path.isAbsolute(cleaned)
      ? path.resolve(cleaned)
      : path.resolve(resolvedWorkspace, cleaned);
    if (tryPushResolvedFile(directAbs)) return;

    const lowerClean = cleaned.replaceAll("\\", "/").toLowerCase();
    for (const recent of recentFiles) {
      const recentAbs = path.isAbsolute(recent)
        ? path.resolve(recent)
        : path.resolve(resolvedWorkspace, recent);
      const recentNorm = recentAbs.replaceAll("\\", "/").toLowerCase();
      const recentBase = path.basename(recentAbs).toLowerCase();
      if (recentBase === lowerClean || recentNorm.endsWith(`/${lowerClean}`)) {
        if (tryPushResolvedFile(recentAbs)) return;
      }
    }
  };

  const tryPushDraggedAbsPath = (candidateRaw: string): void => {
    const cleaned = candidateRaw.trim();
    if (cleaned.length === 0) return;
    if (!WIN_ABS_PATH_PREFIX_RE.test(cleaned) && !cleaned.startsWith("/")) return;
    tryPushResolvedFile(cleaned);
  };

  for (const segment of splitNonCodeSegments(rawText)) {
    let i = 0;
    while (i < segment.length) {
      const ch = segment[i] ?? "";
      if (ch === "@" && (i === 0 || !AT_PRECEDING_WORD_RE.test(segment[i - 1] ?? ""))) {
        const next = segment[i + 1];
        if (next === '"' || next === "'") {
          const closer = segment.indexOf(next, i + 2);
          if (closer !== -1) {
            tryPushAtCandidate(segment.slice(i + 2, closer));
            i = closer + 1;
            continue;
          }
        }
        let end = i + 1;
        while (end < segment.length && !AT_STOP_CHAR_RE.test(segment[end] ?? "")) {
          end++;
        }
        const token = segment.slice(i + 1, end).replace(AT_TRAILING_PUNCT_RE, "");
        tryPushAtCandidate(token);
        i = end;
        continue;
      }

      if ((ch === '"' || ch === "'") && (i === 0 || !AT_PRECEDING_WORD_RE.test(segment[i - 1] ?? ""))) {
        const closer = segment.indexOf(ch, i + 1);
        if (closer !== -1) {
          tryPushDraggedAbsPath(segment.slice(i + 1, closer));
          i = closer + 1;
          continue;
        }
      }

      if (
        (i === 0 || !AT_PRECEDING_WORD_RE.test(segment[i - 1] ?? "")) &&
        WIN_ABS_PATH_PREFIX_RE.test(segment.slice(i, i + 3))
      ) {
        let end = i + 3;
        while (end < segment.length && !AT_STOP_CHAR_RE.test(segment[end] ?? "")) {
          end++;
        }
        const token = segment.slice(i, end).replace(AT_TRAILING_PUNCT_RE, "");
        tryPushDraggedAbsPath(token);
        i = end;
        continue;
      }

      i++;
    }
  }

  return attachments;
}

interface AttachedSession {
  readonly host: SessionHost;
  readonly sessionName: string;
  readonly sessionDir: string;
  readonly protectedMindDataDir: string;
  readonly subscription: HostSubscription;
  readonly restoredCount: number;
  readonly pluginNotes: Map<CliPluginId, string>;
}

function formatPluginEntrySummary(
  entry: CliPluginEntry,
  meta: PluginMeta | undefined,
  note: string | undefined,
): string {
  const active = meta ? meta.active : false;
  const stateTag = active ? "on" : "off";
  const detail =
    entry.id === "browser"
      ? `mode=${entry.config.defaultMode} color=${entry.config.groupColor} privateNet=${entry.config.allowPrivateNetwork}`
      : entry.id === "mind"
        ? `dataDir=${entry.config.dataDir} soul=${entry.config.injectSoul} memory=${entry.config.injectMemory} daydream=${entry.config.autoDaydream} external=${entry.config.indexExternalSessions}`
        : entry.id === "ds-web-tools"
          ? `conflictPolicy=${entry.config.conflictPolicy}`
          : `config=${entry.config.configFile}`;
  const runtimePart = meta
    ? `tools=${meta.toolNames.length} cmds=${meta.commandNames.length}`
    : "not mounted";
  const notePart = note ? ` (${note})` : "";
  return `${entry.id} [${stateTag}] ${runtimePart} ${detail}${notePart}`;
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const rawEnv = readEnvConfig(cli);
  const defaultPluginsConfig = createDefaultPluginsConfig(rawEnv);
  const loadedPlugins = await loadCliPluginsConfig(rawEnv.pluginsConfigPath, defaultPluginsConfig);
  let pluginsConfig = applyCliPluginOverrides(loadedPlugins.config, cli);
  const { effectiveEnv: env, withoutNative, withNative } = buildProviderPair(rawEnv, pluginsConfig);
  let activeDsWebHandle: DsWebToolsPluginHandle | null = null;
  const isNativeWebToolsEffective = (): boolean => {
    if (!withNative) return false;
    const status = activeDsWebHandle?.getStatus();
    if (
      status?.active &&
      ((env.requestedNativeWebSearch &&
        status.registeredTools.includes(DS_WEB_SEARCH_TOOL_NAME)) ||
        (env.requestedNativeWebFetch &&
          status.registeredTools.includes(DS_WEB_FETCH_TOOL_NAME)))
    ) {
      return false;
    }
    return true;
  };
  const provider = createDynamicNativeWebSearchProvider(
    withoutNative,
    withNative,
    isNativeWebToolsEffective,
  );
  let pluginsConfigOnDisk = loadedPlugins.existsOnDisk;
  let attached: AttachedSession | null = null;
  let recentFilesCache: readonly string[] = [];
  let approvalPromptActive = false;

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "",
    completer: (line: string): [string[], string] => {
      if (approvalPromptActive) {
        return [[], line];
      }
      const hostCommands = (attached?.host.listCommands() ?? []).map((cmd) => `/${cmd.name}`);
      const hostPluginNames = (attached?.host.listPlugins() ?? []).map((plugin) => plugin.name);
      const allPlugins = [
        ...new Set([...pluginsConfig.plugins.map((entry) => entry.id), ...hostPluginNames]),
      ];
      return completeCliInput(line, {
        commands: hostCommands,
        plugins: allPlugins,
        sessionsDir: path.join(env.dataDir, "sessions"),
        workspaceDir: env.workspaceDir,
        recentFiles: recentFilesCache,
      });
    },
  });
  const pendingLines: string[] = [];
  let closed = false;
  let lineWaiter: {
    readonly resolve: (line: string | null) => void;
    readonly reject: (error: Error) => void;
  } | null = null;
  let onBusyLine: ((line: string) => void) | null = null;

  rl.on("line", (line) => {
    rl.setPrompt("");
    if (lineWaiter) {
      const waiter = lineWaiter;
      lineWaiter = null;
      waiter.resolve(line);
      return;
    }
    if (onBusyLine) {
      onBusyLine(line);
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
    rl.setPrompt(prompt);
    rl.prompt();
    return new Promise<string | null>((resolve, reject) => {
      const onAbort = (): void => {
        if (lineWaiter?.resolve === wrappedResolve) {
          lineWaiter = null;
        }
        rl.setPrompt("");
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

  const sessionAllowedTools = new Set<string>();
  const sessionAllowedDirs: string[] = [];
  const approvalPromptAborts = new Map<string, AbortController>();
  const settledApprovals = new Set<string>();
  let approvalQueue: Promise<void> = Promise.resolve();
  const activeTurnIds = new Set<string>();
  const finishedTurnIds = new Set<string>();
  let idleWaiter: (() => void) | null = null;
  let inReasoning = false;
  let printedText = false;

  const trackTurnId = (turnId: string): void => {
    if (!finishedTurnIds.has(turnId)) {
      activeTurnIds.add(turnId);
    }
  };

  const notifyIfAllTurnsIdle = (): void => {
    if (activeTurnIds.size === 0 && idleWaiter) {
      const resolve = idleWaiter;
      idleWaiter = null;
      resolve();
    }
  };

  const waitForAllTurns = (): Promise<void> => {
    if (activeTurnIds.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      idleWaiter = resolve;
    });
  };

  const flushInlineStream = (): void => {
    if (inReasoning) {
      process.stdout.write(`${ANSI_RESET}\n`);
      inReasoning = false;
    } else if (printedText) {
      process.stdout.write("\n");
      printedText = false;
    }
  };

  const promptForApproval = async (
    subscription: HostSubscription,
    approvalId: string,
    req: ApprovalRequestView,
  ): Promise<void> => {
    if (settledApprovals.has(approvalId)) return;
    const isOutsidePathAsk = req.reasons.some((reason) => reason.includes("outside allowedRoots"));
    const targetPaths = isOutsidePathAsk ? extractRequestPaths(req.args) : [];
    const approvalDisplayName = resolveApprovalDisplayName(req);
    const approvalMemoryKey = resolveApprovalMemoryKey(req);
    const canRememberTool = !req.forced && req.sessionMemoryAllowed;

    if (!req.forced) {
      if (isOutsidePathAsk && targetPaths.length > 0) {
        const allCovered = targetPaths.every((p) =>
          sessionAllowedDirs.some((dir) => isPathInsideDir(p, dir)),
        );
        if (allCovered) {
          subscription.resolveApproval?.(approvalId, { decision: "allow" });
          return;
        }
      } else if (
        !isOutsidePathAsk &&
        canRememberTool &&
        sessionAllowedTools.has(approvalMemoryKey)
      ) {
        subscription.resolveApproval?.(approvalId, { decision: "allow" });
        return;
      }
    }

    const promptAbort = new AbortController();
    approvalPromptAborts.set(approvalId, promptAbort);
    approvalPromptActive = true;
    try {
      if (settledApprovals.has(approvalId)) return;
      flushInlineStream();
      const folderSuggestion =
        !req.forced && isOutsidePathAsk && targetPaths[0]
          ? suggestAllowFolder(targetPaths[0])
          : null;
      const reasonLines = req.reasons.map((reason) => `  - ${reason}`).join("\n");
      process.stdout.write(
        `\n${ANSI_YELLOW}[approval${req.forced ? ":forced" : ""}] Allow ${approvalDisplayName}?\n${reasonLines}\n  tool=${approvalDisplayName} args=${formatArgsPreview(req.argumentsJson)}${ANSI_RESET}\n`,
      );
      const promptText =
        req.forced || (!folderSuggestion && !canRememberTool)
          ? "Allow? [y] once / [n] deny: "
          : folderSuggestion
            ? `Allow? [y] once / [d] allow "${folderSuggestion}" in session / [n] deny: `
            : `Allow? [y] once / [s] allow "${approvalDisplayName}" in session / [n] deny: `;

      const raw = await readNextLine(promptText, promptAbort.signal);
      if (settledApprovals.has(approvalId)) return;
      if (raw === null) {
        subscription.resolveApproval?.(approvalId, {
          decision: "deny",
          reason: "Approval stream closed.",
        });
        return;
      }
      const answer = raw.trim().toLowerCase();
      if (answer === "y" || answer === "yes") {
        subscription.resolveApproval?.(approvalId, { decision: "allow" });
        return;
      }
      if (!req.forced && folderSuggestion && (answer === "d" || answer === "dir")) {
        sessionAllowedDirs.push(folderSuggestion);
        subscription.resolveApproval?.(approvalId, { decision: "allow" });
        return;
      }
      if (canRememberTool && !folderSuggestion && (answer === "s" || answer === "session")) {
        sessionAllowedTools.add(approvalMemoryKey);
        subscription.resolveApproval?.(approvalId, { decision: "allow" });
        return;
      }
      subscription.resolveApproval?.(approvalId, {
        decision: "deny",
        reason: "User denied in CLI.",
      });
    } catch {
      if (!settledApprovals.has(approvalId)) {
        subscription.resolveApproval?.(approvalId, {
          decision: "deny",
          reason: "Approval cancelled.",
        });
      }
    } finally {
      approvalPromptActive = false;
      approvalPromptAborts.delete(approvalId);
    }
  };

  const enqueueApprovalPrompt = (
    subscription: HostSubscription,
    approvalId: string,
    req: ApprovalRequestView,
  ): void => {
    approvalQueue = approvalQueue
      .then(() => promptForApproval(subscription, approvalId, req))
      .catch(() => undefined);
  };

  const refreshRecentFiles = (host: SessionHost): void => {
    void host
      .listRecentFiles("", 50, "cli")
      .then((candidates) => {
        const resolvedWs = path.resolve(env.workspaceDir);
        recentFilesCache = candidates.map((item) => {
          const rel = path.relative(resolvedWs, item.path);
          return !rel.startsWith("..") && !path.isAbsolute(rel)
            ? rel.replaceAll("\\", "/")
            : item.path;
        });
      })
      .catch(() => {});
  };

  const formatAttachmentSummary = (attachments: readonly UserAttachment[]): string =>
    attachments
      .map((att) => {
        if (att.kind === "image_data") return "image_data";
        const rel = path.relative(env.workspaceDir, att.path);
        const display = !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.replaceAll("\\", "/") : att.path;
        return `${display} (${att.kind === "image_path" ? "image" : "file"})`;
      })
      .join(", ");

  const attachHost = async (
    sessionName: string,
    modeOverride?: PermissionMode,
  ): Promise<AttachedSession> => {
    const built = await buildSessionHost(
      sessionName,
      modeOverride ? { ...env, permissionMode: modeOverride } : env,
      provider,
      pluginsConfig,
    );
    activeDsWebHandle = built.dsWebHandle ?? null;
    const host = built.host;

    let subRef: HostSubscription | null = null;
    subRef = host.subscribe(
      (event: HostEvent) => {
        switch (event.type) {
          case "loop_event": {
            const inner = event.event;
            switch (inner.type) {
              case "reasoning_delta":
                if (!inReasoning) {
                  process.stdout.write(`${ANSI_DIM}[thinking] `);
                  inReasoning = true;
                }
                process.stdout.write(inner.text);
                break;
              case "text_delta":
                if (inReasoning) {
                  process.stdout.write(`${ANSI_RESET}\n`);
                  inReasoning = false;
                }
                process.stdout.write(inner.text);
                printedText = true;
                break;
              case "server_tool_activity": {
                flushInlineStream();
                const act = inner.activity;
                const detail = act.query ?? act.url ?? "";
                const countInfo =
                  act.resultCount !== undefined ? ` (${act.resultCount} results)` : "";
                const errInfo = act.error ? ` err=${act.error}` : "";
                process.stdout.write(
                  `${ANSI_CYAN}[cloud:${act.tool}] ${act.phase}${detail ? ` ${sliceSafePreview(detail, 120)}` : ""}${countInfo}${errInfo}${ANSI_RESET}\n`,
                );
                break;
              }
              case "tool_exec_start":
                flushInlineStream();
                process.stdout.write(
                  `${ANSI_CYAN}[tool:start] ${inner.call.name}(${formatArgsPreview(inner.call.argumentsJson)})${ANSI_RESET}\n`,
                );
                break;
              case "tool_exec_end": {
                const status = inner.isError
                  ? `${ANSI_RED}ERR${ANSI_RESET}`
                  : `${ANSI_GREEN}OK${ANSI_RESET}`;
                const errorPreview = inner.isError
                  ? ` ${ANSI_DIM}${sliceSafePreview(inner.output, 220)}${ANSI_RESET}`
                  : "";
                process.stdout.write(
                  `${ANSI_CYAN}[tool:end] ${inner.name} ${status} ${ANSI_DIM}(${inner.durationMs}ms)${ANSI_RESET}${errorPreview}\n`,
                );
                break;
              }
              case "usage":
                flushInlineStream();
                process.stdout.write(
                  `${ANSI_DIM}[usage #${inner.iteration}] ${formatUsageLine(inner.usage)}${ANSI_RESET}\n`,
                );
                break;
              case "loop_aborted":
                flushInlineStream();
                process.stdout.write(
                  `${ANSI_YELLOW}[aborted] ${inner.reason}${inner.message ? `: ${inner.message}` : ""}${ANSI_RESET}\n`,
                );
                break;
              case "turn_end":
                if (inner.truncated) {
                  process.stdout.write(
                    `${ANSI_YELLOW}[truncated] reached max_tokens${ANSI_RESET}\n`,
                  );
                }
                break;
              case "turn_start":
                break;
            }
            break;
          }
          case "approval_requested":
            if (subRef) {
              enqueueApprovalPrompt(subRef, event.approvalId, event.request);
            }
            break;
          case "approval_resolved": {
            settledApprovals.add(event.approvalId);
            const promptAbort = approvalPromptAborts.get(event.approvalId);
            if (promptAbort && !promptAbort.signal.aborted) {
              promptAbort.abort();
            }
            break;
          }
          case "context_relieved":
            flushInlineStream();
            if (event.result.action === "tool_cleared") {
              process.stdout.write(
                `${ANSI_YELLOW}[context] tool_cleared up to seq ${event.result.clearedUpToSeq} (~${event.result.savedTokens} tokens saved)${ANSI_RESET}\n`,
              );
            } else {
              process.stdout.write(
                `${ANSI_YELLOW}[context] compacted up to seq ${event.result.coveredUpToSeq} (summary ~${event.result.summaryTokens} tokens) -> segment #${event.result.nextSegment} (${event.result.nextFile})${ANSI_RESET}\n`,
              );
            }
            break;
          case "notification": {
            flushInlineStream();
            const color =
              event.notification.level === "action_required"
                ? ANSI_YELLOW
                : event.notification.level === "warning"
                  ? ANSI_RED
                  : ANSI_CYAN;
            const safeTitle = sanitizeTerminalAndMetaText(event.notification.title, 120);
            const safeBody = sanitizeTerminalAndMetaText(event.notification.body, 320);
            process.stdout.write(
              `${color}[${event.notification.source}] ${safeTitle}: ${safeBody}${ANSI_RESET}\n`,
            );
            break;
          }
          case "error":
            flushInlineStream();
            process.stderr.write(`${ANSI_RED}[error] ${event.message}${ANSI_RESET}\n`);
            break;
          case "turn_started":
            trackTurnId(event.turnId);
            break;
          case "turn_finished": {
            flushInlineStream();
            finishedTurnIds.add(event.turnId);
            activeTurnIds.delete(event.turnId);
            refreshRecentFiles(host);
            notifyIfAllTurnsIdle();
            break;
          }
          case "plugin_changed":
            flushInlineStream();
            process.stdout.write(
              `${ANSI_CYAN}[plugin] ${event.pluginName} ${event.action}${ANSI_RESET}\n`,
            );
            break;
          case "model_changed": {
            flushInlineStream();
            const effortSuffix = event.next.reasoningEffort
              ? ` · ${event.next.reasoningEffort}`
              : "";
            process.stdout.write(
              `${ANSI_CYAN}[model] ${event.next.label} (${event.next.modelId}${effortSuffix})${ANSI_RESET}\n`,
            );
            break;
          }
          case "models_reloaded":
          case "state_changed":
          case "prefix_refreshed":
          case "command_result":
          case "plugin_event":
            break;
        }
      },
      { canApprove: true, approverId: "cli-user" },
    );

    try {
      await host.start();
      refreshRecentFiles(host);
      const history = await host.getHistory();
      return {
        host,
        sessionName: built.sessionName,
        sessionDir: built.sessionDir,
        protectedMindDataDir: built.protectedMindDataDir,
        subscription: subRef,
        restoredCount: history.length,
        pluginNotes: new Map(built.pluginNotes),
      };
    } catch (error) {
      subRef.unsubscribe();
      await host.stop().catch(() => {});
      throw error;
    }
  };

  let lastAbortSignalAt = 0;

  const abortActiveTurn = (notice: string): void => {
    lastAbortSignalAt = Date.now();
    for (const ctrl of approvalPromptAborts.values()) {
      if (!ctrl.signal.aborted) ctrl.abort();
    }
    attached?.host.abort();
    flushInlineStream();
    process.stdout.write(`${ANSI_YELLOW}${notice}${ANSI_RESET}\n`);
  };

  let controlCommandActive = false;

  const handleSigint = (): void => {
    const nowMs = Date.now();
    const status = attached?.host.getState().status;
    if (
      status === "running" ||
      status === "awaiting_approval" ||
      status === "compacting" ||
      activeTurnIds.size > 0
    ) {
      if (nowMs - lastAbortSignalAt < 150) return;
      abortActiveTurn("[signal] aborting current turn...");
      return;
    }
    if (controlCommandActive && attached) {
      if (nowMs - lastAbortSignalAt < 150) return;
      lastAbortSignalAt = nowMs;
      process.stdout.write(`${ANSI_YELLOW}[signal] stopping active command and exiting...${ANSI_RESET}\n`);
      void attached.host.stop();
      rl.close();
      return;
    }
    if (nowMs - lastAbortSignalAt < 500) return;
    process.stdout.write("\nBye.\n");
    rl.close();
  };

  rl.on("SIGINT", handleSigint);
  process.on("SIGINT", handleSigint);

  onBusyLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || !attached) return;
    if (trimmed === "/stop" || trimmed === "/abort") {
      abortActiveTurn("[signal] aborting current turn...");
      return;
    }
    if (trimmed === "/exit" || trimmed === "/quit") {
      abortActiveTurn("[signal] exiting...");
      if (controlCommandActive) {
        void attached.host.stop();
      }
      rl.close();
      return;
    }
    const status = attached.host.getState().status;
    if (status === "running" || status === "compacting" || activeTurnIds.size > 0) {
      flushInlineStream();
      const attachments = extractAtAttachments(trimmed, env.workspaceDir, recentFilesCache);
      if (attachments.length > 0) {
        process.stdout.write(
          `${ANSI_DIM}[attach] ${formatAttachmentSummary(attachments)}${ANSI_RESET}\n`,
        );
      }
      process.stdout.write(
        `${ANSI_YELLOW}[interrupt] interrupting current turn with new message...${ANSI_RESET}\n`,
      );
      void attached.host
        .sendMessage({
          text: trimmed,
          ...(attachments.length > 0 ? { attachments } : {}),
          channel: "cli",
          deliveryMode: "interrupt",
        })
        .then((receipt) => {
          trackTurnId(receipt.turnId);
        })
        .catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          process.stderr.write(`${ANSI_RED}[error] ${detail}${ANSI_RESET}\n`);
        });
      return;
    }
    pendingLines.push(rawLine);
  };

  const persistPluginsConfig = async (nextConfig: CliPluginsConfig): Promise<void> => {
    await saveCliPluginsConfig(env.pluginsConfigPath, nextConfig);
    pluginsConfig = nextConfig;
    pluginsConfigOnDisk = true;
  };

  const applyPluginConfigToHost = async (
    session: AttachedSession,
    entry: CliPluginEntry,
    effectivePluginsConfig: CliPluginsConfig = pluginsConfig,
  ): Promise<{ readonly mounted: boolean; readonly active: boolean; readonly note?: string }> => {
    const currentMeta = session.host.listPlugins().find((item) => item.name === entry.id);
    if (entry.id === "mind") {
      if (session.sessionName !== "main") {
        const note = 'bound to "main" session only';
        session.pluginNotes.set("mind", note);
        return { mounted: false, active: false, note };
      }
      if (path.resolve(entry.config.dataDir) !== session.protectedMindDataDir) {
        const note = "dataDir changed; restart CLI to update protectedWritePaths";
        session.pluginNotes.set("mind", note);
        return {
          mounted: Boolean(currentMeta),
          active: Boolean(currentMeta?.active),
          note,
        };
      }
    }
    const built = await buildConfiguredPlugin(
      entry,
      env,
      provider,
      buildSharedPathPolicy(env, effectivePluginsConfig).pathPolicy,
    );
    if (!built.plugin) {
      if (currentMeta) {
        await session.host.unloadPlugin(entry.id, { channel: "cli" });
      }
      if (built.reason) {
        session.pluginNotes.set(entry.id, built.reason);
      } else {
        session.pluginNotes.delete(entry.id);
      }
      return { mounted: false, active: false, ...(built.reason ? { note: built.reason } : {}) };
    }

    if (entry.id === "mcp" && built.mcpServerCount !== undefined) {
      session.pluginNotes.set(entry.id, `${built.mcpServerCount} server(s)`);
    } else if (built.reason) {
      session.pluginNotes.set(entry.id, built.reason);
    } else {
      session.pluginNotes.delete(entry.id);
    }

    if (currentMeta) {
      await session.host.unloadPlugin(entry.id, { channel: "cli" });
      if (entry.id === "ds-web-tools") {
        activeDsWebHandle = null;
      }
    }
    if (entry.enabled) {
      await session.host.loadPlugin(built.plugin, { channel: "cli" });
      if (entry.id === "ds-web-tools") {
        activeDsWebHandle = built.dsWebHandle ?? null;
      }
      return { mounted: true, active: true };
    }
    return { mounted: false, active: false };
  };

  const handlePluginsCommand = async (session: AttachedSession, rawArgs: string): Promise<void> => {
    const trimmed = rawArgs.trim();
    const parts = trimmed.length > 0 ? trimmed.split(/\s+/) : [];
    const sub = (parts[0] ?? "list").toLowerCase();

    if (sub === "list") {
      const metas = new Map<string, PluginMeta>(
        session.host.listPlugins().map((meta) => [meta.name, meta]),
      );
      const lines = pluginsConfig.plugins.map((entry) =>
        formatPluginEntrySummary(entry, metas.get(entry.id), session.pluginNotes.get(entry.id)),
      );
      for (const meta of metas.values()) {
        if (!isCliPluginId(meta.name)) {
          lines.push(
            `${meta.name} [${meta.active ? "on" : "off"}] tools=${meta.toolNames.length} cmds=${meta.commandNames.length}`,
          );
        }
      }
      const configBadge = pluginsConfigOnDisk ? "saved" : "not saved yet; run /plugins init";
      process.stdout.write(
        `${ANSI_CYAN}plugins (${env.pluginsConfigPath}, ${configBadge}):\n  ${lines.join("\n  ")}${ANSI_RESET}\n`,
      );
      return;
    }

    if (sub === "init") {
      await persistPluginsConfig(pluginsConfig);
      process.stdout.write(
        `${ANSI_GREEN}[plugins] Saved plugins config to ${env.pluginsConfigPath}${ANSI_RESET}\n`,
      );
      return;
    }

    if (sub === "config") {
      const target = parts[1]?.trim().toLowerCase();
      if (target && !isCliPluginId(target)) {
        process.stdout.write(
          `${ANSI_YELLOW}[plugins] Unknown plugin "${target}". Known plugins: ${KNOWN_PLUGIN_IDS.join(", ")}.${ANSI_RESET}\n`,
        );
        return;
      }
      const view: CliPluginsConfig = target
        ? { plugins: pluginsConfig.plugins.filter((entry) => entry.id === target) }
        : pluginsConfig;
      const statusLabel = pluginsConfigOnDisk ? "saved" : "unsaved defaults";
      process.stdout.write(
        `${ANSI_CYAN}# ${env.pluginsConfigPath} (${statusLabel})\n${serializeCliPluginsYaml(view)}${ANSI_RESET}`,
      );
      return;
    }

    if (sub === "enable" || sub === "disable") {
      const targetName = parts[1]?.trim();
      if (!targetName) {
        process.stdout.write(
          `${ANSI_YELLOW}Usage: /plugins ${sub} <${KNOWN_PLUGIN_IDS.join("|")}>${ANSI_RESET}\n`,
        );
        return;
      }
      const enable = sub === "enable";
      const normalizedId = targetName.toLowerCase();

      if (!isCliPluginId(normalizedId)) {
        const result = await session.host.runCommand("plugins", `${sub} ${targetName}`, {
          channel: "cli",
        });
        const color = result.ok ? ANSI_CYAN : ANSI_YELLOW;
        process.stdout.write(`${color}${result.output}${ANSI_RESET}\n`);
        return;
      }

      const existingMeta = session.host.listPlugins().find((meta) => meta.name === normalizedId);

      const entry = pluginsConfig.plugins.find((item) => item.id === normalizedId);
      if (!entry) {
        process.stdout.write(`${ANSI_YELLOW}[plugins] Unknown plugin "${targetName}".${ANSI_RESET}\n`);
        return;
      }

      if (enable) {
        if (entry.id === "mind") {
          if (session.sessionName !== "main") {
            process.stdout.write(
              `${ANSI_YELLOW}[plugins] Cannot enable "mind" on session "${session.sessionName}": mind is bound to "main" session only.${ANSI_RESET}\n`,
            );
            return;
          }
          if (path.resolve(entry.config.dataDir) !== session.protectedMindDataDir) {
            await persistPluginsConfig(setCliPluginEnabledInConfig(pluginsConfig, normalizedId, true));
            process.stdout.write(
              `${ANSI_YELLOW}[plugins] Saved "mind" as enabled, but dataDir changed; restart CLI to update protectedWritePaths before activating.${ANSI_RESET}\n`,
            );
            return;
          }
        }
        if (existingMeta) {
          const changed = await session.host.setPluginEnabled(normalizedId, true, {
            channel: "cli",
          });
          await persistPluginsConfig(setCliPluginEnabledInConfig(pluginsConfig, normalizedId, true));
          process.stdout.write(
            `${ANSI_CYAN}${changed ? `Plugin "${normalizedId}" enabled.` : `Plugin "${normalizedId}" is already enabled.`} (saved)${ANSI_RESET}\n`,
          );
          return;
        }
        const built = await buildConfiguredPlugin(
      entry,
      env,
      provider,
      buildSharedPathPolicy(env, pluginsConfig).pathPolicy,
    );
        if (!built.plugin) {
          process.stdout.write(
            `${ANSI_YELLOW}[plugins] Cannot enable "${normalizedId}": ${built.reason ?? "not configured"}. Update config via /plugins set or edit file, then retry.${ANSI_RESET}\n`,
          );
          return;
        }
        await session.host.loadPlugin(built.plugin, { channel: "cli" });
        if (built.dsWebHandle) {
          activeDsWebHandle = built.dsWebHandle;
        }
        if (normalizedId === "mcp" && built.mcpServerCount !== undefined) {
          session.pluginNotes.set(normalizedId, `${built.mcpServerCount} server(s)`);
        } else {
          session.pluginNotes.delete(normalizedId);
        }
        await persistPluginsConfig(setCliPluginEnabledInConfig(pluginsConfig, normalizedId, true));
        process.stdout.write(
          `${ANSI_CYAN}Plugin "${normalizedId}" loaded and enabled. (saved)${ANSI_RESET}\n`,
        );
        return;
      }

      let message: string;
      if (existingMeta) {
        const changed = await session.host.setPluginEnabled(normalizedId, false, {
          channel: "cli",
        });
        message = changed
          ? `Plugin "${normalizedId}" disabled.`
          : `Plugin "${normalizedId}" is already disabled.`;
      } else {
        message = `Plugin "${normalizedId}" marked disabled.`;
      }
      await persistPluginsConfig(setCliPluginEnabledInConfig(pluginsConfig, normalizedId, false));
      process.stdout.write(`${ANSI_CYAN}${message} (saved)${ANSI_RESET}\n`);
      return;
    }

    if (sub === "set") {
      const targetIdRaw = parts[1]?.trim().toLowerCase() ?? "";
      const settingKey = parts[2]?.trim() ?? "";
      const settingValue = parts.slice(3).join(" ").trim();
      if (!isCliPluginId(targetIdRaw) || settingKey.length === 0 || settingValue.length === 0) {
        process.stdout.write(
          `${ANSI_YELLOW}Usage: /plugins set <${KNOWN_PLUGIN_IDS.join("|")}> <key> <value>\n  mind keys        : ${PLUGIN_CONFIG_KEYS.mind.join(", ")}\n  mcp keys         : ${PLUGIN_CONFIG_KEYS.mcp.join(", ")}\n  browser keys     : ${PLUGIN_CONFIG_KEYS.browser.join(", ")}\n  ds-web-tools keys: ${PLUGIN_CONFIG_KEYS["ds-web-tools"].join(", ")}${ANSI_RESET}\n`,
        );
        return;
      }
      const { nextConfig, summary } = updateCliPluginSetting(
        pluginsConfig,
        targetIdRaw,
        settingKey,
        settingValue,
      );
      const nextEntry = nextConfig.plugins.find((item) => item.id === targetIdRaw);
      if (!nextEntry) return;

      const outcome = await applyPluginConfigToHost(session, nextEntry, nextConfig);
      if (targetIdRaw === "mcp" && settingKey === "configFile") {
        const browserEntry = nextConfig.plugins.find((item) => item.id === "browser");
        const browserMeta = session.host.listPlugins().find((item) => item.name === "browser");
        if (browserEntry && browserMeta?.active) {
          await applyPluginConfigToHost(session, browserEntry, nextConfig);
        }
      }
      await persistPluginsConfig(nextConfig);
      const runtimeNote = outcome.active
        ? "reloaded"
        : outcome.note
          ? `saved (${outcome.note})`
          : "saved (plugin is disabled; run /plugins enable to activate)";
      process.stdout.write(
        `${ANSI_GREEN}[plugins] Updated ${summary} — ${runtimeNote}.${ANSI_RESET}\n`,
      );
      return;
    }

    if (sub === "reload") {
      const targetRaw = parts[1]?.trim().toLowerCase();
      if (targetRaw && !isCliPluginId(targetRaw)) {
        process.stdout.write(
          `${ANSI_YELLOW}[plugins] Unknown plugin "${targetRaw}". Known plugins: ${KNOWN_PLUGIN_IDS.join(", ")}.${ANSI_RESET}\n`,
        );
        return;
      }
      const reloaded = await loadCliPluginsConfig(env.pluginsConfigPath, defaultPluginsConfig);
      pluginsConfigOnDisk = reloaded.existsOnDisk;
      const diskConfig = reloaded.existsOnDisk ? reloaded.config : pluginsConfig;
      const targets = targetRaw
        ? diskConfig.plugins.filter((entry) => entry.id === targetRaw)
        : diskConfig.plugins;

      const nextPluginsConfig: CliPluginsConfig = targetRaw
        ? {
            plugins: pluginsConfig.plugins.map(
              (item) => targets.find((entry) => entry.id === item.id) ?? item,
            ),
          }
        : diskConfig;

      const results: string[] = [];
      for (const entry of targets) {
        const outcome = await applyPluginConfigToHost(session, entry, nextPluginsConfig);
        const stateText = outcome.active
          ? "on (reloaded)"
          : outcome.note
            ? `off (${outcome.note})`
            : "off";
        results.push(`${entry.id}: ${stateText}`);
      }
      if (targetRaw === "mcp") {
        const browserEntry = nextPluginsConfig.plugins.find((item) => item.id === "browser");
        const browserMeta = session.host.listPlugins().find((item) => item.name === "browser");
        if (browserEntry && browserMeta?.active) {
          await applyPluginConfigToHost(session, browserEntry, nextPluginsConfig);
        }
      }
      pluginsConfig = nextPluginsConfig;
      process.stdout.write(
        `${ANSI_CYAN}[plugins] Reloaded (${reloaded.existsOnDisk ? env.pluginsConfigPath : "in-memory config"}):\n  ${results.join("\n  ")}${ANSI_RESET}\n`,
      );
      return;
    }

    process.stdout.write(
      `${ANSI_YELLOW}Usage: /plugins [list | enable <name> | disable <name> | config [name] | set <name> <key> <value> | reload [name] | init]${ANSI_RESET}\n`,
    );
  };

  try {
    attached = await attachHost(cli.sessionName);
    const initialState = attached.host.getState();
    const initialMetas = new Map(
      attached.host.listPlugins().map((meta) => [meta.name, meta]),
    );
    const pluginBanner = pluginsConfig.plugins
      .map((entry) => `${entry.id}[${initialMetas.get(entry.id)?.active ? "on" : "off"}]`)
      .join(", ");

    const webSearchBanner = isNativeWebToolsEffective()
      ? [
          ...(env.requestedNativeWebSearch ? ["web_search=on"] : []),
          ...(env.requestedNativeWebFetch ? ["web_fetch=on"] : []),
        ]
          .map((tag) => ` | ${tag}`)
          .join("")
      : "";

    process.stdout.write(
      [
        `${ANSI_GREEN}Amadeus CLI Chat${ANSI_RESET}`,
        `model: ${initialState.modelId} (${env.providerConfig.protocol}${webSearchBanner})`,
        `session: ${initialState.sessionId} #${initialState.activeSegment} (${attached.restoredCount > 1 ? `restored ${attached.restoredCount} events` : "new"})`,
        `file: ${path.join(attached.sessionDir, initialState.activeSegmentFile)}`,
        `plugins: ${pluginBanner} (${pluginsConfigOnDisk ? env.pluginsConfigPath : "defaults; /plugins init to save"})`,
        `mode: ${initialState.permissionMode} | commands: /help /stats /mode /compact /plugins /mcp /browser /stop /new /exit`,
        "",
      ].join("\n"),
    );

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

      if (trimmed === "/stop" || trimmed === "/abort") {
        process.stdout.write(`${ANSI_DIM}[signal] no active turn to abort.${ANSI_RESET}\n`);
        continue;
      }

      if (trimmed === "/new" || trimmed.startsWith("/new ")) {
        const currentMode = attached.host.getState().permissionMode;
        const customName = trimmed.slice(4).trim().replace(/[^a-zA-Z0-9_-]/g, "_");
        const previous = attached;
        attached = null;
        previous.subscription.unsubscribe();
        await previous.host.stop();
        sessionAllowedTools.clear();
        sessionAllowedDirs.length = 0;
        settledApprovals.clear();
        activeTurnIds.clear();
        finishedTurnIds.clear();
        recentFilesCache = [];
        const nextName = customName.length > 0 ? customName : `chat_${Date.now()}`;
        attached = await attachHost(nextName, currentMode);
        const state = attached.host.getState();
        const label =
          attached.restoredCount > 1
            ? `restored session "${state.sessionId}" (${attached.restoredCount} events)`
            : `started new session "${state.sessionId}"`;
        process.stdout.write(
          `${ANSI_GREEN}[session] ${label} #${state.activeSegment} | mode=${state.permissionMode} (${path.join(attached.sessionDir, state.activeSegmentFile)})${ANSI_RESET}\n`,
        );
        continue;
      }

      const leading = parseLeadingCommand(trimmed);
      if (leading) {
        if (leading.name === "plugins") {
          try {
            await handlePluginsCommand(attached, leading.args);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            process.stderr.write(`${ANSI_RED}[plugins] ${detail}${ANSI_RESET}\n`);
          }
          continue;
        }
        const registered = attached.host.listCommands().find((cmd) => cmd.name === leading.name);
        if (!registered) {
          process.stdout.write(
            `${ANSI_YELLOW}[command] unknown command "/${leading.name}"; type /help for available commands.${ANSI_RESET}\n`,
          );
          continue;
        }
        if (registered.mode === "control") {
          controlCommandActive = true;
          let result;
          try {
            result = await attached.host.runCommand(leading.name, leading.args, {
              channel: "cli",
            });
          } finally {
            controlCommandActive = false;
          }
          const color = result.ok ? ANSI_CYAN : ANSI_YELLOW;
          process.stdout.write(`${color}${result.output}${ANSI_RESET}\n`);
          if (leading.name === "help") {
            process.stdout.write(
              `${ANSI_CYAN}  /plugins [list|enable|disable|config|set|reload|init]  manage plugin state & YAML config\n  /new [name]    start or switch to a session (preserves mode & plugin config)\n  /stop, /abort  abort current turn\n  /exit, /quit   exit CLI${ANSI_RESET}\n`,
            );
          }
          continue;
        }
      }

      try {
        const attachments = extractAtAttachments(trimmed, env.workspaceDir, recentFilesCache);
        if (attachments.length > 0) {
          process.stdout.write(
            `${ANSI_DIM}[attach] ${formatAttachmentSummary(attachments)}${ANSI_RESET}\n`,
          );
        }
        const receipt = await attached.host.sendMessage({
          text: trimmed,
          ...(attachments.length > 0 ? { attachments } : {}),
          channel: "cli",
        });
        trackTurnId(receipt.turnId);
        await waitForAllTurns();
      } catch (error) {
        if (error instanceof ProviderError) {
          process.stderr.write(
            `${ANSI_RED}[provider:${error.code}${error.statusCode ? ` ${error.statusCode}` : ""}] ${error.message}${ANSI_RESET}\n`,
          );
        } else {
          const detail = error instanceof Error ? error.message : String(error);
          process.stderr.write(`${ANSI_RED}[error] ${detail}${ANSI_RESET}\n`);
        }
      }
    }
  } finally {
    process.off("SIGINT", handleSigint);
    onBusyLine = null;
    if (attached) {
      attached.subscription.unsubscribe();
      await attached.host.stop();
    }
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
