export const APP_NAME = "amadeus";

export { runAgentLoop } from "./core/agent-loop.ts";
export type { AgentLoopContext, AgentLoopDeps } from "./core/agent-loop.ts";

export {
  isValidServerToolKind,
  isValidServerToolPhase,
  mergeServerToolActivity,
  normalizeServerToolUrl,
  parseToolArguments,
  sanitizeServerToolActivity,
  sanitizeServerToolSources,
  StreamAccumulator,
} from "./core/stream-accumulator.ts";
export type {
  FinalizedStreamTurn,
  ParsedToolArgumentsResult,
} from "./core/stream-accumulator.ts";

export { executeToolCalls, partitionToolCalls } from "./core/tool-scheduler.ts";
export type { ExecuteToolCallsParams, ToolExecutionBatch } from "./core/tool-scheduler.ts";

export {
  addUsage,
  emptyUsage,
  MAX_SERVER_ACTIVITIES_PER_TURN,
  MAX_SERVER_ACTIVITY_SOURCES,
  totalInputTokens,
  totalTurnTokens,
} from "./core/types.ts";
export type {
  AgentLoopEvent,
  ImageInput,
  ImageMediaType,
  JsonSchemaObject,
  LlmMessage,
  LlmStopReason,
  LlmStreamChunk,
  LlmUsage,
  LoopAbortReason,
  LoopGuardConfig,
  ModelProvider,
  ModelStreamParams,
  ProviderReasoningState,
  ServerToolActivity,
  ServerToolKind,
  ServerToolPhase,
  ServerToolSourceRef,
  SystemBlock,
  ToolCallIntent,
  ToolExecutionOutcome,
  ToolResultRecord,
  ToolSchema,
  TurnRecord,
} from "./core/types.ts";

export {
  findLatestRequestHeader,
  projectSessionMetrics,
  projectToLlmMessages,
  projectToLlmMessagesWithImages,
  reconstructRequestAt,
  reconstructRequestAtWithImages,
  requestHeaderEquals,
} from "./session/projector.ts";
export type { ProjectMessagesOptions } from "./session/projector.ts";
export {
  JsonlSessionStore,
  loadImageRef,
  persistImageBlob,
  SegmentedSessionStore,
  SessionLockError,
  SessionRecoveryError,
} from "./session/store.ts";
export type {
  AppendEventOptions,
  AppendTurnOptions,
  RotateSegmentParams,
  RotateSegmentResult,
} from "./session/store.ts";
export type {
  CarriedFromRef,
  CarriedToolClearedState,
  EventEnvelope,
  ImageRef,
  ReadSegmentsOptions,
  ReconstructedRequest,
  RequestHeaderReason,
  RequestHeaderSnapshot,
  SessionEvent,
  SessionEventPayload,
  SessionLoadResult,
  SessionLoadWarning,
  SessionMetrics,
  SessionPointer,
  SessionRecoveryReport,
  SessionSegmentEvents,
  SessionSegmentInfo,
  SystemTriggerSignal,
} from "./session/types.ts";

export { createAnthropicProvider } from "./providers/anthropic.ts";
export { createModelProvider } from "./providers/factory.ts";
export {
  buildModelsConfigFromEnv,
  createDelegatingModelProvider,
  loadModelsConfig,
  MODEL_PROFILE_ID_RE,
  ModelProfileRegistry,
  parseModelsConfigYaml,
  resolveDefaultModelsConfigPath,
  resolveEnvTemplate,
} from "./providers/models-config.ts";
export type {
  LoadModelsConfigOptions,
  ModelProfileDefinition,
  ModelProfileSummary,
  ParsedModelsConfig,
  ResolvedProfileBuild,
} from "./providers/models-config.ts";
export { createOpenAiCompletionsProvider } from "./providers/openai-completions.ts";
export { createOpenAiResponsesProvider } from "./providers/openai-responses.ts";
export { DEFAULT_RETRY_POLICY, withPreFirstChunkRetry } from "./providers/retry.ts";
export { parseSseStream } from "./providers/sse.ts";
export type { SseEvent } from "./providers/sse.ts";
export {
  ANTHROPIC_ADAPTIVE_EFFORTS,
  assertNoReservedHeaderConflict,
  assertValidReasoningEffort,
  collectProviderSecretValues,
  computeEndpointDigest,
  DEFAULT_ANTHROPIC_THINKING_BUDGETS,
  fetchWithRedirectGuard,
  formatSanitizedErrorMessage,
  isLoopbackHostname,
  isRetryableHttpStatus,
  isValidReasoningEffort,
  parseRetryAfterMs,
  ProviderError,
  REASONING_EFFORT_RE,
  redactProviderSecrets,
  resolveApiKey,
  resolveProviderEndpoint,
  validateBaseUrl,
} from "./providers/types.ts";
export type {
  AnthropicNativeWebToolsDialect,
  AnthropicProviderConfig,
  AnthropicThinkingMode,
  ApiKeyProvider,
  BaseProviderConfig,
  FetchLike,
  ModelProviderConfig,
  OpenAiCompletionsMaxTokensField,
  OpenAiCompletionsProviderConfig,
  OpenAiCompletionsReasoningDialect,
  OpenAiReasoningSummary,
  OpenAiResponsesProviderConfig,
  ProviderBaseUrlValidationOptions,
  ProviderErrorCode,
  ProviderErrorOptions,
  ProviderProtocol,
  ReasoningEffort,
  RetryInternals,
  RetryPolicy,
} from "./providers/types.ts";

