import type { ServerToolActivity, ServerToolSourceRef } from "../../core/types.ts";
import type {
  ActiveModelSnapshot,
  CommandMeta,
  HostLifecycleStatus,
  PendingApprovalView,
  PluginMeta,
  UserAttachment,
} from "../../host/types.ts";
import type { ModelProfileSummary } from "../../providers/models-config.ts";
import type { PermissionMode } from "../../runtime/types.ts";
import type { BrandRunTone } from "../brand/logo.ts";
import type { TuiThemeId } from "../design/tokens.ts";
import type {
  HerdrOverviewSnapshot,
  McpAuthPromptView,
  McpServerSummary,
  MindDocumentSummarySnapshot,
  MindOverviewSnapshot,
  SchedulerRuleSummary,
  SchedulerRunSummary,
} from "../ports/types.ts";
import type {
  HerdrQueuedMessage,
  HerdrSavedMainComposer,
  HerdrSessionAction,
  HerdrSessionState,
} from "./herdr-session.ts";
import type { MindDocAction, MindDocViewState } from "./mind-doc.ts";

export type TuiOverlayKind = "models" | "plugins" | "mind" | "mcp" | "herdr" | "scheduler";

export type TuiLifecycleStage = "booting" | "ready" | "exiting";

export interface TuiAutoscrollState {
  readonly target: "main" | "herdr";
  readonly anchorY: number;
  readonly currentY: number;
}

export type TuiFocusLayer =
  | "composer"
  | "suggest"
  | "approval"
  | "approval_reason"
  | "herdr_blocked"
  | "herdr_blocked_reply"
  | "overlay"
  | "overlay_input";

export interface TuiPendingAttachment {
  readonly id: string;
  readonly label: string;
  readonly kind: "file" | "image";
  readonly attachment: UserAttachment;
}

export interface TuiFoldedPaste {
  readonly id: string;
  readonly token: string;
  readonly fullText: string;
  readonly lineCount: number;
}

export interface TuiQueuedMessage {
  readonly id: string;
  readonly text: string;
  readonly attachments: readonly TuiPendingAttachment[];
  readonly foldedPastes: readonly TuiFoldedPaste[];
}

export interface TuiSuggestItem {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly kind: "slash" | "recent" | "windows_recent" | "path";
  readonly insertText: string;
  readonly filePath?: string;
  readonly isImage?: boolean;
  readonly isDirectory?: boolean;
}

export type TuiMessageItem =
  | {
      readonly id: string;
      readonly kind: "human";
      readonly text: string;
      readonly attachmentLabels: readonly string[];
    }
  | {
      readonly id: string;
      readonly kind: "trigger";
      readonly summary: string;
      readonly detail?: string;
      readonly expanded: boolean;
    }
  | {
      readonly id: string;
      readonly kind: "thinking";
      readonly content: string;
    }
  | {
      readonly id: string;
      readonly kind: "assistant";
      readonly turnId?: string;
      readonly content: string;
      readonly streaming: boolean;
    }
  | {
      readonly id: string;
      readonly kind: "tool";
      readonly turnId?: string;
      readonly callId: string;
      readonly name: string;
      readonly status: "running" | "success" | "error" | "unknown" | "incomplete";
      readonly isServerTool?: boolean;
      readonly serverActivity?: ServerToolActivity;
      readonly serverSources?: readonly ServerToolSourceRef[];
      readonly argsSummary?: string;
      readonly resultSummary?: string;
      readonly errorLine?: string;
    }
  | {
      readonly id: string;
      readonly kind: "notice";
      readonly source: string;
      readonly level: "info" | "warning" | "action_required";
      readonly title: string;
      readonly body: string;
      readonly url?: string;
      readonly expanded: boolean;
    }
  | {
      readonly id: string;
      readonly kind: "compaction";
      readonly summary: string;
    }
  | {
      readonly id: string;
      readonly kind: "mind_sync";
      readonly syncId: string;
      readonly mode: "manual" | "sealed_auto";
      readonly phase: "daydream" | "external_sync" | "completed" | "failed";
      readonly startedAtMs: number;
      readonly batchIndex?: number;
      readonly totalBatches?: number;
      readonly processedBatches: number;
      readonly appliedOps: number;
      readonly skippedDuplicates: number;
      readonly cursor: string | null;
      readonly externalIndexed?: number;
      readonly error?: string;
    }
  | {
      readonly id: string;
      readonly kind: "error";
      readonly summary: string;
      readonly detail?: string;
      readonly expanded: boolean;
    };

