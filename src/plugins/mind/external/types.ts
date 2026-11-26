import path from "node:path";

export const EXTERNAL_AGENT_IDS = ["claude-code", "codex", "agy"] as const;

export type ExternalAgentId = (typeof EXTERNAL_AGENT_IDS)[number];

export const EXTERNAL_PARSER_VERSION = 1;
export const EXTERNAL_BUILTIN_SOURCE_PLUGIN_PREFIX = "mind:external:";
export const DEFAULT_EXTERNAL_DEBOUNCE_MS = 5_000;
export const DEFAULT_EXTERNAL_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_EXTERNAL_MAX_LINE_CHARS = 2_000_000;
export const DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS = 4_000;
export const DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS = 200_000;
export const DEFAULT_EXTERNAL_MAX_SUMMARIES_DB_BYTES = 64 * 1024 * 1024;
export const DEFAULT_EXTERNAL_READ_PAGE_CHARS = 2_000;
export const MAX_EXTERNAL_READ_PAGE_CHARS = 2_600;

export type ExternalSourceOverride =
  | boolean
  | {
      readonly enabled?: boolean;
      readonly roots?: readonly string[];
    };

export interface ExternalSessionsSourcesConfig {
  readonly claudeCode?: ExternalSourceOverride;
  readonly codex?: ExternalSourceOverride;
  readonly agy?: ExternalSourceOverride;
}

export interface ExternalSessionsConfig {
  readonly sources?: ExternalSessionsSourcesConfig;
  readonly debounceMs?: number;
  readonly maxFileBytes?: number;
  readonly maxLineChars?: number;
  readonly maxSingleMessageChars?: number;
  readonly maxSessionBodyChars?: number;
  readonly maxSummariesDbBytes?: number;
  readonly watchEnabled?: boolean;
  readonly homeDir?: string;
}

export interface ResolvedExternalSourceConfig {
  readonly agent: ExternalAgentId;
  readonly enabled: boolean;
  readonly customRoots?: readonly string[];
}

export interface ExternalSessionMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestampMs: number;
}

export interface NormalizedExternalSession {
  readonly agent: ExternalAgentId;
  readonly sessionId: string;
  readonly projectName?: string;
  readonly title: string;
  readonly updatedAtMs: number;
  readonly messages: readonly ExternalSessionMessage[];
  readonly sourcePath: string;
  readonly metaSignature: string;
}

export interface ExternalCandidateFile {
  readonly agent: ExternalAgentId;
  readonly rootDir: string;
  readonly rootPriority: number;
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly hintedSessionId?: string;
  readonly metaSignature?: string;
  readonly summaryAvailable?: boolean;
  readonly isSubagent?: boolean;
  readonly summaryTitle?: string;
  readonly summaryProjectName?: string;
}

export interface ExternalDiscoverResult {
  readonly complete: boolean;
  readonly completeExistingRoots: readonly string[];
  readonly candidates: readonly ExternalCandidateFile[];
}

export interface ExternalSyncStateRow {
  readonly agent: ExternalAgentId;
  readonly sessionId: string;
  readonly docId: string;
  readonly candidatePath: string;
  readonly parserVersion: number;
  readonly fileMtimeMs: number;
  readonly fileSize: number;
  readonly metaSignature: string;
  readonly syncedAtMs: number;
  readonly validFromMs?: number;
}

export interface ExternalSyncOutcome {
  readonly scannedFiles: number;
  readonly indexedSessions: number;
  readonly skippedUnchanged: number;
  readonly removedSessions: number;
  readonly failedFiles: number;
}

export function isExternalAgentId(value: string): value is ExternalAgentId {
  return value === "claude-code" || value === "codex" || value === "agy";
}

export function externalSourcePluginName(agent: ExternalAgentId): string {
  return `${EXTERNAL_BUILTIN_SOURCE_PLUGIN_PREFIX}${agent}`;
}

export function parseExternalAgentFromSourcePlugin(sourcePlugin: string): ExternalAgentId | null {
  if (!sourcePlugin.startsWith(EXTERNAL_BUILTIN_SOURCE_PLUGIN_PREFIX)) {
    return null;
  }
  const rest = sourcePlugin.slice(EXTERNAL_BUILTIN_SOURCE_PLUGIN_PREFIX.length);
  return isExternalAgentId(rest) ? rest : null;
}

export function encodeExternalBuiltinDocId(agent: ExternalAgentId, sessionId: string): string {
  return `ext:${agent}:${encodeURIComponent(sessionId)}`;
}

export function resolveExternalSourceConfigs(
  config?: ExternalSessionsConfig,
): ReadonlyMap<ExternalAgentId, ResolvedExternalSourceConfig> {
  const resolveOne = (
    agent: ExternalAgentId,
    override: ExternalSourceOverride | undefined,
  ): ResolvedExternalSourceConfig => {
    if (override === undefined) {
      return { agent, enabled: true };
    }
    if (typeof override === "boolean") {
      return { agent, enabled: override };
    }
    const roots =
      override.roots && override.roots.length > 0
        ? override.roots.map((item) => path.resolve(item))
        : undefined;
    return {
      agent,
      enabled: override.enabled ?? true,
      ...(roots ? { customRoots: roots } : {}),
    };
  };

  return new Map<ExternalAgentId, ResolvedExternalSourceConfig>([
    ["claude-code", resolveOne("claude-code", config?.sources?.claudeCode)],
    ["codex", resolveOne("codex", config?.sources?.codex)],
    ["agy", resolveOne("agy", config?.sources?.agy)],
  ]);
}