export { createRuntimeBridge } from "./runtime/bridge.ts";
export type { RuntimeBridgeOptions, RuntimeLoopBridge } from "./runtime/bridge.ts";
export { createBuiltinToolsPlugin } from "./runtime/builtin-tools.ts";
export type { BuiltinToolName, BuiltinToolsOptions } from "./runtime/builtin-tools.ts";
export { HookRunner } from "./runtime/hooks.ts";
export type { HookErrorHandler } from "./runtime/hooks.ts";
export {
  assertValidByteLimit,
  DEFAULT_MAX_IMAGE_BYTES,
  detectImageHeaderMediaType,
  detectImageMediaType,
  hasCompleteImageFrame,
  readFileWithByteLimit,
  validateImageBytes,
} from "./runtime/image-validation.ts";
export { evaluatePathAccess, isSensitivePath } from "./runtime/path-policy.ts";
export {
  evaluateStaticPolicy,
  matchesToolPattern,
  mergeTightenOnly,
  PermissionGate,
} from "./runtime/permission.ts";
export type { AuthorizationOutcome } from "./runtime/permission.ts";
export { PluginHost } from "./runtime/plugin-host.ts";
export type { PluginDisposeErrorHandler } from "./runtime/plugin-host.ts";
export { ToolRegistry } from "./runtime/tool-registry.ts";
export type {
  AgentPlugin,
  AllowRule,
  ApprovalHandler,
  ApprovalRequest,
  ApprovalResponse,
  AskRule,
  BeforeLlmHook,
  BeforeLlmHookContext,
  DecisionRank,
  DenyRule,
  Disposer,
  HookBlockedRecord,
  LifecycleHookMap,
  LifecycleHookName,
  OnTurnEndHook,
  OnTurnEndHookContext,
  PathPolicyConfig,
  PermissionDecision,
  PermissionMode,
  PermissionPolicyConfig,
  PluginApi,
  PolicyTargetResolution,
  PostToolUseHook,
  PostToolUseHookContext,
  PreToolUseHook,
  PreToolUseHookContext,
  ResolvedPolicyTarget,
  ToolDefinition,
  ToolExecutionContext,
  ToolReturnValue,
  ToolRichOutput,
  ToolRiskLevel,
  TurnExecutionMeta,
  TurnPermissionOverride,
} from "./runtime/types.ts";

export {
  COMPACTION_CHECKPOINT_PREAMBLE,
  COMPACTION_INSTRUCTION,
  COMPACTION_SUMMARY_CLOSE_TAG,
  COMPACTION_SUMMARY_OPEN_TAG,
  CompactionWriteError,
  computePressureBudgets,
  DEFAULT_KEEP_RECENT_TURNS,
  DEFAULT_MIN_TOKENS_TO_CLEAR,
  DEFAULT_OUTPUT_RESERVE_BUFFER,
  DEFAULT_PROTECTED_TOOLS,
  DEFAULT_RELIEF_RATIO,
  DEFAULT_RETAIN_RATIO,
  DEFAULT_TRIGGER_RATIO,
  frameCompactionSummary,
  planToolClearing,
  relieveContextPressure,
  runCompactionSummary,
  selectCompactionSplit,
} from "./context/compaction.ts";
export type {
  CompactionSplit,
  ContextPressureConfig,
  PressureReliefResult,
  RelieveContextPressureParams,
  ResolvedPressureBudgets,
  RunCompactionSummaryParams,
  ToolClearingPlan,
} from "./context/compaction.ts";
export { createContextEnginePlugin } from "./context/plugin.ts";
export type { ContextEnginePluginOptions } from "./context/plugin.ts";
export { assemblePrompt, formatIsoDate, freezePrefix } from "./context/prefix.ts";
export type {
  AssemblePromptOptions,
  FreezePrefixInput,
  FrozenPrefix,
} from "./context/prefix.ts";
export {
  estimateEventTokens,
  estimateMessageTokens,
  estimateTokens,
  sliceHeadByTokens,
  sliceTailByTokens,
} from "./context/tokens.ts";
export {
  createToolTruncationHook,
  DEFAULT_HEAD_TOKENS,
  DEFAULT_MAX_INLINE_TOKENS,
  DEFAULT_SKIP_TRUNCATION_TOOLS,
  DEFAULT_TAIL_TOKENS,
} from "./context/truncation.ts";
export type { ToolTruncationConfig } from "./context/truncation.ts";