export interface TuiPendingLinkConfirm {
  readonly displayHost: string;
  readonly targetUrl: string;
  readonly expiresAtMs: number;
}

export interface TuiOverlayState {
  readonly kind: TuiOverlayKind;
  readonly selectedIndex: number;
  readonly inputMode: null | "scheduler_delete_confirm";
  readonly inputText: string;
  readonly statusLine: string | null;
  readonly modelProfiles: readonly ModelProfileSummary[];
  readonly selectedModelEffort: string | null;
  readonly mindOverview: MindOverviewSnapshot | null;
  readonly mindDocuments: readonly MindDocumentSummarySnapshot[];
  readonly mcpServers: readonly McpServerSummary[];
  readonly mcpAuthPrompt: McpAuthPromptView | null;
  readonly herdrOverview: HerdrOverviewSnapshot | null;
  readonly schedulerRules: readonly SchedulerRuleSummary[];
  readonly schedulerRuns: readonly SchedulerRunSummary[];
  readonly schedulerDetailRule: SchedulerRuleSummary | null;
}

export interface TuiState {
  readonly themeId: TuiThemeId;
  readonly reducedMotion: boolean;
  readonly modelId: string;
  readonly activeModel: ActiveModelSnapshot;
  readonly lastInputTokens: number;
  readonly hostStatus: HostLifecycleStatus;
  readonly hostQueuedTurns: number;
  readonly permissionMode: PermissionMode;
  readonly activeTurnId: string | null;
  readonly isStreamingText: boolean;
  readonly thinkingLine: string | null;
  readonly thinkingSummary: string | null;
  readonly thinkingStartedAtMs: number | null;
  readonly thinkingBuffer: string;
  readonly messages: readonly TuiMessageItem[];
  readonly pendingApprovals: readonly PendingApprovalView[];
  readonly approvalExpanded: boolean;
  readonly approvalReasonDraft: string;
  readonly sessionAllowKeys: ReadonlySet<string>;
  readonly sessionAllowDirs: ReadonlySet<string>;
  readonly localQueue: readonly TuiQueuedMessage[];
  readonly attachments: readonly TuiPendingAttachment[];
  readonly foldedPastes: readonly TuiFoldedPaste[];
  readonly inputHistory: readonly string[];
  readonly inputHistoryCursor: number;
  readonly inputHistoryStash: string;
  readonly suggestMode: null | "at" | "slash";
  readonly suggestQuery: string;
  readonly suggestItems: readonly TuiSuggestItem[];
  readonly suggestSelectedIndex: number;
  readonly focusLayer: TuiFocusLayer;
  readonly overlay: TuiOverlayState | null;
  readonly mindDoc: MindDocViewState | null;
  readonly herdrSession: HerdrSessionState | null;
  readonly herdrQueues: Readonly<Record<string, readonly HerdrQueuedMessage[]>>;
  readonly savedMainComposer: HerdrSavedMainComposer | null;
  readonly commands: readonly CommandMeta[];
  readonly plugins: readonly PluginMeta[];
  readonly mcpAuthPrompt: McpAuthPromptView | null;
  readonly mcpAlertCount: number;
  readonly herdrBlockedCount: number;
  readonly schedulerBrokenCount: number;
  readonly scrollPinnedBottom: boolean;
  readonly hasUnreadBelow: boolean;
  readonly exitArmedUntilMs: number | null;
  readonly pendingLinkConfirm: TuiPendingLinkConfirm | null;
  readonly transientFooterNote: string | null;
  readonly transientFooterUntilMs: number | null;
  readonly splashDismissed: boolean;
  readonly splashDismissedAtMs: number | null;
  readonly lifecycleStage: TuiLifecycleStage;
  readonly hostReady: boolean;
  readonly stageStartedAtMs: number;
  readonly toolDetailsExpanded: boolean;
  readonly hasSavedTheme: boolean;
  readonly desktopNotificationsEnabled: boolean;
  readonly autoscroll: TuiAutoscrollState | null;
}

