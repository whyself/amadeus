import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import {
  createBrowserPlugin,
  createDefaultSessionHost,
  createMcpPlugin,
  createModelProvider,
  FileMcpTokenStore,
  formatIsoDate,
  loadMcpConfigFile,
  MCP_CALL_TOOL_NAME,
  parseLeadingCommand,
  ProviderError,
  sanitizeTerminalAndMetaText,
  totalInputTokens,
} from "../src/index.ts";
import type {
  ApprovalRequestView,
  BrowserTabGroupColor,
  HostEvent,
  HostPlugin,
  HostSubscription,
  LlmUsage,
  LoadedMcpConfig,
  ModelProvider,
  ModelProviderConfig,
  PermissionMode,
  PermissionPolicyConfig,
  ProviderProtocol,
  SessionHost,
  UserAttachment,
} from "../src/index.ts";

const IMAGE_ATTACHMENT_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const CLI_BUILTIN_COMMANDS: readonly string[] = ["/stop", "/abort", "/new", "/exit", "/quit"];
const PERMISSION_MODES: readonly string[] = ["default", "full_access"];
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
const BROWSER_GROUP_COLORS = new Set<BrowserTabGroupColor>([
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
]);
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
  "You are Amadeus, a Windows-native personal assistant.",
  "Reply in concise Simplified Chinese unless the user asks for another language.",
  "Always trust the currently declared tool definitions over older conversation turns, and call available tools directly for local files, current time, MCP services, or web browsing.",
].join("\n");

interface CliArgs {
  readonly sessionName: string;
  readonly permissionMode?: PermissionMode;
  readonly mcpConfigPath?: string;
}

interface BrowserEnvConfig {
  readonly enabled: boolean;
  readonly executablePath?: string;
  readonly profileDir: string;
  readonly defaultMode: "headless" | "headed";
  readonly groupColor: BrowserTabGroupColor;
  readonly allowedDomains?: readonly string[];
  readonly allowPrivateNetwork: boolean;
}

interface EnvConfig {
  readonly providerConfig: ModelProviderConfig;
  readonly permissionMode: PermissionMode;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly workspaceDir: string;
  readonly dataDir: string;
  readonly mcpConfigPath: string;
  readonly mcpTokenPath: string;
  readonly browser: BrowserEnvConfig;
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
  let permissionMode: PermissionMode | undefined;
  let mcpConfigPath: string | undefined;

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
    } else if (token === "--mcp-config" && argv[i + 1]) {
      mcpConfigPath = argv[++i];
    }
  }

  const sanitized = sessionName.replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    sessionName: sanitized.length > 0 ? sanitized : "main",
    ...(permissionMode ? { permissionMode } : {}),
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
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

function parseBrowserGroupColor(raw: string | undefined): BrowserTabGroupColor {
  const value = raw?.trim().toLowerCase() || "purple";
  if (BROWSER_GROUP_COLORS.has(value as BrowserTabGroupColor)) {
    return value as BrowserTabGroupColor;
  }
  throw new Error(`Invalid AMADEUS_BROWSER_GROUP_COLOR "${value}".`);
}

