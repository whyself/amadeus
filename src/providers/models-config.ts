import { YAML } from "bun";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computePressureBudgets } from "../context/compaction.ts";
import type { ModelProvider } from "../core/types.ts";
import { createModelProvider } from "./factory.ts";
import {
  assertNoReservedHeaderConflict,
  assertValidReasoningEffort,
  computeEndpointDigest,
  validateBaseUrl,
} from "./types.ts";
import type {
  AnthropicNativeWebToolsDialect,
  AnthropicThinkingMode,
  FetchLike,
  ModelProviderConfig,
  OpenAiCompletionsMaxTokensField,
  OpenAiCompletionsReasoningDialect,
  OpenAiReasoningSummary,
  ProviderProtocol,
  ReasoningEffort,
} from "./types.ts";

export const MODEL_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const ENV_REF_RE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

const TOP_LEVEL_KEYS = new Set(["default", "profiles"]);
const PROFILE_KEYS = new Set([
  "id",
  "label",
  "protocol",
  "baseUrl",
  "apiKey",
  "modelId",
  "contextWindow",
  "maxOutputTokens",
  "temperature",
  "headers",
  "allowInsecureHttp",
  "defaultEffort",
  "supportedEfforts",
  "sendReasoningContent",
  "includeUsage",
  "reasoningDialect",
  "maxTokensField",
  "nativeWebSearch",
  "nativeWebFetch",
  "nativeWebToolsDialect",
  "anthropicVersion",
  "anthropicThinkingMode",
  "thinkingBudgets",
  "promptCacheKey",
  "reasoningSummary",
]);

export interface ModelProfileDefinition {
  readonly id: string;
  readonly label: string;
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  readonly endpointDigest: string;
  readonly apiKeyTemplate: string;
  readonly modelId: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly temperature?: number;
  readonly headersTemplates?: Readonly<Record<string, string>>;
  readonly allowInsecureHttp: boolean;
  readonly defaultEffort?: ReasoningEffort;
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly sendReasoningContent?: boolean;
  readonly includeUsage?: boolean;
  readonly reasoningDialect?: OpenAiCompletionsReasoningDialect;
  readonly maxTokensField?: OpenAiCompletionsMaxTokensField;
  readonly nativeWebSearch: boolean;
  readonly nativeWebFetch: boolean;
  readonly nativeWebToolsDialect?: AnthropicNativeWebToolsDialect;
  readonly anthropicVersion?: string;
  readonly anthropicThinkingMode?: AnthropicThinkingMode;
  readonly thinkingBudgets?: Readonly<Record<string, number>>;
  readonly promptCacheKey?: string;
  readonly reasoningSummary?: OpenAiReasoningSummary;
}

export interface ModelProfileSummary {
  readonly id: string;
  readonly label: string;
  readonly protocol: ProviderProtocol;
  readonly modelId: string;
  readonly endpointDigest: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly defaultEffort?: ReasoningEffort;
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly nativeWebSearch: boolean;
  readonly nativeWebFetch?: boolean;
  readonly apiKeyConfigured: boolean;
  readonly missingEnvVars: readonly string[];
}

export interface ParsedModelsConfig {
  readonly source: "file" | "env";
  readonly configPath: string | null;
  readonly defaultProfileId: string;
  readonly profiles: readonly ModelProfileDefinition[];
}

export interface ResolvedProfileBuild {
  readonly profile: ModelProfileDefinition;
  readonly summary: ModelProfileSummary;
  readonly reasoningEffort?: ReasoningEffort;
  readonly providerConfig: ModelProviderConfig;
  readonly provider: ModelProvider;
  readonly providerWithoutNative: ModelProvider;
}

export interface LoadModelsConfigOptions {
  readonly configPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly fetch?: FetchLike;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown key "${key}" at ${context}.`);
    }
  }
}

function parseProtocolValue(raw: unknown, fieldPath: string): ProviderProtocol {
  if (
    raw === "anthropic-messages" ||
    raw === "openai-completions" ||
    raw === "openai-responses"
  ) {
    return raw;
  }
  throw new Error(
    `Invalid ${fieldPath}: expected "anthropic-messages", "openai-completions", or "openai-responses".`,
  );
}

function parsePositiveIntValue(raw: unknown, fieldPath: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new Error(`Invalid ${fieldPath}: expected a positive integer.`);
  }
  return raw;
}

function parseOptionalBool(raw: unknown, fieldPath: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new Error(`Invalid ${fieldPath}: expected a boolean.`);
  }
  return raw;
}

function parseEnvPositiveInt(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Environment variable ${key} must be a positive integer, got "${raw}".`);
  }
  return value;
}