export {
  createPlatformAttachmentOpener,
  DEFAULT_MAX_ATTACHMENTS_PER_TURN,
  DEFAULT_MAX_INLINE_ATTACHMENT_BYTES,
  DEFAULT_MAX_INLINE_ATTACHMENT_TOKENS,
  DEFAULT_MAX_TOTAL_IMAGE_BYTES,
  DEFAULT_MAX_TOTAL_INLINE_ATTACHMENT_BYTES,
  DEFAULT_MAX_TOTAL_INLINE_ATTACHMENT_TOKENS,
  extractRecentFiles,
  extractRecentFilesFromSegments,
  normalizeAttachments,
} from "./host/attachments.ts";
export type {
  AttachmentFileOpener,
  NormalizeAttachmentsOptions,
  NormalizedAttachmentsResult,
  OpenAttachmentOptions,
  OpenedAttachmentHandle,
  PlatformAttachmentOpenerOptions,
} from "./host/attachments.ts";
export {
  CommandRegistry,
  createBuiltinHostCommands,
  expandInlineCommands,
  parseLeadingCommand,
} from "./host/commands.ts";
export type { InlineExpansionResult, ParsedLeadingCommand } from "./host/commands.ts";
export {
  createDefaultSessionHost,
  createSessionHost,
  DefaultSessionHost,
} from "./host/session-host.ts";
export type { DefaultSessionHostConfig } from "./host/session-host.ts";
export type {
  ActiveModelSnapshot,
  ApprovalRequestView,
  CommandMeta,
  CommandResult,
  ControlCommandContext,
  ControlCommandOutcome,
  EffectivePressureReliefResult,
  EnqueueTriggerInput,
  ExpandCommandContext,
  ExpandCommandOutcome,
  HostErrorHandler,
  HostEvent,
  HostExtensionApi,
  HostLifecycleStatus,
  HostNotification,
  HostPlugin,
  HostState,
  HostSubscription,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  ModelResolver,
  ModelSwitchOptions,
  ModelSwitchReconcileApi,
  ModelSwitchReconciler,
  ModelSwitchResult,
  PendingApprovalView,
  PluginApproverHandle,
  PluginChangeAction,
  PluginControlOptions,
  PluginEventSchemaDefinition,
  PluginMeta,
  PluginRunCommandOptions,
  PluginSendMessageInput,
  PrefixProvider,
  PrefixRefreshUrgency,
  RecentFileCandidate,
  RegisteredPluginEventMeta,
  ResolvedModelTarget,
  RunCommandOptions,
  SendDeliveryMode,
  SendMessageInput,
  SendMessageReceipt,
  SessionHost,
  SessionHostConfig,
  SlashCommandDefinition,
  SlashCommandMode,
  SubscribeOptions,
  TriggerCancelPredicate,
  TriggerDeliveryDisposition,
  TriggerDeliveryMode,
  TriggerDeliveryReceipt,
  TriggerDeliverySettlement,
  TriggerSettlementStatus,
  TurnMetaProvider,
  TurnOutcome,
  TurnTightenPolicy,
  UserAttachment,
} from "./host/types.ts";

export { loadMcpConfigFile, parseMcpConfigObject } from "./plugins/mcp/config.ts";
export type { LoadedMcpConfig } from "./plugins/mcp/config.ts";
export { McpClientManager } from "./plugins/mcp/manager.ts";
export type { ExpectedMcpToolTarget } from "./plugins/mcp/manager.ts";
export {
  assertSafeHttpEndpoint,
  formatMcpError,
  isLoopbackHost,
  isLoopbackIpLiteral,
  mcpResourcePolicyName,
  normalizeUrlOriginAndPath,
  publicToolName,
  sanitizeMcpInstructionText,
  scrubSubprocessEnv,
  SecretRedactor,
  validateServerId,
  wrapUntrustedMcpContent,
} from "./plugins/mcp/naming.ts";
export {
  buildAuthorizationServerMetadataCandidates,
  createPkcePair,
  discoverOAuthMetadata,
  FileMcpTokenStore,
  McpAuthRequiredError,
  McpOAuthController,
  MemoryMcpTokenStore,
  parseResourceMetadataHeader,
} from "./plugins/mcp/oauth.ts";
export type {
  AuthorizationServerMetadata,
  DiscoveredOAuthMetadata,
  McpOAuthControllerOptions,
  ProtectedResourceMetadata,
} from "./plugins/mcp/oauth.ts";
export {
  createMcpPlugin,
  createMcpPluginWithHandle,
  MCP_CALL_TOOL_NAME,
  MCP_LIST_RESOURCES_NAME,
  MCP_READ_RESOURCE_NAME,
  MCP_TOOL_SEARCH_NAME,
} from "./plugins/mcp/plugin.ts";
export type { McpPluginHandle } from "./plugins/mcp/plugin.ts";
export {
  adaptCallToolResult,
  DEFAULT_MAX_RAW_MCP_OUTPUT_CHARS,
} from "./plugins/mcp/result-adapter.ts";
export type { AdaptCallToolResultOptions } from "./plugins/mcp/result-adapter.ts";
export { MAX_CONFIG_INSTRUCTION_CHARS } from "./plugins/mcp/types.ts";
export type {
  IndexedMcpTool,
  McpConfigFile,
  McpDeviceCodePrompt,
  McpHttpAuthBearer,
  McpHttpAuthConfig,
  McpHttpAuthNone,
  McpHttpAuthOAuth,
  McpManagerOptions,
  McpOAuthFlow,
  McpOAuthInteraction,
  McpPluginOptions,
  McpPromptSummary,
  McpReconnectConfig,
  McpResourceSummary,
  McpServerBaseConfig,
  McpServerConfig,
  McpServerDefaultPolicy,
  McpServerStatus,
  McpServerStatusEvent,
  McpServerView,
  McpStdioServerConfig,
  McpStreamableHttpServerConfig,
  McpTokenStore,
  McpToolAnnotations,
  McpTransportFactory,
  StoredOAuthBinding,
  StoredOAuthClientRegistration,
  StoredOAuthTokens,
  StoredServerAuthRecord,
} from "./plugins/mcp/types.ts";

