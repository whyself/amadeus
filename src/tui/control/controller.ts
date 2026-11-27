import path from "node:path";
import type { CliRenderer, KeyEvent, PasteEvent } from "@opentui/core";
import type {
  CommandMeta,
  HostEvent,
  HostSubscription,
  SessionHost,
  UserAttachment,
} from "../../host/types.ts";
import { isTuiThemeId, TUI_LAYOUT, TUI_MOTION, TUI_THEME_IDS } from "../design/tokens.ts";
import type { TuiThemeId } from "../design/tokens.ts";
import type {
  McpAuthPromptView,
  TuiClock,
  TuiHistoryStore,
  TuiPlatform,
  TuiPortRegistry,
  TuiPreferencesStore,
} from "../ports/types.ts";
import { isHerdrSessionWorking } from "../state/herdr-session.ts";
import {
  createInitialTuiState,
  hasRunningMindSync,
  hydrateHistoryIntoState,
  isHostBusy,
  reduceHostEvent,
  reduceLocalAction,
  shouldAutoAllowApproval,
} from "../state/reducer.ts";
import {
  buildApprovalMemoryKey,
  extractApprovalMemoryDirectory,
  extractTriggerAtQuery,
  hasLinkHostMismatch,
  isImageExtension,
  shouldFoldPaste,
  validateOpenableUrl,
} from "../state/sanitize.ts";
import type {
  TuiOverlayKind,
  TuiPendingAttachment,
  TuiQueuedMessage,
  TuiState,
  TuiSuggestItem,
} from "../state/types.ts";
import { TuiMainView } from "../views/main-view.ts";
import { arbitrateKeyPress } from "./arbiter.ts";
import { HerdrSessionController } from "./herdr-session-controller.ts";

export interface TuiControllerConfig {
  readonly renderer: CliRenderer;
  readonly host: SessionHost;
  readonly ports: TuiPortRegistry;
  readonly platform: TuiPlatform;
  readonly clock: TuiClock;
  readonly preferencesStore: TuiPreferencesStore;
  readonly historyStore: TuiHistoryStore;
  readonly nativeWebSearch?: boolean;
  readonly getNativeWebSearch?: () => boolean;
  readonly reducedMotion?: boolean;
  readonly initialThemeId?: TuiThemeId;
  readonly approverId?: string;
  readonly onBeforeStartHost?: () => Promise<void> | void;
  readonly onExit?: () => Promise<void> | void;
}

const TUI_SLASH_COMMANDS: readonly {
  readonly name: string;
  readonly description: string;
  readonly overlay?: TuiOverlayKind;
}[] = [
  { name: "help", description: "查看全部指令与快捷键速查" },
  { name: "mode", description: "切换权限模式 (default | full_access)" },
  { name: "compact", description: "手动压缩当前上下文" },
  { name: "theme", description: "切换界面主题 (paper | cobalt | obsidian)" },
  { name: "plugins", description: "打开插件管理面板", overlay: "plugins" },
  { name: "mind", description: "打开长期记忆面板", overlay: "mind" },
  { name: "mcp", description: "打开外部工具连接器面板", overlay: "mcp" },
  { name: "herdr", description: "打开外部编程助手选择器", overlay: "herdr" },
  { name: "back", description: "从外部助手全屏会话返回 Amadeus 主会话" },
  { name: "schedule", description: "打开定时任务面板", overlay: "scheduler" },
  { name: "exit", description: "退出 Amadeus TUI" },
];

const HERDR_SESSION_SLASH_COMMANDS: readonly {
  readonly name: string;
  readonly description: string;
}[] = [
  { name: "back", description: "返回 Amadeus 主会话" },
  { name: "herdr", description: "打开外部编程助手选择器" },
  { name: "focus", description: "切换桌面焦点到当前外部助手原窗口" },
  { name: "theme", description: "切换界面主题 (paper | cobalt | obsidian)" },
  { name: "exit", description: "退出 Amadeus TUI" },
];

export class TuiController {
  private readonly renderer: CliRenderer;
  private readonly host: SessionHost;
  private readonly ports: TuiPortRegistry;
  private readonly platform: TuiPlatform;
  private readonly clock: TuiClock;
  private readonly preferencesStore: TuiPreferencesStore;
  private readonly historyStore: TuiHistoryStore;
  private readonly approverId: string;
  private readonly getNativeWebSearch?: () => boolean;
  private readonly onBeforeStartHost?: () => Promise<void> | void;
  private readonly onExit?: () => Promise<void> | void;

  private state: TuiState;
  private readonly view: TuiMainView;
  private readonly herdrController: HerdrSessionController;
  private subscription: HostSubscription | null = null;
  private disposed = false;
  private startEpochMs: number;
  private localSeq = 0;
  private suggestVersion = 0;
  private renderScheduled = false;
  private stopRenderTimer: (() => void) | null = null;
  private stopAnimTimer: (() => void) | null = null;
  private drainingQueue = false;
  private mindSyncEventCount = 0;
  private readonly keyHandler: (key: KeyEvent) => void;

  constructor(config: TuiControllerConfig) {
    this.renderer = config.renderer;
    this.host = config.host;
    this.ports = config.ports;
    this.platform = config.platform;
    this.clock = config.clock;
    this.preferencesStore = config.preferencesStore;
    this.historyStore = config.historyStore;
    this.approverId = config.approverId ?? "tui";
    if (config.getNativeWebSearch) {
      this.getNativeWebSearch = config.getNativeWebSearch;
    }
    if (config.onBeforeStartHost) {
      this.onBeforeStartHost = config.onBeforeStartHost;
    }
    if (config.onExit) {
      this.onExit = config.onExit;
    }
    this.startEpochMs = this.clock.now();

    this.state = createInitialTuiState({
      hostState: this.host.getState(),
      ...(config.nativeWebSearch !== undefined ? { nativeWebSearch: config.nativeWebSearch } : {}),
      ...(config.initialThemeId ? { themeId: config.initialThemeId } : {}),
      ...(config.reducedMotion !== undefined ? { reducedMotion: config.reducedMotion } : {}),
    });

    this.view = new TuiMainView(this.renderer, this.state.themeId, {
      onEditorContentChange: () => {
        void this.handleEditorContentChange();
      },
      onEditorPaste: (event) => {
        void this.handleEditorPaste(event);
      },
      onCtrlClickLink: (displayText, url) => {
        void this.handleCtrlClickLink(displayText, url);
      },
      onClickQueued: () => {
        if (this.state.herdrSession) {
          this.herdrController.popQueuedIntoEditor();
        } else {
          this.popQueuedIntoEditor();
        }
      },
      onClickRemoveAttachment: (id) => {
        this.dispatchLocal({ type: "remove_attachment", id });
      },
      onClickFooterAlert: () => {
        this.handleClickFooterAlert();
      },
      onScrollPinnedChange: (pinned) => {
        if (this.state.scrollPinnedBottom !== pinned) {
          this.dispatchLocal({ type: "set_scroll_pinned", pinned });
        }
      },
      onHerdrScrollPinnedChange: (pinned) => {
        if (this.state.herdrSession && this.state.herdrSession.scrollPinnedBottom !== pinned) {
          this.dispatchLocal({
            type: "herdr_session",
            action: { type: "set_scroll_pinned", pinned },
          });
        }
      },
      onHerdrRequestLoadOlder: () => {
        void this.herdrController.loadOlderMessages();
      },
      onHerdrRequestFocusWindow: () => {
        void this.herdrController.focusCurrentWindow();
      },
    });

    this.herdrController = new HerdrSessionController({
      ports: this.ports,
      getState: () => this.state,
      dispatchLocal: (action) => this.dispatchLocal(action),
      setTransientNote: (text, durationMs) => this.setTransientNote(text, durationMs),
      nextSeq: (prefix) => this.nextSeq(prefix),
      getEditorText: () => this.view.editor.plainText,
      setEditorText: (text, gotoEnd = true) => {
        this.view.editor.setText(text);
        if (gotoEnd) {
          this.view.editor.gotoBufferEnd();
        }
      },
      clearEditor: () => this.view.editor.clear(),
      getViewportSize: () => ({
        width: this.renderer.width || this.renderer.terminalWidth,
        height: this.renderer.height || this.renderer.terminalHeight,
      }),
      isBlockedCardVisible: (expected) => this.view.isHerdrBlockedCardVisible(expected),
      isDisposed: () => this.disposed,
    });

    this.keyHandler = (key: KeyEvent) => {
      this.handleGlobalKeyPress(key);
    };
  }