function parseCsvEnv(raw: string | undefined): readonly string[] | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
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
  const dataDir = path.join(workspaceDir, ".agent-data");
  const mcpConfigPath =
    cli.mcpConfigPath ??
    process.env["AMADEUS_MCP_CONFIG"]?.trim() ??
    path.join(dataDir, "mcp.json");
  const mcpTokenPath =
    process.env["AMADEUS_MCP_TOKEN_STORE"]?.trim() || resolveDefaultMcpTokenPath();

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

  const browserEnabled = parseBooleanEnv("AMADEUS_BROWSER_ENABLED", true);
  const browserExecutable = process.env["AMADEUS_BROWSER_EXECUTABLE"]?.trim();
  const browserProfileDir =
    process.env["AMADEUS_BROWSER_PROFILE_DIR"]?.trim() ||
    path.join(os.homedir(), ".amadeus", "browser-profile");
  const browserHeadless = parseBooleanEnv("AMADEUS_BROWSER_HEADLESS", true);
  const browserGroupColor = parseBrowserGroupColor(process.env["AMADEUS_BROWSER_GROUP_COLOR"]);
  const browserAllowedDomains = parseCsvEnv(process.env["AMADEUS_BROWSER_ALLOWED_DOMAINS"]);
  const browserAllowPrivate = parseBooleanEnv("AMADEUS_BROWSER_ALLOW_PRIVATE_NETWORK", false);

  return {
    providerConfig,
    permissionMode,
    contextWindow,
    maxOutputTokens,
    workspaceDir,
    dataDir,
    mcpConfigPath,
    mcpTokenPath,
    browser: {
      enabled: browserEnabled,
      ...(browserExecutable ? { executablePath: browserExecutable } : {}),
      profileDir: browserProfileDir,
      defaultMode: browserHeadless ? "headless" : "headed",
      groupColor: browserGroupColor,
      ...(browserAllowedDomains ? { allowedDomains: browserAllowedDomains } : {}),
      allowPrivateNetwork: browserAllowPrivate,
    },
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

function buildSessionHost(
  sessionName: string,
  env: EnvConfig,
  provider: ModelProvider,
  mcpConfig: LoadedMcpConfig | null,
): { readonly host: SessionHost; readonly sessionDir: string } {
  const sessionDir = path.join(env.dataDir, "sessions", sessionName);
  const permissionPolicy: PermissionPolicyConfig = {
    mode: env.permissionMode,
    deny: [],
    ask: [],
    allow: [],
  };
  const extraPlugins: HostPlugin[] = [];
  if (mcpConfig && mcpConfig.servers.length > 0) {
    extraPlugins.push(
      createMcpPlugin({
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
    );
  }
  if (env.browser.enabled) {
    extraPlugins.push(
      createBrowserPlugin({
        cdp: {
          ...(env.browser.executablePath ? { executablePath: env.browser.executablePath } : {}),
          profileDir: env.browser.profileDir,
          defaultMode: env.browser.defaultMode,
          tabGroup: {
            enabled: true,
            title: "Amadeus",
            color: env.browser.groupColor,
          },
        },
        policy: {
          ...(env.browser.allowedDomains ? { allowedDomains: env.browser.allowedDomains } : {}),
          allowPrivateNetwork: env.browser.allowPrivateNetwork,
        },
        onError: (source, error) => {
          const detail = error instanceof Error ? error.message : String(error);
          process.stderr.write(`${ANSI_RED}[${source}] ${detail}${ANSI_RESET}\n`);
        },
      }),
    );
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
    pathPolicy: {
      protectedWritePaths: [path.join(env.dataDir, "sessions")],
      extraDenyPaths: [
        env.mcpConfigPath,
        env.mcpTokenPath,
        path.dirname(env.mcpTokenPath),
        path.join(env.dataDir, "mcp-auth.json"),
      ],
    },
    contextPressure: {
      contextWindow: env.contextWindow,
      maxOutputTokens: env.maxOutputTokens,
    },
    loopGuard: {
      maxIterations: 15,
      maxTotalTokens: env.contextWindow * 4,
      maxConsecutiveDuplicates: 3,
      turnTimeoutMs: 120_000,
    },
    plugins: extraPlugins,
    onError: (source, error) => {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${ANSI_RED}[${source}] ${detail}${ANSI_RESET}\n`);
    },
  });
  return { host, sessionDir };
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
  readonly sessionDir: string;
  readonly subscription: HostSubscription;
  readonly restoredCount: number;
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const env = readEnvConfig(cli);
  const provider = createModelProvider(env.providerConfig);
  let mcpConfig: LoadedMcpConfig | null = null;
  if (existsSync(env.mcpConfigPath)) {
    mcpConfig = await loadMcpConfigFile(env.mcpConfigPath, process.env);
  }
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
      return completeCliInput(line, {
        commands: hostCommands,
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
    const built = buildSessionHost(
      sessionName,
      modeOverride ? { ...env, permissionMode: modeOverride } : env,
      provider,
      mcpConfig,
    );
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
        sessionDir: built.sessionDir,
        subscription: subRef,
        restoredCount: history.length,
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

  try {
    attached = await attachHost(cli.sessionName);
    const initialState = attached.host.getState();

    process.stdout.write(
      [
        `${ANSI_GREEN}Amadeus CLI Chat${ANSI_RESET}`,
        `model: ${initialState.modelId} (${env.providerConfig.protocol})`,
        `session: ${initialState.sessionId} #${initialState.activeSegment} (${attached.restoredCount > 1 ? `restored ${attached.restoredCount} events` : "new"})`,
        `file: ${path.join(attached.sessionDir, initialState.activeSegmentFile)}`,
        `mode: ${initialState.permissionMode} | commands: /help /stats /mode /compact /mcp /stop /new /exit (or Ctrl+C / type to interrupt)`,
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
        const registered = attached.host.listCommands().find((cmd) => cmd.name === leading.name);
        if (!registered) {
          process.stdout.write(
            `${ANSI_YELLOW}[command] unknown command "/${leading.name}"; type /help for available commands.${ANSI_RESET}\n`,
          );
          continue;
        }
        if (registered.mode === "control") {
          const result = await attached.host.runCommand(leading.name, leading.args, {
            channel: "cli",
          });
          const color = result.ok ? ANSI_CYAN : ANSI_YELLOW;
          process.stdout.write(`${color}${result.output}${ANSI_RESET}\n`);
          if (leading.name === "help") {
            process.stdout.write(
              `${ANSI_CYAN}  /new [name]    start or switch to a session (preserves current mode)\n  /exit, /quit   exit CLI${ANSI_RESET}\n`,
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
