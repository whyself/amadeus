import type { HostPlugin } from "../../host/types.ts";

export const DS_WEB_TOOLS_PLUGIN_NAME = "ds-web-tools";
export const DS_WEB_SEARCH_TOOL_NAME = "ds_web_search";
export const DS_WEB_FETCH_TOOL_NAME = "ds_web_fetch";

export const DEFAULT_DS_WEB_TOOLS_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_DS_WEB_TOOLS_TIMEOUT_MS = 20_000;
export const DEFAULT_DS_WEB_TOOLS_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_DS_WEB_SEARCH_COUNT = 10;
export const MAX_DS_WEB_SEARCH_COUNT = 20;
export const MAX_DS_WEB_SEARCH_QUERY_CHARS = 128;
export const MAX_DS_WEB_SEARCH_ORI_QUESTION_CHARS = 512;
export const MAX_DS_WEB_FETCH_URL_CHARS = 8_192;

export type DsWebToolsConflictPolicy = "yield_to_native" | "force_plugin";

export interface DsWebToolsNativeCapabilities {
  readonly webSearch?: boolean;
  readonly webFetch?: boolean;
}

export interface DsWebToolsPolicyConfig {
  readonly allowedDomains?: readonly string[];
  readonly denyDomains?: readonly string[];
}

export type DsWebToolsApiKeyProvider =
  | string
  | ((signal: AbortSignal) => string | Promise<string>);

export type DsWebToolsFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface DsWebToolsPluginOptions {
  readonly apiKey?: DsWebToolsApiKeyProvider;
  readonly baseUrl?: string;
  readonly allowInsecureHttpLoopback?: boolean;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly localization?: string;
  readonly nativeCapabilities?: DsWebToolsNativeCapabilities;
  readonly conflictPolicy?: DsWebToolsConflictPolicy;
  readonly policy?: DsWebToolsPolicyConfig;
  readonly fetch?: DsWebToolsFetchLike;
  readonly onError?: (source: string, error: unknown) => void;
}

export interface DsWebSearchRequest {
  readonly query: string;
  readonly count?: number;
  readonly oriQuestion?: string;
  readonly localization?: string;
  readonly needContent?: boolean;
}

export interface DsWebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly summary: string;
  readonly rerankScore?: number;
  readonly content?: string;
}

export interface DsWebSearchResponse {
  readonly results: readonly DsWebSearchResultItem[];
}

export interface DsWebFetchRequest {
  readonly url: string;
}

export interface DsWebFetchResponse {
  readonly title: string;
  readonly content: string;
}

export type DsWebToolsErrorCode =
  | "invalid_input"
  | "policy_denied"
  | "missing_api_key"
  | "http_error"
  | "timeout"
  | "response_too_large"
  | "invalid_response"
  | "network_error"
  | "aborted";

export interface DsWebToolsErrorOptions {
  readonly code: DsWebToolsErrorCode;
  readonly statusCode?: number;
  readonly cause?: unknown;
}

export class DsWebToolsError extends Error {
  readonly code: DsWebToolsErrorCode;
  readonly statusCode: number | undefined;

  constructor(message: string, options: DsWebToolsErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "DsWebToolsError";
    this.code = options.code;
    this.statusCode = options.statusCode;
  }
}

export interface DsWebToolsStats {
  readonly searchCalls: number;
  readonly searchErrors: number;
  readonly fetchCalls: number;
  readonly fetchErrors: number;
  readonly lastCallAt: string | null;
  readonly lastError: string | null;
}

export interface DsWebToolsStatusView {
  readonly active: boolean;
  readonly apiKeyConfigured: boolean;
  readonly baseUrl: string;
  readonly conflictPolicy: DsWebToolsConflictPolicy;
  readonly nativeCapabilities: {
    readonly webSearch: boolean;
    readonly webFetch: boolean;
  };
  readonly registeredTools: readonly string[];
  readonly skippedReasons: Readonly<Record<string, string>>;
  readonly allowedDomains: readonly string[];
  readonly denyDomains: readonly string[];
  readonly stats: DsWebToolsStats;
}

export interface DsWebToolsPluginHandle {
  readonly plugin: HostPlugin;
  getStatus(): DsWebToolsStatusView;
}