  getState(): TuiState {
    return this.state;
  }

  pushMcpAuthPrompt(prompt: McpAuthPromptView | null): void {
    if (this.disposed) return;
    this.dispatchLocal({ type: "set_mcp_auth_prompt", prompt });
  }

  async start(): Promise<void> {
    const [prefs, history] = await Promise.all([
      this.preferencesStore.load(),
      this.historyStore.load(),
    ]);
    this.state = reduceLocalAction(this.state, { type: "set_theme", themeId: prefs.themeId });
    this.state = reduceLocalAction(this.state, { type: "set_history", entries: history });

    this.subscription = this.host.subscribe(
      (event) => {
        this.handleHostEvent(event);
      },
      { canApprove: true, approverId: this.approverId },
    );

    if (this.onBeforeStartHost) {
      await this.onBeforeStartHost();
    }

    const hostStatus = this.host.getState().status;
    if (hostStatus === "created") {
      await this.host.start();
    }

    const events = await this.host.getHistory();
    this.state = hydrateHistoryIntoState(
      {
        ...this.state,
        ...(this.getNativeWebSearch ? { nativeWebSearch: this.getNativeWebSearch() } : {}),
        modelId: this.host.getState().modelId,
        hostStatus: this.host.getState().status,
        hostQueuedTurns: this.host.getState().queuedTurns,
        permissionMode: this.host.getState().permissionMode,
        pendingApprovals: this.host.getState().pendingApprovals,
        commands: this.host.getState().commands,
        plugins: this.host.getState().plugins,
      },
      events,
    );

    this.refreshBackgroundAlerts();
    this.renderer.keyInput.on("keypress", this.keyHandler);
    this.restartAnimationLoop();
    this.renderNow();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.renderer.keyInput.off("keypress", this.keyHandler);
    this.stopRenderTimer?.();
    this.stopRenderTimer = null;
    this.stopAnimTimer?.();
    this.stopAnimTimer = null;

    if (this.subscription?.resolveApproval) {
      for (const pending of this.state.pendingApprovals) {
        this.subscription.resolveApproval(pending.approvalId, {
          decision: "deny",
          reason: "TUI 已退出",
        });
      }
    }
    this.subscription?.unsubscribe();
    this.subscription = null;
    this.view.destroy();
  }

  private nextSeq(prefix: string): string {
    this.localSeq += 1;
    return `${prefix}-${this.localSeq}`;
  }

  private renderNow(): void {
    if (this.disposed) return;
    this.renderScheduled = false;
    const now = this.clock.now();
    this.view.renderState(this.state, now, now - this.startEpochMs);
    this.view.focusEditor(
      this.state.overlay === null &&
        (this.state.focusLayer === "composer" || this.state.focusLayer === "suggest"),
    );
    this.renderer.requestRender();
  }

  private scheduleRender(): void {
    if (this.disposed || this.renderScheduled) return;
    this.renderScheduled = true;
    const delay = Math.max(16, Math.floor(1000 / TUI_MOTION.streamMaxFps));
    this.stopRenderTimer = this.clock.setTimeout(() => {
      this.stopRenderTimer = null;
      this.renderNow();
    }, delay);
  }

  private restartAnimationLoop(): void {
    this.stopAnimTimer?.();
    this.stopAnimTimer = null;
    if (this.disposed || this.state.reducedMotion) return;

    const showSplash =
      this.state.herdrSession === null &&
      !this.state.splashDismissed &&
      this.state.messages.length === 0 &&
      this.state.pendingApprovals.length === 0;
    const hasAuthTimer = Boolean(
      this.state.overlay && this.state.overlay.kind === "mcp" && this.state.overlay.mcpAuthPrompt,
    );
    const needsBreath =
      isHostBusy(this.state) ||
      hasRunningMindSync(this.state) ||
      isHerdrSessionWorking(this.state.herdrSession);

    if (!showSplash && !needsBreath && !hasAuthTimer) {
      return;
    }

    const fps = showSplash ? TUI_MOTION.splashMaxFps : TUI_MOTION.footerMaxFps;
    const intervalMs = Math.max(50, Math.floor(1000 / fps));
    this.stopAnimTimer = this.clock.setInterval(() => {
      if (this.disposed) return;
      const now = this.clock.now();
      this.view.renderAnimationTick(this.state, now, now - this.startEpochMs);
      this.renderer.requestRender();
    }, intervalMs);
  }

  private dispatchLocal(action: Parameters<typeof reduceLocalAction>[1]): void {
    const prevSplash = this.state.splashDismissed;
    const prevOverlayKind = this.state.overlay?.kind ?? null;
    const prevHerdrBusy = isHerdrSessionWorking(this.state.herdrSession);
    const prevInHerdr = this.state.herdrSession !== null;
    this.state = reduceLocalAction(this.state, action);
    if (
      prevSplash !== this.state.splashDismissed ||
      prevOverlayKind !== (this.state.overlay?.kind ?? null) ||
      prevHerdrBusy !== isHerdrSessionWorking(this.state.herdrSession) ||
      prevInHerdr !== (this.state.herdrSession !== null)
    ) {
      this.restartAnimationLoop();
    }
    this.renderNow();
  }