function parseEnvBool(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: boolean,
): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "1" || raw === "true" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "no") return false;
  throw new Error(`Invalid boolean for ${key}: "${raw}".`);
}

export function resolveEnvTemplate(
  template: string,
  env: Readonly<Record<string, string | undefined>>,
): { readonly value: string; readonly missingVars: readonly string[] } {
  const missing = new Set<string>();
  const resolved = template.replace(ENV_REF_RE, (_match, varName: string) => {
    const val = env[varName]?.trim();
    if (!val) {
      missing.add(varName);
      return "";
    }
    return val;
  });
  return {
    value: resolved,
    missingVars: [...missing],
  };
}

function validateTemplateSyntax(template: string, fieldPath: string): void {
  const withoutValid = template.replace(ENV_REF_RE, "");
  if (withoutValid.includes("${env:")) {
    throw new Error(`Invalid environment variable reference syntax at ${fieldPath}.`);
  }
}

function buildProviderConfigFromProfile(
  profile: ModelProfileDefinition,
  apiKey: string,
  headers: Readonly<Record<string, string>> | undefined,
  reasoningEffort: ReasoningEffort | undefined,
  nativeWebSearch: boolean,
  nativeWebFetch: boolean,
  fetchFn?: FetchLike,
): ModelProviderConfig {
  const common = {
    baseUrl: profile.baseUrl,
    apiKey,
    modelId: profile.modelId,
    maxOutputTokens: profile.maxOutputTokens,
    allowInsecureHttp: profile.allowInsecureHttp,
    ...(profile.temperature !== undefined ? { temperature: profile.temperature } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(fetchFn ? { fetch: fetchFn } : {}),
  };

  switch (profile.protocol) {
    case "anthropic-messages":
      return {
        ...common,
        protocol: "anthropic-messages",
        ...(profile.anthropicVersion ? { anthropicVersion: profile.anthropicVersion } : {}),
        ...(profile.anthropicThinkingMode ? { thinkingMode: profile.anthropicThinkingMode } : {}),
        ...(profile.thinkingBudgets ? { thinkingBudgets: profile.thinkingBudgets } : {}),
        ...(nativeWebSearch ? { nativeWebSearch: true } : {}),
        ...(nativeWebFetch ? { nativeWebFetch: true } : {}),
        ...(profile.nativeWebToolsDialect
          ? { nativeWebToolsDialect: profile.nativeWebToolsDialect }
          : {}),
      };
    case "openai-completions":
      return {
        ...common,
        protocol: "openai-completions",
        ...(profile.includeUsage !== undefined ? { includeUsage: profile.includeUsage } : {}),
        ...(profile.sendReasoningContent !== undefined
          ? { sendReasoningContent: profile.sendReasoningContent }
          : {}),
        ...(profile.reasoningDialect ? { reasoningDialect: profile.reasoningDialect } : {}),
        ...(profile.maxTokensField ? { maxTokensField: profile.maxTokensField } : {}),
      };
    case "openai-responses":
      return {
        ...common,
        protocol: "openai-responses",
        ...(profile.promptCacheKey ? { promptCacheKey: profile.promptCacheKey } : {}),
        ...(profile.reasoningSummary ? { reasoningSummary: profile.reasoningSummary } : {}),
        ...(nativeWebSearch ? { nativeWebSearch: true } : {}),
      };
  }
}

function dryRunValidateProfile(profile: ModelProfileDefinition): void {
  computePressureBudgets({
    contextWindow: profile.contextWindow,
    maxOutputTokens: profile.maxOutputTokens,
  });

  if (profile.supportedEfforts.length === 0) {
    const cfg = buildProviderConfigFromProfile(
      profile,
      "placeholder-key-for-validation",
      undefined,
      profile.defaultEffort,
      profile.nativeWebSearch,
      profile.nativeWebFetch,
    );
    createModelProvider(cfg);
    return;
  }

  for (const effort of profile.supportedEfforts) {
    const cfg = buildProviderConfigFromProfile(
      profile,
      "placeholder-key-for-validation",
      undefined,
      effort,
      profile.nativeWebSearch,
      profile.nativeWebFetch,
    );
    createModelProvider(cfg);
  }
}

function parseProfileObject(raw: unknown, index: number): ModelProfileDefinition {
  const ctx = `profiles[${index}]`;
  if (!isPlainRecord(raw)) {
    throw new Error(`Expected object at ${ctx}.`);
  }
  assertAllowedKeys(raw, PROFILE_KEYS, ctx);

  const rawId = raw["id"];
  if (typeof rawId !== "string" || !MODEL_PROFILE_ID_RE.test(rawId.trim())) {
    throw new Error(
      `Invalid ${ctx}.id: expected identifier matching ${MODEL_PROFILE_ID_RE.source}.`,
    );
  }
  const id = rawId.trim();

  const rawLabel = raw["label"];
  let label = id;
  if (rawLabel !== undefined) {
    if (typeof rawLabel !== "string" || rawLabel.trim().length === 0) {
      throw new Error(`Invalid ${ctx}.label: expected non-empty string.`);
    }
    label = rawLabel.trim();
  }

  const protocol = parseProtocolValue(raw["protocol"], `${ctx}.protocol`);
  const allowInsecureHttp = parseOptionalBool(raw["allowInsecureHttp"], `${ctx}.allowInsecureHttp`) ?? false;

  const rawBaseUrl = raw["baseUrl"];
  if (typeof rawBaseUrl !== "string" || rawBaseUrl.trim().length === 0) {
    throw new Error(`Invalid ${ctx}.baseUrl: expected non-empty HTTP(S) URL.`);
  }
  const baseUrl = validateBaseUrl(rawBaseUrl, { allowInsecureHttp });
  const endpointDigest = computeEndpointDigest(baseUrl, protocol, { allowInsecureHttp });

  const rawApiKey = raw["apiKey"];
  if (typeof rawApiKey !== "string" || rawApiKey.trim().length === 0) {
    throw new Error(`Invalid ${ctx}.apiKey: expected non-empty string or \${env:VAR} reference.`);
  }
  const apiKeyTemplate = rawApiKey.trim();
  validateTemplateSyntax(apiKeyTemplate, `${ctx}.apiKey`);

  const rawModelId = raw["modelId"];
  if (typeof rawModelId !== "string" || rawModelId.trim().length === 0) {
    throw new Error(`Invalid ${ctx}.modelId: expected non-empty string.`);
  }
  const modelId = rawModelId.trim();

  const contextWindow = parsePositiveIntValue(raw["contextWindow"], `${ctx}.contextWindow`);
  const maxOutputTokens =
    raw["maxOutputTokens"] !== undefined
      ? parsePositiveIntValue(raw["maxOutputTokens"], `${ctx}.maxOutputTokens`)
      : 4_096;

  let temperature: number | undefined;
  if (raw["temperature"] !== undefined) {
    if (typeof raw["temperature"] !== "number" || !Number.isFinite(raw["temperature"]) || raw["temperature"] < 0) {
      throw new Error(`Invalid ${ctx}.temperature: expected non-negative finite number.`);
    }
    temperature = raw["temperature"];
  }

  let headersTemplates: Readonly<Record<string, string>> | undefined;
  if (raw["headers"] !== undefined) {
    if (!isPlainRecord(raw["headers"])) {
      throw new Error(`Invalid ${ctx}.headers: expected string map.`);
    }
    const headersObj: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw["headers"])) {
      if (typeof v !== "string") {
        throw new Error(`Invalid ${ctx}.headers.${k}: expected string.`);
      }
      validateTemplateSyntax(v, `${ctx}.headers.${k}`);
      headersObj[k] = v;
    }
    assertNoReservedHeaderConflict(headersObj);
    headersTemplates = Object.freeze(headersObj);
  }

  const supportedEfforts: ReasoningEffort[] = [];
  if (raw["supportedEfforts"] !== undefined) {
    if (!Array.isArray(raw["supportedEfforts"])) {
      throw new Error(`Invalid ${ctx}.supportedEfforts: expected array of effort strings.`);
    }
    const seen = new Set<string>();
    for (let i = 0; i < raw["supportedEfforts"].length; i++) {
      const item = raw["supportedEfforts"][i];
      if (typeof item !== "string") {
        throw new Error(`Invalid ${ctx}.supportedEfforts[${i}]: expected string.`);
      }
      const normalized = assertValidReasoningEffort(item, `${ctx}.supportedEfforts[${i}]`);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        supportedEfforts.push(normalized);
      }
    }
  }

  let defaultEffort: ReasoningEffort | undefined;
  if (raw["defaultEffort"] !== undefined) {
    if (typeof raw["defaultEffort"] !== "string") {
      throw new Error(`Invalid ${ctx}.defaultEffort: expected string.`);
    }
    defaultEffort = assertValidReasoningEffort(raw["defaultEffort"], `${ctx}.defaultEffort`);
    if (!supportedEfforts.includes(defaultEffort)) {
      throw new Error(
        `Invalid ${ctx}.defaultEffort "${defaultEffort}": must be listed in ${ctx}.supportedEfforts.`,
      );
    }
  }

  const nativeWebSearch = parseOptionalBool(raw["nativeWebSearch"], `${ctx}.nativeWebSearch`) ?? false;
  if (nativeWebSearch && protocol === "openai-completions") {
    throw new Error(
      `Invalid ${ctx}.nativeWebSearch: true requires protocol "anthropic-messages" or "openai-responses".`,
    );
  }

  const nativeWebFetch = parseOptionalBool(raw["nativeWebFetch"], `${ctx}.nativeWebFetch`) ?? false;
  if (nativeWebFetch && protocol !== "anthropic-messages") {
    throw new Error(
      `Invalid ${ctx}.nativeWebFetch: true requires protocol "anthropic-messages".`,
    );
  }

  let nativeWebToolsDialect: AnthropicNativeWebToolsDialect | undefined;
  if (raw["nativeWebToolsDialect"] !== undefined) {
    if (protocol !== "anthropic-messages") {
      throw new Error(
        `Invalid ${ctx}.nativeWebToolsDialect: requires protocol "anthropic-messages".`,
      );
    }
    if (
      raw["nativeWebToolsDialect"] !== "standard" &&
      raw["nativeWebToolsDialect"] !== "deepseek"
    ) {
      throw new Error(
        `Invalid ${ctx}.nativeWebToolsDialect: expected "standard" or "deepseek".`,
      );
    }
    nativeWebToolsDialect = raw["nativeWebToolsDialect"];
  }

  const sendReasoningContent = parseOptionalBool(
    raw["sendReasoningContent"],
    `${ctx}.sendReasoningContent`,
  );
  const includeUsage = parseOptionalBool(raw["includeUsage"], `${ctx}.includeUsage`);

  let reasoningDialect: OpenAiCompletionsReasoningDialect | undefined;
  if (raw["reasoningDialect"] !== undefined) {
    if (raw["reasoningDialect"] !== "openai" && raw["reasoningDialect"] !== "deepseek") {
      throw new Error(`Invalid ${ctx}.reasoningDialect: expected "openai" or "deepseek".`);
    }
    reasoningDialect = raw["reasoningDialect"];
  }

  let maxTokensField: OpenAiCompletionsMaxTokensField | undefined;
  if (raw["maxTokensField"] !== undefined) {
    if (raw["maxTokensField"] !== "max_tokens" && raw["maxTokensField"] !== "max_completion_tokens") {
      throw new Error(
        `Invalid ${ctx}.maxTokensField: expected "max_tokens" or "max_completion_tokens".`,
      );
    }
    maxTokensField = raw["maxTokensField"];
  }

  let anthropicVersion: string | undefined;
  if (raw["anthropicVersion"] !== undefined) {
    if (typeof raw["anthropicVersion"] !== "string" || raw["anthropicVersion"].trim().length === 0) {
      throw new Error(`Invalid ${ctx}.anthropicVersion: expected non-empty string.`);
    }
    anthropicVersion = raw["anthropicVersion"].trim();
  }

  let anthropicThinkingMode: AnthropicThinkingMode | undefined;
  if (raw["anthropicThinkingMode"] !== undefined) {
    if (raw["anthropicThinkingMode"] !== "budget" && raw["anthropicThinkingMode"] !== "adaptive") {
      throw new Error(`Invalid ${ctx}.anthropicThinkingMode: expected "budget" or "adaptive".`);
    }
    anthropicThinkingMode = raw["anthropicThinkingMode"];
  }

  let thinkingBudgets: Readonly<Record<string, number>> | undefined;
  if (raw["thinkingBudgets"] !== undefined) {
    if (!isPlainRecord(raw["thinkingBudgets"])) {
      throw new Error(`Invalid ${ctx}.thinkingBudgets: expected object mapping effort to integer.`);
    }
    const budgetsObj: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw["thinkingBudgets"])) {
      const effortKey = assertValidReasoningEffort(k, `${ctx}.thinkingBudgets.${k}`);
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1_024) {
        throw new Error(`Invalid ${ctx}.thinkingBudgets.${k}: expected integer >= 1024.`);
      }
      budgetsObj[effortKey] = v;
    }
    thinkingBudgets = Object.freeze(budgetsObj);
  }

  let promptCacheKey: string | undefined;
  if (raw["promptCacheKey"] !== undefined) {
    if (typeof raw["promptCacheKey"] !== "string" || raw["promptCacheKey"].trim().length === 0) {
      throw new Error(`Invalid ${ctx}.promptCacheKey: expected non-empty string.`);
    }
    promptCacheKey = raw["promptCacheKey"].trim();
  }

  let reasoningSummary: OpenAiReasoningSummary | undefined;
  if (raw["reasoningSummary"] !== undefined) {
    if (
      raw["reasoningSummary"] !== "auto" &&
      raw["reasoningSummary"] !== "concise" &&
      raw["reasoningSummary"] !== "detailed"
    ) {
      throw new Error(`Invalid ${ctx}.reasoningSummary: expected "auto", "concise", or "detailed".`);
    }
    reasoningSummary = raw["reasoningSummary"];
  }

  const profile: ModelProfileDefinition = Object.freeze({
    id,
    label,
    protocol,
    baseUrl,
    endpointDigest,
    apiKeyTemplate,
    modelId,
    contextWindow,
    maxOutputTokens,
    allowInsecureHttp,
    supportedEfforts: Object.freeze(supportedEfforts),
    nativeWebSearch,
    nativeWebFetch,
    ...(nativeWebToolsDialect ? { nativeWebToolsDialect } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(headersTemplates ? { headersTemplates } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(sendReasoningContent !== undefined ? { sendReasoningContent } : {}),
    ...(includeUsage !== undefined ? { includeUsage } : {}),
    ...(reasoningDialect ? { reasoningDialect } : {}),
    ...(maxTokensField ? { maxTokensField } : {}),
    ...(anthropicVersion ? { anthropicVersion } : {}),
    ...(anthropicThinkingMode ? { anthropicThinkingMode } : {}),
    ...(thinkingBudgets ? { thinkingBudgets } : {}),
    ...(promptCacheKey ? { promptCacheKey } : {}),
    ...(reasoningSummary ? { reasoningSummary } : {}),
  });

  dryRunValidateProfile(profile);
  return profile;
}

export function resolveDefaultModelsConfigPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
): string {
  const override = env["AMADEUS_MODELS_CONFIG"]?.trim();
  if (override && override.length > 0) {
    return path.resolve(override);
  }
  return path.join(homeDir, ".amadeus", "models.yaml");
}

