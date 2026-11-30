import type { LlmUsage, ModelProvider } from "../../core/types.ts";
import type { HostPlugin } from "../../host/types.ts";
import type {
  ExternalAgentId,
  ExternalSessionsConfig,
  ExternalSyncOutcome,
} from "./external/types.ts";

export const MIND_PLUGIN_NAME = "mind";

export const MIND_READ_TOPIC_TOOL_NAME = "mind_read_topic";
export const MIND_SEARCH_TOPICS_TOOL_NAME = "mind_search_topics";
export const MIND_SEARCH_HISTORY_TOOL_NAME = "mind_search_history";
export const MIND_READ_HISTORY_TOOL_NAME = "mind_read_history";
export const MIND_WRITE_TOOL_NAME = "mind_write";

export const MIND_INDEX_SESSIONS_EVENT = "mind.index_sessions";
export const MIND_REMOVE_SESSIONS_EVENT = "mind.remove_sessions";
export const MIND_SYNC_PROGRESS_EVENT = "mind.sync_progress";

export type MindSyncTriggerMode = "manual" | "sealed_auto";

export type MindSyncProgressPhase = "daydream" | "external_sync" | "completed" | "failed";

export interface MindSyncProgressEvent {
  readonly syncId: string;
  readonly mode: MindSyncTriggerMode;
  readonly phase: MindSyncProgressPhase;
  readonly batchIndex?: number;
  readonly totalBatches?: number;
  readonly processedBatches: number;
  readonly appliedOps: number;
  readonly skippedDuplicates: number;
  readonly cursor: string | null;
  readonly externalIndexed?: number;
  readonly error?: string;
}

export interface DaydreamProgressUpdate {
  readonly batchIndex: number;
  readonly totalBatches: number;
  readonly processedBatches: number;
  readonly appliedOps: number;
  readonly skippedDuplicates: number;
  readonly cursor: MindCursor | null;
}

export const MEMORY_SECTIONS = [
  "用户画像与偏好",
  "长期背景与关系",
  "近期动态与待跟进",
] as const;

export type MemorySectionName = (typeof MEMORY_SECTIONS)[number];

export const DEFAULT_MAX_MEMORY_LINES = 120;
export const DEFAULT_MAX_MEMORY_CHARS = 6_000;
export const DEFAULT_MAX_TOPIC_CHARS = 16_000;
export const DEFAULT_MAX_TOPICS = 40;
export const DEFAULT_MAX_ENTRY_CHARS = 300;
export const DEFAULT_MAX_BATCH_CHARS = 16_000;
export const DEFAULT_MAX_SINGLE_MESSAGE_CHARS = 12_000;
export const DEFAULT_MAX_OPS_PER_BATCH = 30;
export const MAX_MIND_WRITE_BATCH_OPS = 20;
export const DEFAULT_DAYDREAM_MAX_STEPS = 12;
export const DEFAULT_DAYDREAM_MAX_CORRECTION_RETRIES = 3;
export const DEFAULT_DAYDREAM_STEP_TIMEOUT_MS = 120_000;
export const DEFAULT_HISTORY_HALF_LIFE_DAYS = 45;
export const DEFAULT_HISTORY_DECAY_FLOOR = 0.35;
export const DEFAULT_LOCK_TIMEOUT_MS = 3_000;
export const DEFAULT_LOCK_POLL_MS = 40;
export const MAX_EXTERNAL_INDEX_BATCH = 64;
export const MAX_EXTERNAL_DOC_BODY_CHARS = 200_000;

export interface MindBudgets {
  readonly maxMemoryLines: number;
  readonly maxMemoryChars: number;
  readonly maxTopicChars: number;
  readonly maxTopics: number;
  readonly maxEntryChars: number;
}

export interface MindToggles {
  readonly injectSoul: boolean;
  readonly injectMemory: boolean;
  readonly autoDaydream: boolean;
  readonly indexExternalSessions: boolean;
}

