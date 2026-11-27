import { readFile } from "node:fs/promises";
import {
  assertSafeHttpEndpoint,
  isLoopbackHost,
  isLoopbackIpLiteral,
  sanitizeMcpInstructionText,
  validateServerId,
} from "./naming.ts";
import { MAX_CONFIG_INSTRUCTION_CHARS } from "./types.ts";
import type {
  McpHttpAuthConfig,
  McpOAuthFlow,
  McpReconnectConfig,
  McpServerConfig,
  McpServerDefaultPolicy,
} from "./types.ts";

const ENV_TEMPLATE_RE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const SENSITIVE_FIELD_RE = /auth|token|key|secret|pass|cookie|credential/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveEnvTemplates(
  raw: string,
  env: Readonly<Record<string, string | undefined>>,
  secretsOut: Set<string>,
  fieldPath: string,
  markAsSecret: boolean,
): string {
  return raw.replace(ENV_TEMPLATE_RE, (_match, varName: string) => {
    const val = env[varName];
    if (val === undefined || val.length === 0) {
      throw new Error(`Missing required environment variable "${varName}" referenced at "${fieldPath}".`);
    }
    if (markAsSecret || SENSITIVE_FIELD_RE.test(varName)) {
      secretsOut.add(val);
    }
    return val;
  });
}

function parseOptionalStringArray(raw: unknown, fieldPath: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    throw new Error(`Expected string array at "${fieldPath}".`);
  }
  return [...raw];
}

function parseOptionalPositiveInt(raw: unknown, fieldPath: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new Error(`Expected positive integer at "${fieldPath}".`);
  }
  return raw;
}

function parseOptionalNonNegativeInt(raw: unknown, fieldPath: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new Error(`Expected non-negative integer at "${fieldPath}".`);
  }
  return raw;
}

function parseOptionalStringRecord(
  raw: unknown,
  env: Readonly<Record<string, string | undefined>>,
  secretsOut: Set<string>,
  fieldPath: string,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new Error(`Expected string map at "${fieldPath}".`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") {
      throw new Error(`Expected string value at "${fieldPath}.${k}".`);
    }
    const sensitiveKey = SENSITIVE_FIELD_RE.test(k);
    const resolved = resolveEnvTemplates(v, env, secretsOut, `${fieldPath}.${k}`, sensitiveKey);
    if (sensitiveKey) {
      secretsOut.add(resolved);
    }
    out[k] = resolved;
  }
  return out;
}

function parseOptionalInstructions(raw: unknown, fieldPath: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new Error(`Expected string at "${fieldPath}".`);
  }
  const cleaned = sanitizeMcpInstructionText(raw);
  if (cleaned.length === 0) return undefined;
  if (cleaned.length > MAX_CONFIG_INSTRUCTION_CHARS) {
    throw new Error(
      `Invalid "${fieldPath}": length (${cleaned.length}) exceeds maximum (${MAX_CONFIG_INSTRUCTION_CHARS} chars).`,
    );
  }
  return cleaned;
}

function parseDefaultPolicy(raw: unknown, fieldPath: string): McpServerDefaultPolicy | undefined {
  if (raw === undefined) return undefined;
  if (raw === "allow" || raw === "ask" || raw === "deny") return raw;
  throw new Error(`Invalid defaultPolicy at "${fieldPath}": expected "allow" | "ask" | "deny".`);
}

function parseOAuthFlow(raw: unknown, fieldPath: string): McpOAuthFlow | undefined {
  if (raw === undefined) return undefined;
  if (raw === "auto" || raw === "pkce" || raw === "device") return raw;
  throw new Error(`Invalid auth.flow at "${fieldPath}": expected "auto" | "pkce" | "device".`);
}

function parseReconnect(raw: unknown, fieldPath: string): McpReconnectConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new Error(`Expected object at "${fieldPath}".`);
  }
  const enabled = typeof raw["enabled"] === "boolean" ? raw["enabled"] : undefined;
  const maxAttempts = parseOptionalNonNegativeInt(raw["maxAttempts"], `${fieldPath}.maxAttempts`);
  const initialDelayMs = parseOptionalPositiveInt(raw["initialDelayMs"], `${fieldPath}.initialDelayMs`);
  const maxDelayMs = parseOptionalPositiveInt(raw["maxDelayMs"], `${fieldPath}.maxDelayMs`);
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(initialDelayMs !== undefined ? { initialDelayMs } : {}),
    ...(maxDelayMs !== undefined ? { maxDelayMs } : {}),
  };
}