  private handleHostEvent(event: HostEvent): void {
    if (this.disposed) return;
    const now = this.clock.now();
    const prevBusy = isHostBusy(this.state);
    const prevMindRunning = hasRunningMindSync(this.state);

    if (event.type === "approval_requested") {
      if (shouldAutoAllowApproval(this.state, event.request)) {
        this.subscription?.resolveApproval?.(event.approvalId, { decision: "allow" });
        return;
      }
    }

    if (event.type === "plugin_event" && event.topic === "mind.sync_progress") {
      this.mindSyncEventCount += 1;
    }

    this.state = reduceHostEvent(this.state, event, now, {
      latestHostState: this.host.getState(),
      composerEmpty: this.view.editor.plainText.length === 0,
    });

    if (event.type === "plugin_changed" && this.getNativeWebSearch) {
      this.state = reduceLocalAction(this.state, {
        type: "set_native_web_search",
        enabled: this.getNativeWebSearch(),
      });
    }

    if (event.type === "plugin_event") {
      this.handlePluginSignal(event.source, event.topic);
    }

    const nextBusy = isHostBusy(this.state);
    const nextMindRunning = hasRunningMindSync(this.state);
    if (prevBusy !== nextBusy || prevMindRunning !== nextMindRunning) {
      this.restartAnimationLoop();
    }

    if (
      event.type === "loop_event" &&
      (event.event.type === "text_delta" || event.event.type === "reasoning_delta")
    ) {
      this.scheduleRender();
    } else {
      this.renderNow();
    }

    if (event.type === "state_changed" && event.next === "ready") {
      void this.tryDrainLocalQueue();
    } else if (event.type === "turn_finished") {
      void this.tryDrainLocalQueue();
    }
  }

  private handlePluginSignal(source: string, topic: string): void {
    if (topic === "mcp.server_status_changed" || source === "mcp") {
      this.refreshMcpAlerts();
      if (this.state.overlay?.kind === "mcp") {
        void this.refreshOverlayData("mcp");
      }
    } else if (topic.startsWith("herdr.") || source === "herdr") {
      this.refreshHerdrAlerts();
      this.herdrController.handlePluginSignal();
    } else if (topic === "mind.sync_progress" || topic === "mind.daydream_completed") {
      if (this.state.overlay?.kind === "mind") {
        void this.refreshOverlayData("mind");
      }
    } else if (topic.startsWith("scheduler.") || source === "scheduler") {
      void this.refreshSchedulerAlerts();
      if (this.state.overlay?.kind === "scheduler") {
        void this.refreshOverlayData("scheduler");
      }
    }
  }

  private refreshBackgroundAlerts(): void {
    this.refreshMcpAlerts();
    this.refreshHerdrAlerts();
    void this.refreshSchedulerAlerts();
  }

  private refreshMcpAlerts(): void {
    const mcp = this.ports.getMcp();
    if (!mcp) {
      this.state = reduceLocalAction(this.state, { type: "set_alerts", mcpAlertCount: 0 });
      return;
    }
    const servers = mcp.listServers();
    const alertCount = servers.filter((s) => s.status === "auth_required" || s.status === "error").length;
    this.state = reduceLocalAction(this.state, { type: "set_alerts", mcpAlertCount: alertCount });
  }

  private refreshHerdrAlerts(): void {
    const herdr = this.ports.getHerdr();
    if (!herdr) {
      this.state = reduceLocalAction(this.state, { type: "set_alerts", herdrBlockedCount: 0 });
      return;
    }
    const ov = herdr.getOverview();
    const blocked = ov.terminals.filter((t) => t.status === "blocked").length;
    this.state = reduceLocalAction(this.state, {
      type: "set_alerts",
      herdrBlockedCount: blocked,
    });
  }

  private async refreshSchedulerAlerts(): Promise<void> {
    const scheduler = this.ports.getScheduler();
    if (!scheduler) {
      this.state = reduceLocalAction(this.state, { type: "set_alerts", schedulerBrokenCount: 0 });
      return;
    }
    try {
      const rules = await scheduler.listRules();
      const broken = rules.filter((r) => r.status === "circuit_broken").length;
      this.state = reduceLocalAction(this.state, {
        type: "set_alerts",
        schedulerBrokenCount: broken,
      });
      this.renderNow();
    } catch {
      void 0;
    }
  }

  private handleGlobalKeyPress(key: KeyEvent): void {
    if (this.disposed) return;
    const editor = this.view.editor;
    const cursor = editor.logicalCursor;
    const lineCount = Math.max(1, editor.lineCount);

    const intent = arbitrateKeyPress(
      {
        name: key.name,
        ctrl: key.ctrl,
        meta: key.meta,
        shift: key.shift,
        sequence: key.sequence,
      },
      {
        state: this.state,
        composerText: editor.plainText,
        cursorAtStart: cursor.row === 0 && cursor.col === 0,
        cursorAtFirstLine: cursor.row === 0,
        cursorAtLastLine: cursor.row >= lineCount - 1,
        nowMs: this.clock.now(),
      },
    );

    if (intent.kind !== "arm_exit" && this.state.exitArmedUntilMs !== null) {
      this.state = reduceLocalAction(this.state, { type: "arm_exit", untilMs: null });
    }

    if (intent.kind === "pass_to_editor") {
      return;
    }

    key.preventDefault();
    key.stopPropagation();

    switch (intent.kind) {
      case "noop":
        return;

      case "clear_composer":
        editor.clear();
        this.dispatchLocal({ type: "clear_folded_pastes" });
        this.dispatchLocal({ type: "close_suggest" });
        return;

      case "abort_turn":
        if (this.state.herdrSession) {
          void this.herdrController.abortCurrentAndReturnQueue();
        } else {
          this.abortAndReturnQueue();
        }
        return;

      case "arm_exit":
        this.dispatchLocal({ type: "arm_exit", untilMs: intent.untilMs });
        this.clock.setTimeout(() => {
          if (!this.disposed && this.state.exitArmedUntilMs === intent.untilMs) {
            this.dispatchLocal({ type: "arm_exit", untilMs: null });
          }
        }, TUI_LAYOUT.exitConfirmWindowMs + 20);
        return;

      case "exit":
        void this.requestExit();
        return;

      case "insert_newline":
        editor.newLine();
        return;

      case "submit_or_queue":
        void this.handleSubmit(false);
        return;

      case "submit_interrupt":
        void this.handleSubmit(true);
        return;

      case "pop_queued_to_composer":
        if (this.state.herdrSession) {
          this.herdrController.popQueuedIntoEditor();
        } else {
          this.popQueuedIntoEditor();
        }
        return;

      case "history_prev":
        this.navigateHistory(-1);
        return;

      case "history_next":
        this.navigateHistory(1);
        return;

      case "remove_last_attachment":
        this.dispatchLocal({ type: "remove_last_attachment" });
        return;

      case "read_clipboard_image":
        void this.probeClipboardAttachments();
        return;

      case "scroll_page":
        this.view.scrollByPage(intent.direction);
        return;

      case "scroll_edge":
        this.view.scrollToEdge(intent.edge);
        return;

      case "suggest_move":
        this.dispatchLocal({ type: "move_suggest", delta: intent.delta });
        return;

      case "suggest_accept":
        this.acceptCurrentSuggestion();
        return;

      case "suggest_close":
        this.dispatchLocal({ type: "close_suggest" });
        return;

      case "focus_toggle_approval":
        this.dispatchLocal({
          type: "set_focus",
          layer: this.state.focusLayer === "approval" ? "composer" : "approval",
        });
        return;

      case "approval_allow_once":
        this.resolveTopApproval("allow", false);
        return;

      case "approval_allow_session":
        this.resolveTopApproval("allow", true);
        return;

      case "approval_deny":
        this.resolveTopApproval("deny", false);
        return;

      case "approval_enter_reason":
        this.dispatchLocal({ type: "set_approval_reason", text: "" });
        this.dispatchLocal({ type: "set_focus", layer: "approval_reason" });
        return;

      case "approval_toggle_expand":
        this.dispatchLocal({ type: "toggle_approval_expand" });
        return;

      case "approval_reason_char":
        this.dispatchLocal({
          type: "set_approval_reason",
          text: this.state.approvalReasonDraft + intent.char,
        });
        return;

      case "approval_reason_backspace":
        this.dispatchLocal({
          type: "set_approval_reason",
          text: this.state.approvalReasonDraft.slice(0, -1),
        });
        return;

      case "approval_reason_cancel":
        this.dispatchLocal({ type: "set_approval_reason", text: "" });
        this.dispatchLocal({ type: "set_focus", layer: "approval" });
        return;

      case "approval_reason_submit":
        this.resolveTopApproval("deny", false, this.state.approvalReasonDraft.trim() || undefined);
        return;

      case "overlay_open":
        void this.openOverlay(intent.overlayKind);
        return;

      case "overlay_close":
        this.handleOverlayEscape();
        return;

      case "overlay_move":
        this.moveOverlaySelection(intent.delta);
        return;

      case "overlay_action":
        void this.handleOverlayAction(intent.action);
        return;

      case "overlay_input_char":
        if (this.state.overlay) {
          this.dispatchLocal({
            type: "patch_overlay",
            patch: { inputText: this.state.overlay.inputText + intent.char },
          });
        }
        return;

      case "overlay_input_backspace":
        if (this.state.overlay) {
          this.dispatchLocal({
            type: "patch_overlay",
            patch: { inputText: this.state.overlay.inputText.slice(0, -1) },
          });
        }
        return;

      case "overlay_input_cancel":
        this.dispatchLocal({
          type: "patch_overlay",
          patch: { inputMode: null, inputText: "" },
        });
        return;

      case "overlay_input_submit":
        void this.submitOverlayInput();
        return;

      case "herdr_exit_session":
        this.herdrController.exitSession();
        return;

      case "herdr_focus_window":
        void this.herdrController.focusCurrentWindow();
        return;

      case "herdr_refresh":
        void this.herdrController.refreshActiveSession();
        return;

      case "herdr_load_older":
        void this.herdrController.loadOlderMessages();
        return;

      case "herdr_focus_toggle_blocked":
        this.herdrController.toggleBlockedFocus();
        return;

      case "herdr_blocked_quick_key":
        void this.herdrController.handleBlockedQuickKey(intent.key);
        return;

      case "herdr_blocked_enter_reply":
        this.herdrController.enterBlockedReply();
        return;

      case "herdr_blocked_reply_char":
        if (this.state.herdrSession) {
          this.dispatchLocal({
            type: "herdr_session",
            action: {
              type: "set_blocked_reply_draft",
              text: this.state.herdrSession.blockedReplyDraft + intent.char,
            },
          });
        }
        return;

      case "herdr_blocked_reply_backspace":
        if (this.state.herdrSession) {
          this.dispatchLocal({
            type: "herdr_session",
            action: {
              type: "set_blocked_reply_draft",
              text: this.state.herdrSession.blockedReplyDraft.slice(0, -1),
            },
          });
        }
        return;

      case "herdr_blocked_reply_clear":
        if (this.state.herdrSession) {
          this.dispatchLocal({
            type: "herdr_session",
            action: {
              type: "set_blocked_reply_draft",
              text: "",
            },
          });
        }
        return;

      case "herdr_blocked_reply_cancel":
        this.dispatchLocal({
          type: "herdr_session",
          action: { type: "cancel_blocked_reply" },
        });
        return;

      case "herdr_blocked_reply_submit":
        void this.herdrController.submitBlockedReply();
        return;
    }
  }