export interface MindPluginOptions {
  readonly dataDir?: string;
  readonly modelProvider: ModelProvider;
  readonly trustedChannels?: readonly string[];
  readonly allowedIndexSources?: readonly string[];
  readonly externalSessions?: ExternalSessionsConfig;
  readonly initialToggles?: Partial<MindToggles>;
  readonly budgets?: Partial<MindBudgets>;
  readonly maxBatchChars?: number;
  readonly maxSingleMessageChars?: number;
  readonly maxOpsPerBatch?: number;
  readonly daydreamMaxSteps?: number;
  readonly daydreamMaxCorrectionRetries?: number;
  readonly daydreamStepTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
  readonly now?: () => Date;
  readonly onError?: (source: string, error: unknown) => void;
}

export interface MindEntry {
  readonly rawLine: string;
  readonly text: string;
  readonly date?: string;
  readonly source?: string;
  readonly section: string;
  readonly lineIndex?: number;
}

export interface ParsedMemoryFile {
  readonly sections: ReadonlyMap<MemorySectionName, readonly MindEntry[]>;
  readonly rawText: string;
  readonly lineCount: number;
  readonly charCount: number;
}

export interface TopicSectionBlock {
  readonly heading: string;
  readonly entries: readonly MindEntry[];
}

export interface ParsedTopicFile {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly updated: string;
  readonly sections: readonly TopicSectionBlock[];
  readonly rawText: string;
  readonly charCount: number;
}

export interface TopicOutline {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly updated: string;
  readonly sections: readonly string[];
  readonly charCount: number;
  readonly maxChars: number;
}

export interface CuratedSearchHit {
  readonly target: string;
  readonly title: string;
  readonly section: string;
  readonly entry: MindEntry;
  readonly score: number;
}

export type MindWriteActor = "user_explicit" | "daydream";

export type MindWriteOp =
  | {
      readonly op: "add";
      readonly target: string;
      readonly section?: string;
      readonly title?: string;
      readonly summary?: string;
      readonly text: string;
      readonly source?: string;
    }
  | {
      readonly op: "edit";
      readonly target: string;
      readonly match: string;
      readonly text: string;
      readonly source?: string;
    }
  | {
      readonly op: "remove";
      readonly target: string;
      readonly match: string;
    };

export interface MindJournalRecord {
  readonly ts: string;
  readonly actor: MindWriteActor;
  readonly op: "add" | "edit" | "remove";
  readonly target: string;
  readonly section?: string;
  readonly before?: string;
  readonly after?: string;
  readonly source?: string;
  readonly summary?: string;
  readonly usage?: LlmUsage;
}

export interface MindWriteResult {
  readonly applied: number;
  readonly skippedDuplicates: number;
  readonly changed: boolean;
  readonly touchedTargets: readonly string[];
  readonly removedTopics: readonly string[];
}

export interface MindCursor {
  readonly version: 1;
  readonly segment: number;
  readonly lastSeq: number;
}

export interface CleanedMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly ts: string;
  readonly segment: number;
  readonly seq: number;
  readonly anchor: string;
  readonly date: string;
}

export interface CleanedTurn {
  readonly trusted: boolean;
  readonly messages: readonly CleanedMessage[];
  readonly startSegment: number;
  readonly startSeq: number;
  readonly endSegment: number;
  readonly endSeq: number;
}

export interface CleanedBatch {
  readonly formattedTranscript: string;
  readonly hasTrustedUserMessage: boolean;
  readonly validSources: ReadonlyMap<string, string>;
  readonly endCursor: MindCursor;
  readonly turnCount: number;
}

export type HistorySourceType = "session" | "external_harness";

export interface HistoryDocumentInput {
  readonly docId: string;
  readonly sourceType: HistorySourceType;
  readonly sourcePlugin: string;
  readonly validFromMs: number;
  readonly sourceRef: string;
  readonly title: string;
  readonly body: string;
  readonly agent?: string;
  readonly project?: string;
}