function parseHttpAuth(
  raw: unknown,
  env: Readonly<Record<string, string | undefined>>,
  secretsOut: Set<string>,
  fieldPath: string,
): McpHttpAuthConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw) || typeof raw["type"] !== "string") {
    throw new Error(`Expected auth object with "type" at "${fieldPath}".`);
  }
  switch (raw["type"]) {
    case "none":
      return { type: "none" };
    case "bearer": {
      const rawToken = raw["token"];
      if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
        throw new Error(`Expected non-empty string at "${fieldPath}.token".`);
      }
      const resolved = resolveEnvTemplates(rawToken, env, secretsOut, `${fieldPath}.token`, true);
      secretsOut.add(resolved);
      return { type: "bearer", token: resolved };
    }
    case "oauth": {
      const flow = parseOAuthFlow(raw["flow"], `${fieldPath}.flow`);
      const clientId =
        typeof raw["clientId"] === "string" && raw["clientId"].trim().length > 0
          ? resolveEnvTemplates(
              raw["clientId"].trim(),
              env,
              secretsOut,
              `${fieldPath}.clientId`,
              false,
            )
          : undefined;
      const clientSecret =
        typeof raw["clientSecret"] === "string" && raw["clientSecret"].trim().length > 0
          ? resolveEnvTemplates(
              raw["clientSecret"].trim(),
              env,
              secretsOut,
              `${fieldPath}.clientSecret`,
              true,
            )
          : undefined;
      if (clientSecret) secretsOut.add(clientSecret);
      const scopes = parseOptionalStringArray(raw["scopes"], `${fieldPath}.scopes`);
      const callbackHost =
        typeof raw["callbackHost"] === "string" && raw["callbackHost"].trim().length > 0
          ? raw["callbackHost"].trim()
          : undefined;
      if (callbackHost !== undefined && !isLoopbackIpLiteral(callbackHost)) {
        throw new Error(
          `Invalid "${fieldPath}.callbackHost": only loopback IP literals (127.0.0.1 or ::1) are allowed.`,
        );
      }
      const callbackPort = parseOptionalNonNegativeInt(
        raw["callbackPort"],
        `${fieldPath}.callbackPort`,
      );
      const callbackPath =
        typeof raw["callbackPath"] === "string" && raw["callbackPath"].trim().length > 0
          ? raw["callbackPath"].trim()
          : undefined;
      return {
        type: "oauth",
        ...(flow !== undefined ? { flow } : {}),
        ...(clientId !== undefined ? { clientId } : {}),
        ...(clientSecret !== undefined ? { clientSecret } : {}),
        ...(scopes !== undefined ? { scopes } : {}),
        ...(callbackHost !== undefined ? { callbackHost } : {}),
        ...(callbackPort !== undefined ? { callbackPort } : {}),
        ...(callbackPath !== undefined ? { callbackPath } : {}),
      };
    }
    default:
      throw new Error(
        `Unsupported auth.type "${raw["type"]}" at "${fieldPath}": expected "none" | "bearer" | "oauth".`,
      );
  }
}

export interface LoadedMcpConfig {
  readonly servers: readonly McpServerConfig[];
  readonly redactedSecrets: readonly string[];
}

