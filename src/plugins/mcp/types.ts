import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JsonSchemaObject } from "../../core/types.ts";
import type { FetchLike } from "../../providers/types.ts";
import type { PermissionPolicyConfig } from "../../runtime/types.ts";

export type McpServerDefaultPolicy = "allow" | "ask" | "deny";

export type McpOAuthFlow = "auto" | "pkce" | "device";

export interface McpHttpAuthNone {
  readonly type: "none";
}

export interface McpHttpAuthBearer {
  readonly type: "bearer";
  readonly token: string;
}

export interface McpHttpAuthOAuth {
  readonly type: "oauth";
  readonly flow?: McpOAuthFlow;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly scopes?: readonly string[];
  readonly callbackHost?: string;
  readonly callbackPort?: number;
  readonly callbackPath?: string;
}

export type McpHttpAuthConfig = McpHttpAuthNone | McpHttpAuthBearer | McpHttpAuthOAuth;

export interface McpReconnectConfig {
  readonly enabled?: boolean;
  readonly maxAttempts?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
}

export const MAX_CONFIG_INSTRUCTION_CHARS = 4_000;
export const DEFAULT_MAX_ALWAYS_LOAD_TOOLS_PER_SERVER = 64;

export interface McpServerBaseConfig {
  readonly id: string;
  readonly enabled?: boolean;
  readonly alwaysLoad?: boolean;
  readonly defaultPolicy?: McpServerDefaultPolicy;
  readonly trustReadOnlyHint?: boolean;
  readonly instructions?: string;
  readonly includeTools?: readonly string[];
  readonly excludeTools?: readonly string[];
  readonly connectTimeoutMs?: number;
  readonly toolCallTimeoutMs?: number;
  readonly reconnect?: McpReconnectConfig;
}

export interface McpStdioServerConfig extends McpServerBaseConfig {
  readonly transport: "stdio";
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

export interface McpStreamableHttpServerConfig extends McpServerBaseConfig {
  readonly transport: "streamable-http";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly auth?: McpHttpAuthConfig;
}

export type McpServerConfig = McpStdioServerConfig | McpStreamableHttpServerConfig;

export interface McpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface IndexedMcpTool {
  readonly qualifiedName: string;
  readonly serverId: string;
  readonly rawName: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly schemaDigest: string;
  readonly connectionGeneration: number;
  readonly annotations?: McpToolAnnotations;
  readonly taskRequired?: boolean;
}

export interface McpResourceSummary {
  readonly serverId: string;
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpPromptSummary {
  readonly serverId: string;
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly {
    readonly name: string;
    readonly description?: string;
    readonly required?: boolean;
  }[];
}

export type McpServerStatus =
  | "disabled"
  | "disconnected"
  | "connecting"
  | "auth_required"
  | "connected"
  | "error";

export interface McpServerView {
  readonly id: string;
  readonly transport: McpServerConfig["transport"];
  readonly enabled: boolean;
  readonly alwaysLoad: boolean;
  readonly defaultPolicy: McpServerDefaultPolicy;
  readonly trustReadOnlyHint: boolean;
  readonly status: McpServerStatus;
  readonly toolCount: number;
  readonly resourceSupported: boolean;
  readonly promptSupported: boolean;
  readonly serverVersion?: string;
  readonly instructions?: string;
  readonly lastError?: string;
}

export interface StoredOAuthTokens {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly refreshToken?: string;
  readonly scope?: string;
  readonly expiresAtMs?: number;
}

export interface StoredOAuthClientRegistration {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUri?: string;
  readonly tokenEndpointAuthMethod?: string;
  readonly clientSecretExpiresAtSec?: number;
}

export interface StoredOAuthBinding {
  readonly serverUrl: string;
  readonly resourceUrl: string;
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly clientId?: string;
}

export interface StoredServerAuthRecord {
  readonly tokens?: StoredOAuthTokens;
  readonly registration?: StoredOAuthClientRegistration;
  readonly binding?: StoredOAuthBinding;
  readonly version?: string;
  readonly updatedAt: string;
}

export interface McpTokenStore {
  load(serverId: string): Promise<StoredServerAuthRecord | null>;
  save(serverId: string, record: StoredServerAuthRecord): Promise<void>;
  compareAndSave(
    serverId: string,
    expectedVersion: string,
    record: StoredServerAuthRecord,
  ): Promise<boolean>;
  clear(serverId: string): Promise<void>;
}

export interface McpDeviceCodePrompt {
  readonly serverId: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly userCode: string;
  readonly expiresInSec: number;
}

export interface McpOAuthInteraction {
  readonly openAuthorizationUrl?: (url: string, serverId: string) => Promise<void> | void;
  readonly showDeviceCode?: (prompt: McpDeviceCodePrompt) => Promise<void> | void;
}

export interface McpServerStatusEvent {
  readonly serverId: string;
  readonly prev: McpServerStatus;
  readonly next: McpServerStatus;
  readonly error?: string;
}

export type McpTransportFactory = (
  spec: McpServerConfig,
  options: {
    readonly fetch: FetchLike;
    readonly headers: Readonly<Record<string, string>>;
    readonly env: Record<string, string>;
  },
) => Transport;

export interface McpManagerOptions {
  readonly servers: readonly McpServerConfig[];
  readonly tokenStore?: McpTokenStore;
  readonly oauthInteraction?: McpOAuthInteraction;
  readonly fetch?: FetchLike;
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  readonly transportFactory?: McpTransportFactory;
  readonly maxImageBytes?: number;
  readonly maxRawOutputChars?: number;
  readonly maxInstructionChars?: number;
  readonly maxInstructionAggregateChars?: number;
  readonly maxResponseBytes?: number;
  readonly maxTotalTools?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly initialRedactedSecrets?: readonly string[];
  readonly onStatusChange?: (event: McpServerStatusEvent) => void;
  readonly onToolsChanged?: (serverId: string) => void;
  readonly onError?: (source: string, error: unknown) => void;
}

export interface McpPluginOptions extends McpManagerOptions {
  readonly permissionPolicy?: PermissionPolicyConfig;
  readonly exposeResourceTools?: boolean;
  readonly enablePromptCommands?: boolean;
  readonly maxAlwaysLoadToolsPerServer?: number;
}

export interface McpConfigFile {
  readonly servers: readonly McpServerConfig[];
}