export {
  buildPersistentLaunchArgs,
  DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS,
  detectBrowserExecutablePath,
} from "./plugins/browser/chrome-launcher.ts";
export {
  EmbeddedCdpBackend,
  formatAxTreeSnapshot,
} from "./plugins/browser/embedded-cdp-backend.ts";
export type {
  CdpAxNodeLike,
  EmbeddedAxRefTarget,
  FormattedAxSnapshot,
} from "./plugins/browser/embedded-cdp-backend.ts";
export {
  assertDownloadExtensionAllowed,
  DEFAULT_BLOCKED_DOWNLOAD_EXTENSIONS,
  DEFAULT_BROWSER_DOWNLOAD_MAX_BYTES,
  DEFAULT_BROWSER_DOWNLOAD_MAX_REDIRECTS,
  DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_BROWSER_UPLOAD_MAX_FILE_BYTES,
  DEFAULT_BROWSER_UPLOAD_MAX_FILES,
  DEFAULT_BROWSER_UPLOAD_MAX_TOTAL_BYTES,
  downloadUrlWithCookies,
  finalizeStagedFileToDownloadDir,
  inferMimeTypeFromFilename,
  isValidHttpReferer,
  parseContentDispositionFilename,
  resolveDefaultDownloadDir,
  sanitizeDownloadFilename,
  validateUploadPaths,
} from "./plugins/browser/file-transfer.ts";
export type { BrowserDownloadFetchLike } from "./plugins/browser/file-transfer.ts";
export {
  annotateAriaSnapshot,
  DEFAULT_AUTH_WAIT_TIMEOUT_MS,
  DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
  DEFAULT_BROWSER_MAX_SNAPSHOT_CHARS,
  DEFAULT_EXTRACT_CHUNK_LIMIT,
  MAX_EXTRACT_CHUNK_LIMIT,
  MAX_EXTRACT_ITEM_CHARS,
  MAX_EXTRACT_SCAN_NODES,
  MAX_EXTRACT_TABLE_CELLS_PER_ROW,
  MAX_EXTRACT_TOTAL_CHARS,
  PlaywrightCdpBackend,
} from "./plugins/browser/playwright-cdp-backend.ts";
export type {
  AnnotatedAriaSnapshot,
  AriaRefTarget,
  InteractiveAriaRole,
} from "./plugins/browser/playwright-cdp-backend.ts";
export {
  BROWSER_CLICK_TOOL_NAME,
  BROWSER_DOWNLOAD_TOOL_NAME,
  BROWSER_EXTRACT_TOOL_NAME,
  BROWSER_FILL_TOOL_NAME,
  BROWSER_NAVIGATE_TOOL_NAME,
  BROWSER_PRESS_KEY_TOOL_NAME,
  BROWSER_REQUEST_AUTH_TOOL_NAME,
  BROWSER_SCREENSHOT_TOOL_NAME,
  BROWSER_SNAPSHOT_TOOL_NAME,
  BROWSER_TABS_TOOL_NAME,
  BROWSER_UPLOAD_TOOL_NAME,
  createBrowserPlugin,
  createBrowserPluginWithHandle,
} from "./plugins/browser/plugin.ts";
export {
  DEFAULT_BROWSER_MAX_REGEX_LENGTH,
  detectAuthSuspectedExpired,
  evaluateBrowserClickPolicy,
  evaluateBrowserUrlPolicy,
  evaluateBrowserWriteTargetUrl,
  extractUrlOrigin,
  matchesDomainRule,
  sanitizeTerminalAndMetaText,
  sanitizeUrlForDisplay,
  validateSafeRegexPattern,
  wrapUntrustedBrowserOutput,
} from "./plugins/browser/policy.ts";
export {
  DEFAULT_TAB_GROUP_COLOR,
  DEFAULT_TAB_GROUP_TITLE,
  resolveBuiltinExtensionDir,
  TabGroupBridge,
} from "./plugins/browser/tab-group-bridge.ts";
export type {
  CdpBrowserLike,
  CdpSessionLike,
  TabGroupBridgeState,
} from "./plugins/browser/tab-group-bridge.ts";
export type {
  BrowserBackend,
  BrowserClickIntent,
  BrowserClickParams,
  BrowserClickResult,
  BrowserDownloadConfig,
  BrowserDownloadParams,
  BrowserDownloadResult,
  BrowserExtractedItem,
  BrowserExtractMode,
  BrowserFillParams,
  BrowserFillResult,
  BrowserLaunchMode,
  BrowserNavigateParams,
  BrowserNavigateResult,
  BrowserNavigationAction,
  BrowserPluginHandle,
  BrowserPluginOptions,
  BrowserPolicyConfig,
  BrowserPressKeyParams,
  BrowserPressKeyResult,
  BrowserRequestAuthParams,
  BrowserRequestAuthResult,
  BrowserScreenshotParams,
  BrowserScreenshotResult,
  BrowserSnapshotResult,
  BrowserStatusView,
  BrowserTabGroupColor,
  BrowserTabGroupConfig,
  BrowserTabGroupStatus,
  BrowserTabSummary,
  BrowserUploadConfig,
  BrowserUploadedFileSummary,
  BrowserUploadParams,
  BrowserUploadResult,
  BrowserWaitUntil,
  ChromeCdpConfig,
  DomExtractFilter,
  EmbeddedBrowserHostAdapter,
  EmbeddedBrowserTabAdapter,
  EmbeddedCdpConfig,
  FilteredExtractResult,
} from "./plugins/browser/types.ts";