export function parseMcpConfigObject(
  raw: unknown,
  env: Readonly<Record<string, string | undefined>> = {},
): LoadedMcpConfig {
  if (!isPlainRecord(raw)) {
    throw new Error("MCP config root must be a JSON object.");
  }
  const rawServers = raw["servers"];
  if (rawServers === undefined) {
    return { servers: [], redactedSecrets: [] };
  }

  const entries: Array<{ readonly id: string; readonly item: Record<string, unknown>; readonly path: string }> = [];
  if (Array.isArray(rawServers)) {
    for (let i = 0; i < rawServers.length; i++) {
      const item = rawServers[i];
      if (!isPlainRecord(item) || typeof item["id"] !== "string") {
        throw new Error(`Expected MCP server object with "id" at "servers[${i}]".`);
      }
      entries.push({ id: item["id"], item, path: `servers[${i}]` });
    }
  } else if (isPlainRecord(rawServers)) {
    for (const [id, item] of Object.entries(rawServers)) {
      if (!isPlainRecord(item)) {
        throw new Error(`Expected MCP server object at "servers.${id}".`);
      }
      entries.push({ id, item, path: `servers.${id}` });
    }
  } else {
    throw new Error('MCP config "servers" must be an array or object map.');
  }

  const secrets = new Set<string>();
  const servers: McpServerConfig[] = [];

  for (const { id, item, path: entryPath } of entries) {
    validateServerId(id);
    const transport = item["transport"];
    const enabled = typeof item["enabled"] === "boolean" ? item["enabled"] : undefined;
    const alwaysLoad = typeof item["alwaysLoad"] === "boolean" ? item["alwaysLoad"] : undefined;
    if (alwaysLoad === true) {
      throw new Error(
        `Invalid "${entryPath}.alwaysLoad": alwaysLoad is disabled until versioned dynamic tool registration is supported by SessionHost.`,
      );
    }
    const defaultPolicy = parseDefaultPolicy(item["defaultPolicy"], `${entryPath}.defaultPolicy`);
    const trustReadOnlyHint =
      typeof item["trustReadOnlyHint"] === "boolean" ? item["trustReadOnlyHint"] : undefined;
    const instructions = parseOptionalInstructions(
      item["instructions"],
      `${entryPath}.instructions`,
    );
    const includeTools = parseOptionalStringArray(item["includeTools"], `${entryPath}.includeTools`);
    const excludeTools = parseOptionalStringArray(item["excludeTools"], `${entryPath}.excludeTools`);
    const connectTimeoutMs = parseOptionalPositiveInt(
      item["connectTimeoutMs"],
      `${entryPath}.connectTimeoutMs`,
    );
    const toolCallTimeoutMs = parseOptionalPositiveInt(
      item["toolCallTimeoutMs"],
      `${entryPath}.toolCallTimeoutMs`,
    );
    const reconnect = parseReconnect(item["reconnect"], `${entryPath}.reconnect`);

    const common = {
      id,
      ...(enabled !== undefined ? { enabled } : {}),
      ...(alwaysLoad !== undefined ? { alwaysLoad } : {}),
      ...(defaultPolicy !== undefined ? { defaultPolicy } : {}),
      ...(trustReadOnlyHint !== undefined ? { trustReadOnlyHint } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(includeTools !== undefined ? { includeTools } : {}),
      ...(excludeTools !== undefined ? { excludeTools } : {}),
      ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
      ...(toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs } : {}),
      ...(reconnect !== undefined ? { reconnect } : {}),
    };

    if (transport === "stdio") {
      const rawCommand = item["command"];
      if (typeof rawCommand !== "string" || rawCommand.trim().length === 0) {
        throw new Error(`Expected non-empty string at "${entryPath}.command".`);
      }
      const command = resolveEnvTemplates(
        rawCommand.trim(),
        env,
        secrets,
        `${entryPath}.command`,
        false,
      );
      const rawArgs = parseOptionalStringArray(item["args"], `${entryPath}.args`);
      const args = rawArgs?.map((arg, idx) =>
        resolveEnvTemplates(arg, env, secrets, `${entryPath}.args[${idx}]`, false),
      );
      const serverEnv = parseOptionalStringRecord(item["env"], env, secrets, `${entryPath}.env`);
      const cwd =
        typeof item["cwd"] === "string" && item["cwd"].trim().length > 0
          ? resolveEnvTemplates(item["cwd"].trim(), env, secrets, `${entryPath}.cwd`, false)
          : undefined;
      servers.push({
        ...common,
        transport: "stdio",
        command,
        ...(args !== undefined ? { args } : {}),
        ...(serverEnv !== undefined ? { env: serverEnv } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      });
    } else if (transport === "streamable-http") {
      const rawUrl = item["url"];
      if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
        throw new Error(`Expected non-empty string at "${entryPath}.url".`);
      }
      const url = resolveEnvTemplates(rawUrl.trim(), env, secrets, `${entryPath}.url`, false);
      const headers = parseOptionalStringRecord(
        item["headers"],
        env,
        secrets,
        `${entryPath}.headers`,
      );
      const auth = parseHttpAuth(item["auth"], env, secrets, `${entryPath}.auth`);
      const hasSensitiveHeader =
        headers !== undefined && Object.keys(headers).some((key) => SENSITIVE_FIELD_RE.test(key));
      const requiresTransportSecurity =
        auth?.type === "bearer" || auth?.type === "oauth" || hasSensitiveHeader;
      const parsedPreliminary = new URL(url);
      assertSafeHttpEndpoint(url, {
        allowLoopbackHttp: !requiresTransportSecurity || isLoopbackHost(parsedPreliminary.hostname),
        label: `${entryPath}.url`,
      });
      servers.push({
        ...common,
        transport: "streamable-http",
        url,
        ...(headers !== undefined ? { headers } : {}),
        ...(auth !== undefined ? { auth } : {}),
      });
    } else {
      throw new Error(
        `Invalid transport at "${entryPath}.transport": expected "stdio" | "streamable-http".`,
      );
    }
  }

  return {
    servers,
    redactedSecrets: [...secrets],
  };
}

export async function loadMcpConfigFile(
  filePath: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<LoadedMcpConfig> {
  const rawText = await readFile(filePath, "utf8");
  const parsed: unknown = JSON.parse(rawText);
  return parseMcpConfigObject(parsed, env);
}