export interface HistorySearchOptions {
  readonly query: string;
  readonly sourceTypes?: readonly HistorySourceType[];
  readonly agent?: ExternalAgentId;
  readonly project?: string;
  readonly allowedBuiltinExternalAgents?: readonly ExternalAgentId[];
  readonly limit?: number;
  readonly nowMs?: number;
}

export interface HistorySearchHit {
  readonly docId: string;
  readonly sourceType: HistorySourceType;
  readonly sourcePlugin: string;
  readonly sourceRef: string;
  readonly title: string;
  readonly validFromMs: number;
  readonly indexedTimeRange?: string;
  readonly totalChars?: number;
  readonly snippet: string;
  readonly anchor?: string;
  readonly agent?: string;
  readonly project?: string;
  readonly score: number;
  readonly fallback?: "or";
}

export interface HistorySearchScopeSummary {
  readonly totalDocuments: number;
  readonly sessionDocuments: number;
  readonly externalDocuments: number;
  readonly externalByAgent?: Readonly<Record<string, number>>;
  readonly earliestTimeMs: number | null;
  readonly latestTimeMs: number | null;
}

export interface HistoryReadDocOptions {
  readonly offsetChars?: number;
  readonly maxChars?: number;
  readonly allowedBuiltinExternalAgents?: readonly ExternalAgentId[];
}

export interface HistoryReadDocResult {
  readonly docId: string;
  readonly sourceType: HistorySourceType;
  readonly sourcePlugin: string;
  readonly sourceRef: string;
  readonly title: string;
  readonly validFromMs: number;
  readonly indexedTimeRange?: string;
  readonly agent?: string;
  readonly project?: string;
  readonly offsetChars: number;
  readonly returnedChars: number;
  readonly totalChars: number;
  readonly nextOffset: number | null;
  readonly content: string;
}

export interface HistoryIndexStats {
  readonly totalDocuments: number;
  readonly sessionDocuments: number;
  readonly externalDocuments: number;
  readonly externalByAgent?: Readonly<Record<string, number>>;
}

export interface DaydreamBatchOutcome {
  readonly processedBatches: number;
  readonly appliedOps: number;
  readonly skippedDuplicates: number;
  readonly usage: LlmUsage;
  readonly cursor: MindCursor | null;
  readonly externalSync?: ExternalSyncOutcome;
}

export interface MindStatusView {
  readonly dataDir: string;
  readonly toggles: MindToggles;
  readonly soulExists: boolean;
  readonly soulChars: number;
  readonly memoryLines: number;
  readonly maxMemoryLines: number;
  readonly memoryChars: number;
  readonly maxMemoryChars: number;
  readonly topicCount: number;
  readonly maxTopics: number;
  readonly cursor: MindCursor | null;
  readonly historyStats: HistoryIndexStats;
}

export type MindDocumentKind = "soul" | "memory" | "topic";

export interface MindDocumentSummary {
  readonly id: string;
  readonly kind: MindDocumentKind;
  readonly title: string;
  readonly exists: boolean;
  readonly bytes: number;
  readonly lines: number;
  readonly chars: number;
  readonly summary: string;
  readonly version: string;
  readonly maxChars: number;
  readonly maxLines?: number;
}

export interface MindDocumentContent extends MindDocumentSummary {
  readonly content: string;
}

export interface MindDocumentSaveInput {
  readonly docId: string;
  readonly content: string;
  readonly expectedVersion?: string;
}

export interface MindDocumentSaveResult {
  readonly document: MindDocumentContent;
  readonly changed: boolean;
  readonly memoryIndexSynced: boolean;
}

export interface MindPluginHandle {
  readonly plugin: HostPlugin;
  readonly dataDir: string;
  getStatus(): Promise<MindStatusView>;
  syncNow(signal?: AbortSignal): Promise<DaydreamBatchOutcome>;
  setToggles(patch: Partial<MindToggles>): MindToggles;
  listDocuments(): Promise<readonly MindDocumentSummary[]>;
  readDocument(docId: string): Promise<MindDocumentContent>;
  saveDocument(input: MindDocumentSaveInput): Promise<MindDocumentSaveResult>;
}

export class MindValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MindValidationError";
  }
}