export interface TuiFooterViewModel {
  readonly brandTone: BrandRunTone;
  readonly modelLabel: string;
  readonly effortLabel: string | null;
  readonly statusSuffix: string | null;
  readonly mindDocLabel: string | null;
  readonly herdrSessionLabel: string | null;
  readonly alertItems: readonly { readonly text: string; readonly tone: "warning" | "danger" }[];
  readonly permissionLabel: string;
  readonly permissionTone: "muted" | "warning";
  readonly transientText: string | null;
}

export type TuiLocalAction =
  | { readonly type: "set_theme"; readonly themeId: TuiThemeId; readonly persisted?: boolean }
  | { readonly type: "set_focus"; readonly layer: TuiFocusLayer }
  | { readonly type: "add_attachment"; readonly item: TuiPendingAttachment }
  | { readonly type: "remove_last_attachment" }
  | { readonly type: "remove_attachment"; readonly id: string }
  | { readonly type: "clear_attachments" }
  | { readonly type: "add_folded_paste"; readonly paste: TuiFoldedPaste }
  | { readonly type: "remove_folded_paste"; readonly id: string }
  | { readonly type: "clear_folded_pastes" }
  | { readonly type: "push_history"; readonly text: string }
  | { readonly type: "set_history"; readonly entries: readonly string[] }
  | { readonly type: "set_history_cursor"; readonly cursor: number; readonly stash?: string }
  | { readonly type: "enqueue_local"; readonly message: TuiQueuedMessage }
  | { readonly type: "pop_last_queued" }
  | { readonly type: "shift_first_queued" }
  | { readonly type: "clear_local_queue" }
  | { readonly type: "append_human_message"; readonly text: string; readonly attachmentLabels: readonly string[]; readonly nowMs: number }
  | { readonly type: "append_note"; readonly source: string; readonly level: "info" | "warning" | "action_required"; readonly title: string; readonly body: string; readonly url?: string; readonly nowMs: number }
  | { readonly type: "append_error"; readonly summary: string; readonly detail?: string; readonly nowMs: number }
  | { readonly type: "toggle_approval_expand" }
  | { readonly type: "set_approval_reason"; readonly text: string }
  | { readonly type: "remember_approval"; readonly key?: string; readonly dir?: string }
  | { readonly type: "open_suggest"; readonly mode: "at" | "slash"; readonly query: string; readonly items: readonly TuiSuggestItem[] }
  | { readonly type: "update_suggest"; readonly query: string; readonly items: readonly TuiSuggestItem[] }
  | { readonly type: "move_suggest"; readonly delta: number }
  | { readonly type: "close_suggest" }
  | { readonly type: "open_overlay"; readonly kind: TuiOverlayKind }
  | { readonly type: "patch_overlay"; readonly patch: Partial<TuiOverlayState> }
  | { readonly type: "close_overlay" }
  | { readonly type: "set_mcp_auth_prompt"; readonly prompt: McpAuthPromptView | null }
  | { readonly type: "set_alerts"; readonly mcpAlertCount?: number; readonly herdrBlockedCount?: number; readonly schedulerBrokenCount?: number }
  | { readonly type: "set_scroll_pinned"; readonly pinned: boolean }
  | { readonly type: "arm_exit"; readonly untilMs: number | null }
  | { readonly type: "set_link_confirm"; readonly confirm: TuiPendingLinkConfirm | null }
  | { readonly type: "set_transient_note"; readonly text: string | null; readonly untilMs: number | null }
  | { readonly type: "mind_doc"; readonly action: MindDocAction }
  | { readonly type: "herdr_session"; readonly action: HerdrSessionAction; readonly composerEmpty?: boolean }
  | { readonly type: "toggle_message_expand"; readonly id: string }
  | { readonly type: "toggle_tool_details" }
  | { readonly type: "set_lifecycle_stage"; readonly stage: TuiLifecycleStage; readonly startedAtMs: number }
  | { readonly type: "set_host_ready"; readonly ready: boolean }
  | { readonly type: "set_desktop_notifications"; readonly enabled: boolean }
  | { readonly type: "set_autoscroll"; readonly autoscroll: TuiAutoscrollState | null };