export {
  buildDaydreamBatches,
  extractHistoryWindow,
  formatAnchor,
  formatSegmentForHistoryIndex,
  parseAnchor,
} from "./plugins/mind/cleaner.ts";
export type { CleanSegmentsOptions, FormattedHistorySegment } from "./plugins/mind/cleaner.ts";
export {
  DAYDREAM_READ_TOPIC_SCHEMA,
  DAYDREAM_READ_TOPIC_TOOL_NAME,
  DAYDREAM_SYSTEM_PROMPT,
  getNextSegmentQueryStart,
  MindDaydreamRunner,
  parseDaydreamResponseJson,
  parseMindWriteOp,
} from "./plugins/mind/daydream.ts";
export type { DaydreamRunnerConfig } from "./plugins/mind/daydream.ts";
export {
  computeMindDocumentVersion,
  DEFAULT_MAX_SOUL_CHARS,
  listMindDocuments,
  readMindDocument,
  resolveMindDocumentTarget,
  saveMindDocument,
} from "./plugins/mind/documents.ts";
export type {
  ResolvedMindDocumentTarget,
  SaveMindDocumentParams,
} from "./plugins/mind/documents.ts";
export { MindHistoryIndex } from "./plugins/mind/history-index.ts";
export {
  discoverAgyCandidates,
  getDefaultAgyWatchTargets,
  parseAgyCandidate,
  resolveAgyBrainRoots,
} from "./plugins/mind/external/agy.ts";
export type { AgyBrainRootEntry } from "./plugins/mind/external/agy.ts";
export {
  discoverClaudeCodeCandidates,
  getDefaultClaudeCodeRoots,
  parseClaudeCodeCandidate,
} from "./plugins/mind/external/claude-code.ts";
export {
  discoverCodexCandidates,
  getDefaultCodexRoots,
  parseCodexCandidate,
} from "./plugins/mind/external/codex.ts";
export {
  deriveProjectNameFromPath,
  formatExternalSessionDocument,
  redactSecrets,
  stripXmlTagBlocks,
} from "./plugins/mind/external/sanitize.ts";
export { ExternalSessionsSynchronizer } from "./plugins/mind/external/sync.ts";
export type { ExternalSessionsSynchronizerOptions } from "./plugins/mind/external/sync.ts";
export {
  DEFAULT_EXTERNAL_DEBOUNCE_MS,
  DEFAULT_EXTERNAL_MAX_FILE_BYTES,
  DEFAULT_EXTERNAL_MAX_LINE_CHARS,
  DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS,
  DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS,
  DEFAULT_EXTERNAL_MAX_SUMMARIES_DB_BYTES,
  DEFAULT_EXTERNAL_READ_PAGE_CHARS,
  encodeExternalBuiltinDocId,
  EXTERNAL_AGENT_IDS,
  EXTERNAL_BUILTIN_SOURCE_PLUGIN_PREFIX,
  EXTERNAL_PARSER_VERSION,
  externalSourcePluginName,
  isExternalAgentId,
  MAX_EXTERNAL_READ_PAGE_CHARS,
  parseExternalAgentFromSourcePlugin,
  resolveExternalSourceConfigs,
} from "./plugins/mind/external/types.ts";
export type {
  ExternalAgentId,
  ExternalCandidateFile,
  ExternalSessionMessage,
  ExternalSessionsConfig,
  ExternalSessionsSourcesConfig,
  ExternalSourceOverride,
  ExternalSyncOutcome,
  ExternalSyncStateRow,
  NormalizedExternalSession,
  ResolvedExternalSourceConfig,
} from "./plugins/mind/external/types.ts";
export {
  createMindPlugin,
  createMindPluginWithHandle,
  MIND_STATIC_GUIDANCE_TEXT,
} from "./plugins/mind/plugin.ts";
export {
  appendJournalRecords,
  assertSafeManagedPath,
  buildTopicOutline,
  createEmptyMemorySections,
  ensureMindLayout,
  formatEntryLine,
  getCursorPath,
  getHistoryDbPath,
  getJournalPath,
  getLockPath,
  getMemoryPath,
  getRuntimeDir,
  getSoulPath,
  getTopicPath,
  getTopicsDir,
  isMemorySectionName,
  isValidTopicSlug,
  listAllTopics,
  MindFileLock,
  MindLockError,
  normalizeEntryKey,
  parseEntryLine,
  parseMemoryMarkdown,
  parseTopicMarkdown,
  readCursor,
  readMemoryFile,
  readSoulText,
  readTopicFile,
  reconcileTopicsIndex,
  renderMemoryMarkdown,
  renderTopicMarkdown,
  resolveDefaultMindDataDir,
  resolveMindBudgets,
  sanitizeSingleLineText,
  searchCuratedMemory,
  stripEntryMetadataSuffix,
  tokenizeZhEn,
  unicodeLength,
  writeCursorAtomic,
  writeFileAtomic,
} from "./plugins/mind/storage.ts";
export {
  DEFAULT_DAYDREAM_MAX_CORRECTION_RETRIES,
  DEFAULT_DAYDREAM_MAX_STEPS,
  DEFAULT_DAYDREAM_STEP_TIMEOUT_MS,
  DEFAULT_HISTORY_DECAY_FLOOR,
  DEFAULT_HISTORY_HALF_LIFE_DAYS,
  DEFAULT_LOCK_POLL_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_MAX_BATCH_CHARS,
  DEFAULT_MAX_ENTRY_CHARS,
  DEFAULT_MAX_MEMORY_CHARS,
  DEFAULT_MAX_MEMORY_LINES,
  DEFAULT_MAX_OPS_PER_BATCH,
  DEFAULT_MAX_SINGLE_MESSAGE_CHARS,
  DEFAULT_MAX_TOPIC_CHARS,
  DEFAULT_MAX_TOPICS,
  MAX_EXTERNAL_DOC_BODY_CHARS,
  MAX_EXTERNAL_INDEX_BATCH,
  MEMORY_SECTIONS,
  MIND_INDEX_SESSIONS_EVENT,
  MIND_PLUGIN_NAME,
  MIND_READ_HISTORY_TOOL_NAME,
  MIND_READ_TOPIC_TOOL_NAME,
  MIND_REMOVE_SESSIONS_EVENT,
  MIND_SEARCH_HISTORY_TOOL_NAME,
  MIND_SEARCH_TOPICS_TOOL_NAME,
  MIND_SYNC_PROGRESS_EVENT,
  MIND_WRITE_TOOL_NAME,
} from "./plugins/mind/types.ts";
export type {
  CleanedBatch,
  CleanedMessage,
  CleanedTurn,
  CuratedSearchHit,
  DaydreamBatchOutcome,
  DaydreamProgressUpdate,
  HistoryDocumentInput,
  HistoryIndexStats,
  HistoryReadDocOptions,
  HistoryReadDocResult,
  HistorySearchHit,
  HistorySearchOptions,
  HistorySourceType,
  MemorySectionName,
  MindBudgets,
  MindCursor,
  MindDocumentContent,
  MindDocumentKind,
  MindDocumentSaveInput,
  MindDocumentSaveResult,
  MindDocumentSummary,
  MindEntry,
  MindJournalRecord,
  MindPluginHandle,
  MindPluginOptions,
  MindStatusView,
  MindSyncProgressEvent,
  MindSyncProgressPhase,
  MindSyncTriggerMode,
  MindToggles,
  MindWriteActor,
  MindWriteOp,
  MindWriteResult,
  ParsedMemoryFile,
  ParsedTopicFile,
  TopicOutline,
  TopicSectionBlock,
} from "./plugins/mind/types.ts";
export { MindValidationError, MindWriter } from "./plugins/mind/writer.ts";
export type { ApplyMindOpsInput } from "./plugins/mind/writer.ts";