  private abortAndReturnQueue(): void {
    this.host.abort();
    if (this.state.localQueue.length > 0) {
      const mergedText = this.state.localQueue.map((item) => item.text).join("\n");
      const mergedAttachments: TuiPendingAttachment[] = [...this.state.attachments];
      const mergedPastes = [...this.state.foldedPastes];
      for (const q of this.state.localQueue) {
        mergedAttachments.push(...q.attachments);
        mergedPastes.push(...q.foldedPastes);
      }
      const currentText = this.view.editor.plainText;
      const combined = currentText.length > 0 ? `${mergedText}\n${currentText}` : mergedText;
      this.view.editor.setText(combined);
      this.state = {
        ...reduceLocalAction(this.state, { type: "clear_local_queue" }),
        attachments: mergedAttachments,
        foldedPastes: mergedPastes,
      };
    }
    this.renderNow();
  }

  private popQueuedIntoEditor(): void {
    if (this.state.localQueue.length === 0) return;
    if (this.view.editor.plainText.length > 0) {
      this.setTransientNote("输入框非空，请先清空后再取回排队消息", 2000);
      return;
    }
    const last = this.state.localQueue[this.state.localQueue.length - 1];
    if (!last) return;
    this.state = {
      ...reduceLocalAction(this.state, { type: "pop_last_queued" }),
      attachments: [...this.state.attachments, ...last.attachments],
      foldedPastes: [...this.state.foldedPastes, ...last.foldedPastes],
    };
    this.view.editor.setText(last.text);
    this.view.editor.gotoBufferEnd();
    this.renderNow();
  }

  private expandFoldedPastes(text: string): string {
    let result = text;
    for (const paste of this.state.foldedPastes) {
      result = result.replace(paste.token, paste.fullText);
    }
    return result;
  }

  private async handleSubmit(interrupt: boolean): Promise<void> {
    const rawText = this.view.editor.plainText;
    const expandedText = this.expandFoldedPastes(rawText).trim();

    if (this.state.herdrSession) {
      if (expandedText.length === 0) return;
      if (expandedText.startsWith("/")) {
        const spaceIdx = expandedText.indexOf(" ");
        const rawName = (spaceIdx === -1 ? expandedText.slice(1) : expandedText.slice(1, spaceIdx)).toLowerCase();
        const rawArgs = spaceIdx === -1 ? "" : expandedText.slice(spaceIdx + 1).trim();
        if (
          rawName === "back" ||
          rawName === "focus" ||
          rawName === "exit" ||
          rawName === "quit" ||
          rawName === "theme" ||
          (rawName === "herdr" && rawArgs.length === 0)
        ) {
          this.view.editor.clear();
          this.dispatchLocal({ type: "close_suggest" });
          this.dispatchLocal({ type: "clear_folded_pastes" });
          this.recordHistory(expandedText);
          if (rawName === "back") {
            this.herdrController.exitSession();
          } else if (rawName === "focus") {
            await this.herdrController.focusCurrentWindow();
          } else {
            await this.executeSlashLine(expandedText);
          }
          return;
        }
      }
      this.recordHistory(expandedText);
      await this.herdrController.handleSubmit(rawText, expandedText, interrupt);
      return;
    }

    const attachments = [...this.state.attachments];

    if (expandedText.length === 0 && attachments.length === 0) {
      return;
    }

    const savedPastes = [...this.state.foldedPastes];
    this.view.editor.clear();
    this.dispatchLocal({ type: "close_suggest" });
    this.dispatchLocal({ type: "clear_folded_pastes" });

    if (expandedText.startsWith("/") && attachments.length === 0) {
      this.recordHistory(expandedText);
      await this.executeSlashLine(expandedText);
      return;
    }

    this.recordHistory(expandedText);

    if (isHostBusy(this.state) && !interrupt) {
      const queued: TuiQueuedMessage = {
        id: this.nextSeq("q"),
        text: rawText.trim(),
        attachments,
        foldedPastes: savedPastes,
      };
      this.dispatchLocal({ type: "clear_attachments" });
      this.dispatchLocal({ type: "enqueue_local", message: queued });
      return;
    }

    this.dispatchLocal({ type: "clear_attachments" });
    await this.deliverMessageToHost(
      expandedText,
      attachments,
      interrupt && isHostBusy(this.state) ? "interrupt" : "queue",
    );
  }