export function parseModelsConfigYaml(
  rawYaml: string,
  configPath: string | null = null,
): ParsedModelsConfig {
  let parsed: unknown;
  try {
    parsed = YAML.parse(rawYaml);
  } catch {
    throw new Error("Failed to parse models.yaml: invalid YAML syntax.");
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("Invalid models.yaml: expected top-level YAML mapping.");
  }
  assertAllowedKeys(parsed, TOP_LEVEL_KEYS, "models.yaml");

  const rawProfiles = parsed["profiles"];
  if (!Array.isArray(rawProfiles) || rawProfiles.length === 0) {
    throw new Error('Invalid models.yaml: "profiles" must be a non-empty array.');
  }

  const profiles: ModelProfileDefinition[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawProfiles.length; i++) {
    const profile = parseProfileObject(rawProfiles[i], i);
    if (seenIds.has(profile.id)) {
      throw new Error(`Duplicate model profile id "${profile.id}" in models.yaml.`);
    }
    seenIds.add(profile.id);
    profiles.push(profile);
  }

  let defaultProfileId = profiles[0]!.id;
  if (parsed["default"] !== undefined) {
    if (typeof parsed["default"] !== "string" || parsed["default"].trim().length === 0) {
      throw new Error('Invalid models.yaml: "default" must be a non-empty profile id.');
    }
    const requestedDefault = parsed["default"].trim();
    if (!seenIds.has(requestedDefault)) {
      throw new Error(
        `Invalid models.yaml: default profile "${requestedDefault}" does not exist in profiles.`,
      );
    }
    defaultProfileId = requestedDefault;
  }

  return Object.freeze({
    source: "file" as const,
    configPath,
    defaultProfileId,
    profiles: Object.freeze(profiles),
  });
}