export {
  computeNextCronTime,
  computeNextScheduleTime,
  formatCronCalendarKey,
  parseCronExpression,
  validateScheduleSpec,
  validateTimezone,
} from "./plugins/scheduler/cron.ts";
export type { ParsedCronExpression, ParsedCronField } from "./plugins/scheduler/cron.ts";
export {
  BUILTIN_SYSTEM_EVENT_CATALOG,
  extractDotPathValue,
  matchesEventTrigger,
  normalizeGroupKey,
  toMatchedEventEnvelope,
  validateDotPath,
  validateTriggerSpec,
} from "./plugins/scheduler/matcher.ts";
export {
  createSchedulerPlugin,
  createSchedulerPluginWithHandle,
  SCHEDULER_STATIC_GUIDANCE_TEXT,
} from "./plugins/scheduler/plugin.ts";
export type { SchedulerPluginBundle } from "./plugins/scheduler/plugin.ts";
export { SchedulerRunner } from "./plugins/scheduler/runner.ts";
export type {
  SchedulerRunnerCallbacks,
  SchedulerRunnerOptions,
} from "./plugins/scheduler/runner.ts";
export {
  resolveDefaultSchedulerDataDir,
  SchedulerFileLock,
  SchedulerRunnerLease,
  SchedulerStore,
  validateStoredRule,
} from "./plugins/scheduler/store.ts";
export {
  DEFAULT_BURST_LIMIT_PER_HOUR,
  DEFAULT_BURST_LIMIT_PER_MINUTE,
  DEFAULT_MAX_ACTIVE_RULES,
  DEFAULT_MAX_EVENT_CONTEXT_CHARS,
  DEFAULT_MAX_FILTERS_PER_RULE,
  DEFAULT_MAX_RULE_PROMPT_CHARS,
  DEFAULT_MIN_SCHEDULE_INTERVAL_MS,
  DEFAULT_MISSED_GRACE_MS,
  DEFAULT_SCHEDULER_LOCK_POLL_MS,
  DEFAULT_SCHEDULER_LOCK_TIMEOUT_MS,
  DEFAULT_TICK_MAX_SLEEP_MS,
  SCHEDULER_CREATE_SCHEDULE_TOOL_NAME,
  SCHEDULER_CREATE_TRIGGER_TOOL_NAME,
  SCHEDULER_DELETE_TOOL_NAME,
  SCHEDULER_LIST_EVENTS_TOOL_NAME,
  SCHEDULER_LIST_TOOL_NAME,
  SCHEDULER_PLUGIN_NAME,
  SCHEDULER_RULE_FIRED_TOPIC,
  SCHEDULER_RULES_CHANGED_TOPIC,
  SCHEDULER_UPDATE_TOOL_NAME,
} from "./plugins/scheduler/types.ts";
export type {
  CreateScheduleInput,
  CreateTriggerInput,
  EventTriggerRule,
  EventTriggerSpec,
  FilterOperator,
  FilterScalarValue,
  MatchedEventEnvelope,
  ScheduleMissedPolicy,
  ScheduleRule,
  ScheduleSpec,
  SchedulerEventCatalogSnapshot,
  SchedulerHandle,
  SchedulerPluginOptions,
  SchedulerRule,
  SchedulerRuleAction,
  SchedulerRuleKind,
  SchedulerRuleStatus,
  SchedulerRuleStoreFile,
  SchedulerRuleView,
  SchedulerRunRecord,
  SystemEventCatalogEntry,
  TriggerEventSourceKind,
  TriggerFilterCondition,
  TriggerSettlementCallbackInfo,
  UpdateRulePatch,
} from "./plugins/scheduler/types.ts";