  private async deliverMessageToHost(
    text: string,
    attachments: readonly TuiPendingAttachment[],
    deliveryMode: "queue" | "interrupt",
  ): Promise<void> {
    const labels = attachments.map((a) => a.label);
    const hostAttachments: readonly UserAttachment[] = attachments.map((a) => a.attachment);
    this.dispatchLocal({
      type: "append_human_message",
      text: text.length > 0 ? text : "(附件)",
      attachmentLabels: labels,
      nowMs: this.clock.now(),
    });
    try {
      await this.host.sendMessage({
        text,
        ...(hostAttachments.length > 0 ? { attachments: hostAttachments } : {}),
        channel: "cli",
        deliveryMode,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.dispatchLocal({
        type: "append_error",
        summary: msg,
        detail: msg,
        nowMs: this.clock.now(),
      });
    }
  }

  private async tryDrainLocalQueue(): Promise<void> {
    if (this.disposed || this.drainingQueue) return;
    if (this.state.localQueue.length === 0) return;
    const hostState = this.host.getState();
    if (hostState.status !== "ready" || hostState.queuedTurns > 0) return;

    this.drainingQueue = true;
    try {
      const next = this.state.localQueue[0];
      if (!next) return;
      this.dispatchLocal({ type: "shift_first_queued" });
      let expanded = next.text;
      for (const paste of next.foldedPastes) {
        expanded = expanded.replace(paste.token, paste.fullText);
      }
      await this.deliverMessageToHost(expanded, next.attachments, "queue");
    } finally {
      this.drainingQueue = false;
    }
  }

  private recordHistory(text: string): void {
    if (text.trim().length === 0) return;
    this.state = reduceLocalAction(this.state, { type: "push_history", text });
    void this.historyStore.save(this.state.inputHistory).catch(() => undefined);
  }

  private navigateHistory(delta: -1 | 1): void {
    const history = this.state.inputHistory;
    if (history.length === 0) return;
    if (delta === -1) {
      if (this.state.inputHistoryCursor === -1) {
        const nextIdx = history.length - 1;
        this.state = reduceLocalAction(this.state, {
          type: "set_history_cursor",
          cursor: nextIdx,
          stash: this.view.editor.plainText,
        });
        this.view.editor.setText(history[nextIdx] ?? "");
        this.view.editor.gotoBufferEnd();
      } else if (this.state.inputHistoryCursor > 0) {
        const nextIdx = this.state.inputHistoryCursor - 1;
        this.state = reduceLocalAction(this.state, {
          type: "set_history_cursor",
          cursor: nextIdx,
        });
        this.view.editor.setText(history[nextIdx] ?? "");
        this.view.editor.gotoBufferEnd();
      }
      return;
    }

    if (this.state.inputHistoryCursor < 0) return;
    if (this.state.inputHistoryCursor < history.length - 1) {
      const nextIdx = this.state.inputHistoryCursor + 1;
      this.state = reduceLocalAction(this.state, {
        type: "set_history_cursor",
        cursor: nextIdx,
      });
      this.view.editor.setText(history[nextIdx] ?? "");
      this.view.editor.gotoBufferEnd();
    } else {
      const stash = this.state.inputHistoryStash;
      this.state = reduceLocalAction(this.state, {
        type: "set_history_cursor",
        cursor: -1,
        stash: "",
      });
      this.view.editor.setText(stash);
      this.view.editor.gotoBufferEnd();
    }
  }

  private resolveTopApproval(
    decision: "allow" | "deny",
    rememberSession: boolean,
    reason?: string,
  ): void {
    const pending = this.state.pendingApprovals[0];
    if (!pending || !this.subscription?.resolveApproval) return;
    if (decision === "allow" && rememberSession) {
      if (!pending.request.sessionMemoryAllowed || pending.request.forced) {
        this.setTransientNote("此操作为强制确认，不可记忆放行", 2500);
        return;
      }
      const key = buildApprovalMemoryKey(
        pending.request.toolName,
        pending.request.targetToolName,
        pending.request.targetDigest,
      );
      const dir = extractApprovalMemoryDirectory(pending.request.args);
      this.state = reduceLocalAction(this.state, {
        type: "remember_approval",
        key,
        ...(dir ? { dir: `${pending.request.toolName}:${dir}` } : {}),
      });
    }
    this.subscription.resolveApproval(
      pending.approvalId,
      decision === "allow"
        ? { decision: "allow" }
        : { decision: "deny", ...(reason ? { reason } : {}) },
    );
    this.renderNow();
  }

  private async executeSlashLine(line: string): Promise<void> {
    const trimmed = line.trim();
    const spaceIdx = trimmed.indexOf(" ");
    const rawName = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase();
    const rawArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

    if (rawName === "exit" || rawName === "quit") {
      await this.requestExit();
      return;
    }

    if (rawName === "back") {
      if (this.state.herdrSession) {
        this.herdrController.exitSession();
      } else {
        this.setTransientNote("当前已处于 Amadeus 主会话", 2000);
      }
      return;
    }

    if (rawName === "help") {
      const seen = new Set<string>();
      const lines: string[] = [];
      for (const cmd of TUI_SLASH_COMMANDS) {
        seen.add(cmd.name);
        lines.push(`/${cmd.name}  ${cmd.description}`);
      }
      for (const cmd of this.host.listCommands() as readonly CommandMeta[]) {
        if (seen.has(cmd.name)) continue;
        seen.add(cmd.name);
        lines.push(`/${cmd.name}  ${cmd.description}`);
      }
      lines.push(
        "",
        "常用快捷键：Enter 发送 · Ctrl+J / Alt+Enter / Shift+Enter 换行 · PageUp/PageDown 翻页 · Esc 关闭浮层或中止 · Ctrl+C 清空/中止/两段退出",
      );
      this.dispatchLocal({
        type: "append_note",
        source: "help",
        level: "info",
        title: "指令与快捷键速查",
        body: lines.join("\n"),
        nowMs: this.clock.now(),
      });
      return;
    }

    if (rawName === "theme") {
      const target = rawArgs.toLowerCase();
      if (target.length === 0) {
        const idx = TUI_THEME_IDS.indexOf(this.state.themeId);
        const nextTheme = TUI_THEME_IDS[(idx + 1) % TUI_THEME_IDS.length] ?? "paper";
        await this.switchTheme(nextTheme);
        return;
      }
      if (!isTuiThemeId(target)) {
        this.dispatchLocal({
          type: "append_error",
          summary: `未知主题 "${target}"，可选：${TUI_THEME_IDS.join(" | ")}`,
          nowMs: this.clock.now(),
        });
        return;
      }
      await this.switchTheme(target);
      return;
    }

    if (rawName === "mode") {
      const nextMode =
        rawArgs === "default" || rawArgs === "full_access"
          ? rawArgs
          : this.state.permissionMode === "default"
            ? "full_access"
            : "default";
      try {
        this.host.setPermissionMode(nextMode, "cli");
        this.state = { ...this.state, permissionMode: this.host.getState().permissionMode };
        this.renderNow();
      } catch (error) {
        this.dispatchLocal({
          type: "append_error",
          summary: error instanceof Error ? error.message : String(error),
          nowMs: this.clock.now(),
        });
      }
      return;
    }

    if (rawName === "compact") {
      try {
        await this.host.compact();
      } catch (error) {
        this.dispatchLocal({
          type: "append_error",
          summary: error instanceof Error ? error.message : String(error),
          nowMs: this.clock.now(),
        });
      }
      return;
    }

    const panelCmd = TUI_SLASH_COMMANDS.find((c) => c.name === rawName && c.overlay);
    if (panelCmd?.overlay && rawArgs.length === 0) {
      await this.openOverlay(panelCmd.overlay);
      return;
    }

    if (rawName === "mind" && rawArgs.toLowerCase() === "sync") {
      this.triggerMindSyncInBackground();
      return;
    }

    const matchedHostCmd = this.host.listCommands().find((c) => c.name === rawName);
    if (matchedHostCmd && matchedHostCmd.mode === "inline_expand") {
      try {
        const result = await this.host.runCommand(rawName, rawArgs, { channel: "cli" });
        if (result.ok) {
          this.view.editor.setText(result.output);
          this.view.editor.gotoBufferEnd();
        }
      } catch (error) {
        this.dispatchLocal({
          type: "append_error",
          summary: error instanceof Error ? error.message : String(error),
          nowMs: this.clock.now(),
        });
      }
      return;
    }

    if (!matchedHostCmd) {
      this.dispatchLocal({
        type: "append_error",
        summary: `未知指令 "/${rawName}"，输入 /help 查看全部可用指令`,
        nowMs: this.clock.now(),
      });
      return;
    }

    try {
      await this.host.runCommand(rawName, rawArgs, { channel: "cli" });
    } catch (error) {
      this.dispatchLocal({
        type: "append_error",
        summary: error instanceof Error ? error.message : String(error),
        nowMs: this.clock.now(),
      });
    }
  }

  private triggerMindSyncInBackground(): void {
    const mind = this.ports.getMind();
    if (mind) {
      const eventCountBefore = this.mindSyncEventCount;
      void mind.syncNow().then(
        () => {
          if (!this.disposed && this.state.overlay?.kind === "mind") {
            void this.refreshOverlayData("mind");
          }
        },
        (error: unknown) => {
          if (this.disposed) return;
          if (this.mindSyncEventCount > eventCountBefore) return;
          const msg = error instanceof Error ? error.message : String(error);
          this.dispatchLocal({
            type: "append_error",
            summary: msg,
            detail: msg,
            nowMs: this.clock.now(),
          });
        },
      );
      return;
    }

    const hasMindCmd = this.host.listCommands().some((c) => c.name === "mind");
    if (!hasMindCmd) {
      this.dispatchLocal({
        type: "append_error",
        summary: "长期记忆插件未装配或已停用",
        nowMs: this.clock.now(),
      });
      return;
    }

    void this.host.runCommand("mind", "sync", { channel: "cli" }).catch((error: unknown) => {
      if (this.disposed) return;
      const msg = error instanceof Error ? error.message : String(error);
      this.dispatchLocal({
        type: "append_error",
        summary: msg,
        detail: msg,
        nowMs: this.clock.now(),
      });
    });
  }

  private async switchTheme(themeId: TuiThemeId): Promise<void> {
    this.dispatchLocal({ type: "set_theme", themeId });
    await this.preferencesStore.save({ themeId }).catch(() => undefined);
    this.setTransientNote(`已切换主题：${themeId}`, 2000);
  }

  private async handleEditorContentChange(): Promise<void> {
    const text = this.view.editor.plainText;
    const cursorOffset = this.view.editor.cursorOffset;
    const trigger = extractTriggerAtQuery(text, cursorOffset);

    if (!trigger.mode) {
      if (this.state.suggestMode !== null) {
        this.dispatchLocal({ type: "close_suggest" });
      }
      return;
    }

    const version = ++this.suggestVersion;
    if (trigger.mode === "slash") {
      const items = this.buildSlashSuggestions(trigger.query);
      if (version !== this.suggestVersion) return;
      if (this.state.suggestMode === "slash") {
        this.dispatchLocal({ type: "update_suggest", query: trigger.query, items });
      } else {
        this.dispatchLocal({ type: "open_suggest", mode: "slash", query: trigger.query, items });
      }
      return;
    }

    if (trigger.mode === "at" && this.state.herdrSession !== null) {
      if (this.state.suggestMode !== null) {
        this.dispatchLocal({ type: "close_suggest" });
      }
      return;
    }

    const items = await this.buildAtSuggestions(trigger.query);
    if (version !== this.suggestVersion) return;
    if (this.state.suggestMode === "at") {
      this.dispatchLocal({ type: "update_suggest", query: trigger.query, items });
    } else {
      this.dispatchLocal({ type: "open_suggest", mode: "at", query: trigger.query, items });
    }
  }

  private buildSlashSuggestions(query: string): readonly TuiSuggestItem[] {
    const q = query.trim().toLowerCase();
    if (this.state.herdrSession !== null) {
      return HERDR_SESSION_SLASH_COMMANDS.filter(
        (item) =>
          q.length === 0 || item.name.includes(q) || item.description.toLowerCase().includes(q),
      ).map((item) => ({
        id: `herdr-cmd-${item.name}`,
        label: `/${item.name}`,
        detail: item.description,
        kind: "slash" as const,
        insertText: `/${item.name}`,
      }));
    }
    const seen = new Set<string>();
    const out: TuiSuggestItem[] = [];

    for (const item of TUI_SLASH_COMMANDS) {
      seen.add(item.name);
      if (q.length === 0 || item.name.includes(q) || item.description.toLowerCase().includes(q)) {
        out.push({
          id: `tui-cmd-${item.name}`,
          label: `/${item.name}`,
          detail: item.description,
          kind: "slash",
          insertText: `/${item.name}`,
        });
      }
    }

    for (const cmd of this.host.listCommands() as readonly CommandMeta[]) {
      if (seen.has(cmd.name)) continue;
      if (q.length === 0 || cmd.name.toLowerCase().includes(q) || cmd.description.toLowerCase().includes(q)) {
        out.push({
          id: `host-cmd-${cmd.name}`,
          label: `/${cmd.name}`,
          detail: cmd.description,
          kind: "slash",
          insertText: `/${cmd.name}`,
        });
      }
    }
    return out.slice(0, 12);
  }

  private async buildAtSuggestions(query: string): Promise<readonly TuiSuggestItem[]> {
    const hasSep = query.includes("/") || query.includes("\\");
    if (hasSep) {
      const paths = await this.platform.listPathCompletions(query, 20);
      return paths.map((p, idx) => {
        const isDir = p.endsWith("/") || p.endsWith("\\");
        return {
          id: `path-${idx}`,
          label: path.basename(isDir ? p.slice(0, -1) : p) + (isDir ? path.sep : ""),
          detail: p,
          kind: "path",
          insertText: `@${p}`,
          filePath: p,
          isImage: !isDir && isImageExtension(p),
          isDirectory: isDir,
        };
      });
    }

    const [hostRecent, winRecent] = await Promise.all([
      this.host.listRecentFiles(query, 10, "cli").catch(() => []),
      this.platform.listWindowsRecentFiles(query, 10).catch(() => []),
    ]);

    const seen = new Set<string>();
    const out: TuiSuggestItem[] = [];

    for (const item of hostRecent) {
      const key = item.path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: `recent-${out.length}`,
        label: path.basename(item.path),
        detail: `会话近期 · ${item.path}`,
        kind: "recent",
        insertText: "",
        filePath: item.path,
        isImage: isImageExtension(item.path),
      });
    }

    for (const filePath of winRecent) {
      const key = filePath.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: `win-${out.length}`,
        label: path.basename(filePath),
        detail: `系统最近 · ${filePath}`,
        kind: "windows_recent",
        insertText: "",
        filePath,
        isImage: isImageExtension(filePath),
      });
    }

    return out.slice(0, 12);
  }

  private acceptCurrentSuggestion(): void {
    const item = this.state.suggestItems[this.state.suggestSelectedIndex];
    if (!item) return;

    const text = this.view.editor.plainText;
    const trigger = extractTriggerAtQuery(text, this.view.editor.cursorOffset);

    if (item.kind === "slash") {
      this.view.editor.setText(`${item.insertText} `);
      this.view.editor.gotoBufferEnd();
      this.dispatchLocal({ type: "close_suggest" });
      return;
    }

    if (item.isDirectory && item.filePath) {
      const nextText = `${text.slice(0, trigger.tokenStart)}@${item.filePath}${text.slice(trigger.tokenEnd)}`;
      this.view.editor.setText(nextText);
      this.view.editor.gotoBufferEnd();
      void this.handleEditorContentChange();
      return;
    }

    if (item.filePath) {
      const cleaned = `${text.slice(0, trigger.tokenStart)}${text.slice(trigger.tokenEnd)}`.trimStart();
      this.view.editor.setText(cleaned);
      this.view.editor.gotoBufferEnd();
      this.addFileAttachment(item.filePath);
      this.dispatchLocal({ type: "close_suggest" });
    }
  }

  private addFileAttachment(filePath: string): void {
    const isImg = isImageExtension(filePath);
    const label = path.basename(filePath);
    this.dispatchLocal({
      type: "add_attachment",
      item: {
        id: this.nextSeq("att"),
        label,
        kind: isImg ? "image" : "file",
        attachment: isImg
          ? { kind: "image_path", path: filePath }
          : { kind: "file", path: filePath },
      },
    });
  }

  private async handleEditorPaste(event: PasteEvent): Promise<void> {
    const text = new TextDecoder("utf-8").decode(event.bytes);
    if (text.trim().length === 0) {
      if (this.state.herdrSession !== null) return;
      event.preventDefault();
      await this.probeClipboardAttachments();
      return;
    }

    if (this.state.herdrSession === null) {
      const droppedPaths = await this.platform.extractDroppedPaths(text);
      if (droppedPaths.length > 0) {
        event.preventDefault();
        for (const filePath of droppedPaths) {
          this.addFileAttachment(filePath);
        }
        return;
      }
    }

    const fold = shouldFoldPaste(text);
    if (fold.shouldFold) {
      event.preventDefault();
      const id = this.nextSeq("paste");
      const token = `[粘贴 ${fold.lineCount} 行]`;
      this.dispatchLocal({
        type: "add_folded_paste",
        paste: { id, token, fullText: text, lineCount: fold.lineCount },
      });
      this.view.editor.insertText(token);
    }
  }

  private async probeClipboardAttachments(): Promise<void> {
    const clip = await this.platform.readClipboard();
    if (clip.error) {
      this.setTransientNote(clip.error, 3000);
      return;
    }
    if (clip.filePaths && clip.filePaths.length > 0) {
      for (const p of clip.filePaths) {
        this.addFileAttachment(p);
      }
      return;
    }
    if (clip.image) {
      const imgCount = this.state.attachments.filter((a) => a.kind === "image").length + 1;
      this.dispatchLocal({
        type: "add_attachment",
        item: {
          id: this.nextSeq("img"),
          label: `截图 ${imgCount}`,
          kind: "image",
          attachment: { kind: "image_data", image: clip.image },
        },
      });
    }
  }

  private async handleCtrlClickLink(displayText: string, rawUrl: string): Promise<void> {
    const validated = validateOpenableUrl(rawUrl);
    if (!validated.ok || !validated.normalizedUrl) {
      this.setTransientNote(`拒绝打开链接：${validated.reason ?? "不安全链接"}`, 3000);
      return;
    }

    const now = this.clock.now();
    const mismatch = hasLinkHostMismatch(displayText, validated.normalizedUrl);
    if (mismatch.mismatch) {
      const pending = this.state.pendingLinkConfirm;
      if (
        pending &&
        pending.targetUrl === validated.normalizedUrl &&
        now < pending.expiresAtMs
      ) {
        this.dispatchLocal({ type: "set_link_confirm", confirm: null });
      } else {
        this.dispatchLocal({
          type: "set_link_confirm",
          confirm: {
            displayHost: mismatch.displayHost ?? displayText,
            targetUrl: validated.normalizedUrl,
            expiresAtMs: now + TUI_LAYOUT.linkConfirmWindowMs,
          },
        });
        return;
      }
    }

    const ok = await this.platform.openUrl(validated.normalizedUrl);
    if (!ok) {
      this.setTransientNote("无法调用系统浏览器打开链接", 2500);
    }
  }

  private handleClickFooterAlert(): void {
    if (this.state.pendingApprovals.length > 0) {
      if (this.state.herdrSession) {
        this.herdrController.exitSession();
      }
      this.dispatchLocal({ type: "set_focus", layer: "approval" });
      return;
    }
    if (this.state.mcpAlertCount > 0 || this.state.mcpAuthPrompt !== null) {
      void this.openOverlay("mcp");
      return;
    }
    if (this.state.browserAuthUrl !== null) {
      this.dispatchLocal({ type: "set_alerts", browserAuthUrl: null });
      void this.host.runCommand("browser", "open", { channel: "cli" }).catch(() => undefined);
      return;
    }
    if (this.state.herdrBlockedCount > 0) {
      void this.openOverlay("herdr");
      return;
    }
    if (this.state.schedulerBrokenCount > 0) {
      void this.openOverlay("scheduler");
    }
  }

  async openOverlay(kind: TuiOverlayKind): Promise<void> {
    this.dispatchLocal({ type: "open_overlay", kind });
    await this.refreshOverlayData(kind);
  }

  private async refreshOverlayData(kind: TuiOverlayKind): Promise<void> {
    if (this.disposed || this.state.overlay?.kind !== kind) return;
    try {
      switch (kind) {
        case "plugins":
          this.state = { ...this.state, plugins: this.host.listPlugins() };
          this.renderNow();
          break;

        case "mind": {
          const mind = this.ports.getMind();
          const mindOverview = mind ? await mind.getOverview() : null;
          this.dispatchLocal({ type: "patch_overlay", patch: { mindOverview } });
          break;
        }

        case "mcp": {
          const mcp = this.ports.getMcp();
          const mcpServers = mcp ? mcp.listServers() : [];
          this.dispatchLocal({
            type: "patch_overlay",
            patch: { mcpServers, mcpAuthPrompt: this.state.mcpAuthPrompt },
          });
          break;
        }

        case "herdr": {
          this.herdrController.refreshOverlay();
          break;
        }

        case "scheduler": {
          const scheduler = this.ports.getScheduler();
          if (!scheduler) {
            this.dispatchLocal({
              type: "patch_overlay",
              patch: { schedulerRules: [], schedulerRuns: [] },
            });
            return;
          }
          const [schedulerRules, schedulerRuns] = await Promise.all([
            scheduler.listRules(),
            scheduler.listRunHistory(10),
          ]);
          this.dispatchLocal({
            type: "patch_overlay",
            patch: { schedulerRules, schedulerRuns },
          });
          break;
        }
      }
    } catch (error) {
      this.dispatchLocal({
        type: "patch_overlay",
        patch: { statusLine: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  private handleOverlayEscape(): void {
    const ov = this.state.overlay;
    if (!ov) return;
    if (ov.kind === "scheduler" && ov.schedulerDetailRule) {
      this.dispatchLocal({ type: "patch_overlay", patch: { schedulerDetailRule: null } });
      return;
    }
    this.dispatchLocal({ type: "close_overlay" });
  }

  private moveOverlaySelection(delta: number): void {
    const ov = this.state.overlay;
    if (!ov) return;
    let count = 0;
    if (ov.kind === "plugins") count = this.state.plugins.length;
    else if (ov.kind === "mind") count = 4;
    else if (ov.kind === "mcp") count = ov.mcpServers.length;
    else if (ov.kind === "herdr") count = ov.herdrOverview?.terminals.length ?? 0;
    else if (ov.kind === "scheduler") count = ov.schedulerRules.length;
    if (count === 0) return;

    const next = (ov.selectedIndex + delta + count) % count;
    this.dispatchLocal({ type: "patch_overlay", patch: { selectedIndex: next, statusLine: null } });
  }

  private async handleOverlayAction(action: string): Promise<void> {
    const ov = this.state.overlay;
    if (!ov) return;

    try {
      switch (ov.kind) {
        case "plugins": {
          const plugin = this.state.plugins[ov.selectedIndex];
          const control = this.ports.getPluginControl();
          if (action === "space" && plugin) {
            const nextEnabled = !plugin.enabled;
            if (control) {
              await control.setPluginEnabled(plugin.name, nextEnabled);
            } else {
              await this.host.setPluginEnabled(plugin.name, nextEnabled, { channel: "cli" });
            }
            this.state = { ...this.state, plugins: this.host.listPlugins() };
            this.dispatchLocal({
              type: "patch_overlay",
              patch: { statusLine: `${plugin.name} 已${nextEnabled ? "启用" : "停用"}` },
            });
          } else if (action === "r" && control) {
            const msg = await control.reloadPlugins();
            this.state = { ...this.state, plugins: this.host.listPlugins() };
            this.dispatchLocal({ type: "patch_overlay", patch: { statusLine: msg } });
          }
          break;
        }

        case "mind": {
          const mind = this.ports.getMind();
          if (!mind || !ov.mindOverview) return;
          if (action === "space") {
            const keys = [
              "injectSoul",
              "injectMemory",
              "autoDaydream",
              "indexExternalSessions",
            ] as const;
            const key = keys[ov.selectedIndex];
            if (!key) return;
            const current = ov.mindOverview[key];
            const nextOverview = await mind.setToggle(key, !current);
            this.dispatchLocal({
              type: "patch_overlay",
              patch: { mindOverview: nextOverview, statusLine: `已切换 ${key}` },
            });
          }
          break;
        }

        case "mcp": {
          const mcp = this.ports.getMcp();
          const server = ov.mcpServers[ov.selectedIndex];
          if (!mcp || !server) return;
          if (action === "l") {
            this.dispatchLocal({
              type: "patch_overlay",
              patch: { statusLine: `正在发起 ${server.id} 登录授权…` },
            });
            await mcp.login(server.id);
          } else if (action === "o") {
            await mcp.logout(server.id);
          } else if (action === "r") {
            await mcp.reconnect(server.id);
          } else if (action === "space") {
            const shouldConnect = server.status === "disabled" || server.status === "disconnected";
            await mcp.setConnected(server.id, shouldConnect);
          }
          this.refreshMcpAlerts();
          await this.refreshOverlayData("mcp");
          break;
        }

        case "herdr": {
          await this.herdrController.handleOverlayAction(action);
          break;
        }

        case "scheduler": {
          const scheduler = this.ports.getScheduler();
          if (!scheduler) return;
          if (action === "r") {
            const rules = await scheduler.reloadFromDisk();
            this.dispatchLocal({
              type: "patch_overlay",
              patch: { schedulerRules: rules, statusLine: "已从磁盘重载规则" },
            });
            return;
          }
          const target = ov.schedulerDetailRule ?? ov.schedulerRules[ov.selectedIndex];
          if (!target) return;
          if (action === "enter" && !ov.schedulerDetailRule) {
            const detail = await scheduler.getRule(target.id);
            this.dispatchLocal({
              type: "patch_overlay",
              patch: { schedulerDetailRule: detail ?? target },
            });
          } else if (action === "d") {
            this.dispatchLocal({
              type: "patch_overlay",
              patch: { inputMode: "scheduler_delete_confirm", inputText: target.id },
            });
          }
          break;
        }
      }
    } catch (error) {
      this.dispatchLocal({
        type: "patch_overlay",
        patch: { statusLine: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  private async submitOverlayInput(): Promise<void> {
    const ov = this.state.overlay;
    if (!ov || !ov.inputMode) return;
    const mode = ov.inputMode;
    const text = ov.inputText.trim();
    this.dispatchLocal({ type: "patch_overlay", patch: { inputMode: null, inputText: "" } });

    try {
      if (mode === "scheduler_delete_confirm") {
        const scheduler = this.ports.getScheduler();
        if (!scheduler || text.length === 0) return;
        await scheduler.deleteRule(text);
        this.dispatchLocal({
          type: "patch_overlay",
          patch: { schedulerDetailRule: null, statusLine: "规则已删除" },
        });
        await this.refreshOverlayData("scheduler");
      }
    } catch (error) {
      this.dispatchLocal({
        type: "patch_overlay",
        patch: { statusLine: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  private setTransientNote(text: string, durationMs: number): void {
    const untilMs = this.clock.now() + durationMs;
    this.dispatchLocal({ type: "set_transient_note", text, untilMs });
    this.clock.setTimeout(() => {
      if (!this.disposed && this.state.transientFooterUntilMs === untilMs) {
        this.dispatchLocal({ type: "set_transient_note", text: null, untilMs: null });
      }
    }, durationMs + 20);
  }

  private async requestExit(): Promise<void> {
    await this.dispose();
    if (this.onExit) {
      await this.onExit();
    }
  }
}