export function buildModelsConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedModelsConfig {
  const rawProtocol = env["AMADEUS_PROTOCOL"]?.trim() || "openai-completions";
  const protocol = parseProtocolValue(rawProtocol, "AMADEUS_PROTOCOL");
  const rawBaseUrl = env["AMADEUS_BASE_URL"]?.trim() ?? "";
  const apiKey = env["AMADEUS_API_KEY"]?.trim() ?? "";
  const modelId = env["AMADEUS_MODEL"]?.trim() ?? "";
  if (!rawBaseUrl || !apiKey || !modelId) {
    throw new Error(
      "Missing required environment variables: AMADEUS_BASE_URL, AMADEUS_API_KEY, AMADEUS_MODEL.",
    );
  }

  const allowInsecureHttp = parseEnvBool(env, "AMADEUS_ALLOW_INSECURE_HTTP", false);
  const baseUrl = validateBaseUrl(rawBaseUrl, { allowInsecureHttp });
  const endpointDigest = computeEndpointDigest(baseUrl, protocol, { allowInsecureHttp });
  const contextWindow = parseEnvPositiveInt(env, "AMADEUS_CONTEXT_WINDOW", 128_000);
  const maxOutputTokens = parseEnvPositiveInt(env, "AMADEUS_MAX_OUTPUT_TOKENS", 4_096);
  const nativeWebSearch = parseEnvBool(env, "AMADEUS_NATIVE_WEB_SEARCH", false);
  if (nativeWebSearch && protocol === "openai-completions") {
    throw new Error(
      'AMADEUS_NATIVE_WEB_SEARCH=true requires AMADEUS_PROTOCOL="anthropic-messages" or "openai-responses".',
    );
  }
  const nativeWebFetch = parseEnvBool(env, "AMADEUS_NATIVE_WEB_FETCH", false);
  if (nativeWebFetch && protocol !== "anthropic-messages") {
    throw new Error(
      'AMADEUS_NATIVE_WEB_FETCH=true requires AMADEUS_PROTOCOL="anthropic-messages".',
    );
  }
  const rawNativeWebDialect = env["AMADEUS_NATIVE_WEB_TOOLS_DIALECT"]?.trim();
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
  const rawDialect = env["AMADEUS_REASONING_DIALECT"]?.trim();
  const reasoningDialect: OpenAiCompletionsReasoningDialect | undefined =
    rawDialect === "openai" || rawDialect === "deepseek" ? rawDialect : undefined;
  if (rawDialect && !reasoningDialect) {
    throw new Error(
      `Invalid AMADEUS_REASONING_DIALECT "${rawDialect}": expected "openai" or "deepseek".`,
    );
  }
  const sendReasoningContent = parseEnvBool(
    env,
    "AMADEUS_SEND_REASONING",
    reasoningDialect === "deepseek",
  );

  const rawEffort = env["AMADEUS_REASONING_EFFORT"]?.trim();
  const defaultEffort = rawEffort
    ? assertValidReasoningEffort(rawEffort, "AMADEUS_REASONING_EFFORT")
    : undefined;

  const rawSupported = env["AMADEUS_SUPPORTED_EFFORTS"]?.trim();
  const supportedSet = new Set<ReasoningEffort>();
  if (rawSupported) {
    for (const part of rawSupported.split(",")) {
      const token = part.trim();
      if (token.length > 0) {
        supportedSet.add(assertValidReasoningEffort(token, "AMADEUS_SUPPORTED_EFFORTS"));
      }
    }
  } else if (reasoningDialect === "deepseek") {
    supportedSet.add("off");
    supportedSet.add("on");
  }
  if (defaultEffort !== undefined) {
    supportedSet.add(defaultEffort);
  }
  const supportedEfforts = [...supportedSet];

  const profile: ModelProfileDefinition = Object.freeze({
    id: "default",
    label: modelId,
    protocol,
    baseUrl,
    endpointDigest,
    apiKeyTemplate: apiKey,
    modelId,
    contextWindow,
    maxOutputTokens,
    allowInsecureHttp,
    supportedEfforts: Object.freeze(supportedEfforts),
    nativeWebSearch,
    nativeWebFetch,
    ...(nativeWebToolsDialect ? { nativeWebToolsDialect } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(protocol === "openai-completions"
      ? {
          sendReasoningContent,
          ...(reasoningDialect !== undefined ? { reasoningDialect } : {}),
        }
      : {}),
  });

  dryRunValidateProfile(profile);

  return Object.freeze({
    source: "env" as const,
    configPath: null,
    defaultProfileId: "default",
    profiles: Object.freeze([profile]),
  });
}

function summarizeProfile(
  profile: ModelProfileDefinition,
  env: Readonly<Record<string, string | undefined>>,
): ModelProfileSummary {
  const missing = new Set<string>();
  const keyRes = resolveEnvTemplate(profile.apiKeyTemplate, env);
  for (const name of keyRes.missingVars) missing.add(name);
  if (profile.headersTemplates) {
    for (const tmpl of Object.values(profile.headersTemplates)) {
      const hRes = resolveEnvTemplate(tmpl, env);
      for (const name of hRes.missingVars) missing.add(name);
    }
  }
  const apiKeyConfigured = missing.size === 0 && keyRes.value.trim().length > 0;
  return Object.freeze({
    id: profile.id,
    label: profile.label,
    protocol: profile.protocol,
    modelId: profile.modelId,
    endpointDigest: profile.endpointDigest,
    contextWindow: profile.contextWindow,
    maxOutputTokens: profile.maxOutputTokens,
    ...(profile.defaultEffort !== undefined ? { defaultEffort: profile.defaultEffort } : {}),
    supportedEfforts: profile.supportedEfforts,
    nativeWebSearch: profile.nativeWebSearch,
    nativeWebFetch: profile.nativeWebFetch,
    apiKeyConfigured,
    missingEnvVars: Object.freeze([...missing]),
  });
}

export async function loadModelsConfig(
  options: LoadModelsConfigOptions = {},
): Promise<ParsedModelsConfig> {
  const env = options.env ?? process.env;
  const targetPath = options.configPath
    ? path.resolve(options.configPath)
    : resolveDefaultModelsConfigPath(env, options.homeDir);

  let rawText: string;
  try {
    rawText = await readFile(targetPath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { readonly code?: string }).code
        : undefined;
    if (code === "ENOENT") {
      return buildModelsConfigFromEnv(env);
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read models config "${targetPath}": ${msg}`);
  }

  return parseModelsConfigYaml(rawText, targetPath);
}

export class ModelProfileRegistry {
  private config: ParsedModelsConfig;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly fetchFn?: FetchLike;
  private readonly reloadFn?: () => Promise<ParsedModelsConfig>;

  constructor(params: {
    readonly config: ParsedModelsConfig;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetch?: FetchLike;
    readonly reload?: () => Promise<ParsedModelsConfig>;
  }) {
    this.config = params.config;
    this.env = params.env ?? process.env;
    if (params.fetch) this.fetchFn = params.fetch;
    if (params.reload) this.reloadFn = params.reload;
  }

  getSource(): "file" | "env" {
    return this.config.source;
  }

  getConfigPath(): string | null {
    return this.config.configPath;
  }

  getDefaultProfileId(): string {
    return this.config.defaultProfileId;
  }

  listProfiles(): readonly ModelProfileSummary[] {
    return Object.freeze(this.config.profiles.map((p) => summarizeProfile(p, this.env)));
  }

  getProfile(profileId: string): ModelProfileDefinition | undefined {
    return this.config.profiles.find((p) => p.id === profileId);
  }

  async reloadFromDisk(): Promise<readonly ModelProfileSummary[]> {
    if (!this.reloadFn) {
      return this.listProfiles();
    }
    const nextConfig = await this.reloadFn();
    this.config = nextConfig;
    return this.listProfiles();
  }

  resolveProfile(
    profileId: string,
    requestedEffort?: ReasoningEffort,
    options?: {
      readonly suppressNativeWebSearch?: boolean;
      readonly suppressNativeWebFetch?: boolean;
    },
  ): ResolvedProfileBuild {
    const profile = this.getProfile(profileId);
    if (!profile) {
      throw new Error(`Unknown model profile "${profileId}".`);
    }

    let effort: ReasoningEffort | undefined;
    if (requestedEffort !== undefined) {
      const normalized = assertValidReasoningEffort(requestedEffort);
      if (profile.supportedEfforts.length === 0) {
        throw new Error(
          `Model profile "${profile.id}" does not support reasoning effort selection.`,
        );
      }
      if (!profile.supportedEfforts.includes(normalized)) {
        throw new Error(
          `Reasoning effort "${normalized}" is not supported by profile "${profile.id}". Supported: ${profile.supportedEfforts.join(", ")}.`,
        );
      }
      effort = normalized;
    } else {
      effort = profile.defaultEffort;
    }

    const keyRes = resolveEnvTemplate(profile.apiKeyTemplate, this.env);
    if (keyRes.missingVars.length > 0) {
      throw new Error(
        `Model profile "${profile.id}" is missing required environment variable(s): ${keyRes.missingVars.join(", ")}.`,
      );
    }
    const apiKey = keyRes.value.trim();
    if (apiKey.length === 0) {
      throw new Error(`Model profile "${profile.id}" resolved to an empty API key.`);
    }

    let resolvedHeaders: Readonly<Record<string, string>> | undefined;
    if (profile.headersTemplates) {
      const outHeaders: Record<string, string> = {};
      for (const [k, tmpl] of Object.entries(profile.headersTemplates)) {
        const hRes = resolveEnvTemplate(tmpl, this.env);
        if (hRes.missingVars.length > 0) {
          throw new Error(
            `Model profile "${profile.id}" header "${k}" is missing environment variable(s): ${hRes.missingVars.join(", ")}.`,
          );
        }
        outHeaders[k] = hRes.value;
      }
      assertNoReservedHeaderConflict(outHeaders);
      resolvedHeaders = Object.freeze(outHeaders);
    }

    const effectiveNativeSearch =
      options?.suppressNativeWebSearch === true ? false : profile.nativeWebSearch;
    const effectiveNativeFetch =
      options?.suppressNativeWebFetch === true ? false : profile.nativeWebFetch;
    const providerConfig = buildProviderConfigFromProfile(
      profile,
      apiKey,
      resolvedHeaders,
      effort,
      effectiveNativeSearch,
      effectiveNativeFetch,
      this.fetchFn,
    );
    const provider = createModelProvider(providerConfig);

    const providerWithoutNative =
      effectiveNativeSearch || effectiveNativeFetch
        ? createModelProvider(
            buildProviderConfigFromProfile(
              profile,
              apiKey,
              resolvedHeaders,
              effort,
              false,
              false,
              this.fetchFn,
            ),
          )
        : provider;

    return {
      profile,
      summary: summarizeProfile(profile, this.env),
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      providerConfig,
      provider,
      providerWithoutNative,
    };
  }
}

export function createDelegatingModelProvider(getTarget: () => ModelProvider): ModelProvider {
  return {
    get modelId(): string {
      return getTarget().modelId;
    },
    get protocol(): string | undefined {
      return getTarget().protocol;
    },
    get endpointDigest(): string | undefined {
      return getTarget().endpointDigest;
    },
    stream(params) {
      const snapshot = getTarget();
      return snapshot.stream(params);
    },
  };
}