export { HerdrAppCliBridge } from "./plugins/herdr/app-bridge.ts";
export type { HerdrAppCliBridgeOptions } from "./plugins/herdr/app-bridge.ts";
export {
  buildMinimalHerdrEnv,
  HcConnectBackend,
  parseHerdrEventNotification,
  parseHerdrTerminalInfo,
  resolveTrustedExecutable,
} from "./plugins/herdr/core-client.ts";
export type { HcConnectBackendOptions } from "./plugins/herdr/core-client.ts";
export {
  createHerdrPlugin,
  createHerdrPluginWithHandle,
  HERDR_STATIC_GUIDANCE_TEXT,
  parseHerdrAppSpacesDoc,
} from "./plugins/herdr/plugin.ts";
export {
  computeScreenFingerprint,
  computeTemplateDigest,
  DEFAULT_ALLOWED_AGENT_EXECUTABLES,
  FORBIDDEN_SHELL_EXECUTABLES,
  getAllowedAgentSet,
  isAllowedAgentExecutable,
  isForbiddenShellCommand,
  isLiveControlledAgentTerminal,
  isOutboundSensitivePath,
  loadHerdrProgramsConfig,
  normalizeExecutableId,
  readVerifiedPutFileSnapshot,
  resolveDefaultProgramsJsonPath,
  resolveSpawnPlan,
  stripAnsiAndControlChars,
  validateExtraArgsForAgent,
  wrapUntrustedHerdrOutput,
} from "./plugins/herdr/policy.ts";
export type { ResolvedSpawnPlan, VerifiedPutFileSnapshot } from "./plugins/herdr/policy.ts";
export {
  buildTerminalInstanceId,
  HerdrTranscriptMapper,
  mapHerdrAgentToTranscriptAgent,
} from "./plugins/herdr/transcript.ts";
export type { SupportedTranscriptAgent } from "./plugins/herdr/transcript.ts";
export {
  DEFAULT_FAST_RPC_TIMEOUT_MS,
  DEFAULT_LONG_RPC_TIMEOUT_MS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_RPC_MAX_FRAME_BYTES,
  DEFAULT_WAIT_TIMEOUT_MS,
  HERDR_AGENT_EXITED_TOPIC,
  HERDR_AGENT_STATUS_CHANGED_TOPIC,
  HERDR_CLOSE_AGENT_TOOL_NAME,
  HERDR_CONNECTION_CHANGED_TOPIC,
  HERDR_FOCUS_AGENT_TOOL_NAME,
  HERDR_INTERRUPT_AGENT_TOOL_NAME,
  HERDR_LIST_TOOL_NAME,
  HERDR_PLUGIN_NAME,
  HERDR_PUT_FILE_TOOL_NAME,
  HERDR_READ_AGENT_TOOL_NAME,
  HERDR_RESPOND_BLOCKED_TOOL_NAME,
  HERDR_SEND_AGENT_TOOL_NAME,
  HERDR_SPAWN_AGENT_TOOL_NAME,
  HERDR_TOPOLOGY_CHANGED_TOPIC,
  HERDR_WAIT_AGENT_TOOL_NAME,
  MAX_PUT_FILE_BYTES,
  MAX_WAIT_TIMEOUT_MS,
} from "./plugins/herdr/types.ts";
export type {
  HerdrAgentStatus,
  HerdrAppBridge,
  HerdrAppSpaceNewParams,
  HerdrAppSpaceNewResult,
  HerdrBlockedPromptView,
  HerdrChatMessage,
  HerdrChatToolCall,
  HerdrChatView,
  HerdrCoreBackend,
  HerdrCoreEvent,
  HerdrCoreHelloInfo,
  HerdrDocResult,
  HerdrExitReason,
  HerdrFirstMessageInfo,
  HerdrForegroundInfo,
  HerdrMachineInfo,
  HerdrPluginHandle,
  HerdrPluginOptions,
  HerdrPluginSnapshot,
  HerdrPolicyConfig,
  HerdrProgramEntry,
  HerdrPutFileInput,
  HerdrPutParams,
  HerdrPutResult,
  HerdrReadScreenResult,
  HerdrRunParams,
  HerdrRunResult,
  HerdrSendParams,
  HerdrSendResult,
  HerdrSnapshotTerminalView,
  HerdrSpaceInfo,
  HerdrSpaceTabInfo,
  HerdrTemplateInfo,
  HerdrTerminalInfo,
  HerdrTerminalState,
  HerdrTranscriptRootsConfig,
} from "./plugins/herdr/types.ts";

