export const APP_NAME = "amadeus";

export { runAgentLoop } from "./core/agent-loop.ts";
export type { AgentLoopContext, AgentLoopDeps } from "./core/agent-loop.ts";

export { parseToolArguments, StreamAccumulator } from "./core/stream-accumulator.ts";
export type {
  FinalizedStreamTurn,
  ParsedToolArgumentsResult,
} from "./core/stream-accumulator.ts";

export { executeToolCalls, partitionToolCalls } from "./core/tool-scheduler.ts";
export type { ExecuteToolCallsParams, ToolExecutionBatch } from "./core/tool-scheduler.ts";

export { addUsage, emptyUsage, totalInputTokens, totalTurnTokens } from "./core/types.ts";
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
} from "./session/types.ts";

export { createAnthropicProvider } from "./providers/anthropic.ts";
export { createModelProvider } from "./providers/factory.ts";
export { createOpenAiCompletionsProvider } from "./providers/openai-completions.ts";
export { createOpenAiResponsesProvider } from "./providers/openai-responses.ts";
export { DEFAULT_RETRY_POLICY, withPreFirstChunkRetry } from "./providers/retry.ts";
export { parseSseStream } from "./providers/sse.ts";
export type { SseEvent } from "./providers/sse.ts";
export {
  isRetryableHttpStatus,
  parseRetryAfterMs,
  ProviderError,
  resolveApiKey,
  resolveProviderEndpoint,
  validateBaseUrl,
} from "./providers/types.ts";
export type {
  AnthropicProviderConfig,
  ApiKeyProvider,
  BaseProviderConfig,
  FetchLike,
  ModelProviderConfig,
  OpenAiCompletionsProviderConfig,
  OpenAiResponsesProviderConfig,
  ProviderErrorCode,
  ProviderErrorOptions,
  ProviderProtocol,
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
  ApprovalRequestView,
  CommandMeta,
  CommandResult,
  ControlCommandContext,
  ControlCommandOutcome,
  EffectivePressureReliefResult,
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
  PendingApprovalView,
  PluginChangeAction,
  PluginControlOptions,
  PluginMeta,
  PrefixProvider,
  PrefixRefreshUrgency,
  RecentFileCandidate,
  RunCommandOptions,
  SendDeliveryMode,
  SendMessageInput,
  SendMessageReceipt,
  SessionHost,
  SessionHostConfig,
  SlashCommandDefinition,
  SlashCommandMode,
  SubscribeOptions,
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
export { MindHistoryIndex } from "./plugins/mind/history-index.ts";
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
  MIND_WRITE_TOOL_NAME,
} from "./plugins/mind/types.ts";
export type {
  CleanedBatch,
  CleanedMessage,
  CleanedTurn,
  CuratedSearchHit,
  DaydreamBatchOutcome,
  HistoryDocumentInput,
  HistoryIndexStats,
  HistorySearchHit,
  HistorySearchOptions,
  HistorySourceType,
  MemorySectionName,
  MindBudgets,
  MindCursor,
  MindEntry,
  MindJournalRecord,
  MindPluginHandle,
  MindPluginOptions,
  MindStatusView,
  MindToggles,
  MindWriteActor,
  MindWriteOp,
  MindWriteResult,
  ParsedMemoryFile,
  ParsedTopicFile,
  TopicOutline,
  TopicSectionBlock,
} from "./plugins/mind/types.ts";
export { MindWriter } from "./plugins/mind/writer.ts";
export type { ApplyMindOpsInput } from "./plugins/mind/writer.ts";