export { DsWebToolsClient } from "./plugins/ds-web-tools/client.ts";
export type { DsWebToolsClientConfig } from "./plugins/ds-web-tools/client.ts";
export {
  createDsWebToolsPlugin,
  createDsWebToolsPluginWithHandle,
  DS_WEB_TOOLS_STATIC_GUIDANCE_TEXT,
} from "./plugins/ds-web-tools/plugin.ts";
export {
  evaluateDsWebUrlPolicy,
  matchesParsedDomainRule,
  parseDomainRule,
  redactSecretText,
  sanitizeAndRedactSingleLine as sanitizeAndRedactDsWebSingleLine,
  sanitizeSingleLineText as sanitizeDsWebSingleLineText,
  sanitizeUrlForMetaDisplay,
  stripDangerousControlChars,
  validateDsWebBaseUrl,
  validateDsWebPolicyConfig,
  validateDsWebUrl,
  wrapUntrustedDsWebContent,
} from "./plugins/ds-web-tools/policy.ts";
export type {
  ParsedDomainRule,
  UrlPolicyDecision,
  ValidateBaseUrlOptions,
  ValidatedDsWebPolicy,
} from "./plugins/ds-web-tools/policy.ts";
export {
  DEFAULT_DS_WEB_SEARCH_COUNT,
  DEFAULT_DS_WEB_TOOLS_BASE_URL,
  DEFAULT_DS_WEB_TOOLS_MAX_RESPONSE_BYTES,
  DEFAULT_DS_WEB_TOOLS_TIMEOUT_MS,
  DS_WEB_FETCH_TOOL_NAME,
  DS_WEB_SEARCH_TOOL_NAME,
  DS_WEB_TOOLS_PLUGIN_NAME,
  DsWebToolsError,
  MAX_DS_WEB_FETCH_URL_CHARS,
  MAX_DS_WEB_SEARCH_COUNT,
  MAX_DS_WEB_SEARCH_ORI_QUESTION_CHARS,
  MAX_DS_WEB_SEARCH_QUERY_CHARS,
} from "./plugins/ds-web-tools/types.ts";
export type {
  DsWebFetchRequest,
  DsWebFetchResponse,
  DsWebSearchRequest,
  DsWebSearchResponse,
  DsWebSearchResultItem,
  DsWebToolsApiKeyProvider,
  DsWebToolsConflictPolicy,
  DsWebToolsErrorCode,
  DsWebToolsErrorOptions,
  DsWebToolsFetchLike,
  DsWebToolsNativeCapabilities,
  DsWebToolsPluginHandle,
  DsWebToolsPluginOptions,
  DsWebToolsPolicyConfig,
  DsWebToolsStats,
  DsWebToolsStatusView,
} from "./plugins/ds-web-tools/types.ts";
