import type {
  HerdrBlockedPromptSnapshot,
  HerdrOverviewSnapshot,
  HerdrTerminalItem,
  TuiClock,
  TuiPortRegistry,
} from "../ports/types.ts";
import {
  buildHerdrClipboardFilename,
  canRenderFullHerdrBlockedPrompt,
  computeHerdrBlockedViewport,
  formatHerdrCompactName,
  formatHerdrMessageWithUploadedPaths,
  getHerdrQueueKey,
  HERDR_CHAT_MAX_LIMIT,
  HERDR_CHAT_PAGE_SIZE,
  isHerdrSessionWorking,
  selectVisibleHerdrOverlayTerminals,
  sortHerdrTerminals,
  wrapHerdrBlockedPromptLines,
} from "../state/herdr-session.ts";
import type {
  HerdrBlockedReplyTarget,
  HerdrQueuedMessage,
  HerdrSessionAction,
} from "../state/herdr-session.ts";
import { sanitizeSingleLine } from "../state/sanitize.ts";
import type { TuiLocalAction, TuiPendingAttachment, TuiState } from "../state/types.ts";

export const HERDR_COMPENSATION_POLL_MS = 1_200;
export const HERDR_POST_ACTION_POLL_WINDOW_MS = 20_000;
export const HERDR_POST_SETTLE_TAIL_WINDOW_MS = 4_000;

export interface HerdrSessionControllerDeps {
  readonly ports: TuiPortRegistry;
  readonly getState: () => TuiState;
  readonly dispatchLocal: (action: TuiLocalAction) => void;
  readonly setTransientNote: (text: string, durationMs: number) => void;
  readonly nextSeq: (prefix: string) => string;
  readonly getEditorText: () => string;
  readonly setEditorText: (text: string, gotoEnd?: boolean) => void;
  readonly clearEditor: () => void;
  readonly getViewportSize: () => { readonly width: number; readonly height: number };
  readonly isBlockedCardVisible: (expected?: {
    readonly address: string;
    readonly terminalInstanceId: string;
    readonly turn: number;
    readonly screenFingerprint: string;
  }) => boolean;
  readonly isDisposed: () => boolean;
  readonly clock?: Pick<TuiClock, "now" | "setTimeout">;
  readonly pollIntervalMs?: number;
}

export class HerdrSessionController {
  private readonly deps: HerdrSessionControllerDeps;
  private readonly pollIntervalMs: number;
  private sessionVersion = 0;
  private refreshSeq = 0;
  private readonly inFlightQueueKeys = new Set<string>();
  private readonly inFlightMessageIds = new Map<string, string>();
  private readonly inFlightUploadingMessageIds = new Set<string>();
  private readonly cancelledUploadMessageIds = new Set<string>();
  private readonly pausedQueueKeys = new Set<string>();
  private stopPollTimer: (() => void) | null = null;
  private pollUntilMs = 0;
  private pollWaitingForReply = false;
  private pollBaselineMessageCount = 0;
  private pollBaselineLastMessageId: string | null = null;
  private pollBaselineLastMessageText = "";
  private pollObservedReplySignature: string | null = null;
  private pollInFlightVersion: number | null = null;

  constructor(deps: HerdrSessionControllerDeps) {
    this.deps = deps;
    this.pollIntervalMs = Math.max(200, deps.pollIntervalMs ?? HERDR_COMPENSATION_POLL_MS);
  }

  getSessionVersion(): number {
    return this.sessionVersion;
  }

  dispose(): void {
    this.stopCompensationPolling();
  }

  private nowMs(): number {
    return this.deps.clock ? this.deps.clock.now() : Date.now();
  }

  private scheduleTimer(fn: () => void, ms: number): () => void {
    if (this.deps.clock) {
      return this.deps.clock.setTimeout(fn, ms);
    }
    const timer = setTimeout(fn, ms);
    const unrefFn: unknown = Reflect.get(timer, "unref");
    if (typeof unrefFn === "function") {
      Reflect.apply(unrefFn, timer, []);
    }
    return () => {
      clearTimeout(timer);
    };
  }

  private stopCompensationPolling(): void {
    if (this.stopPollTimer !== null) {
      this.stopPollTimer();
      this.stopPollTimer = null;
    }
    this.pollUntilMs = 0;
    this.pollWaitingForReply = false;
    this.pollObservedReplySignature = null;
  }

  private shouldKeepCompensationPolling(): boolean {
    if (this.deps.isDisposed()) return false;
    const session = this.deps.getState().herdrSession;
    if (!session || session.exited) return false;
    if (isHerdrSessionWorking(session)) return true;
    return this.nowMs() < this.pollUntilMs;
  }

  private armPostActionPolling(windowMs: number, waitForReply: boolean): void {
    const session = this.deps.getState().herdrSession;
    if (!session || session.exited || this.deps.isDisposed()) return;
    if (waitForReply) {
      const last = session.messages[session.messages.length - 1];
      this.pollBaselineMessageCount = session.messages.length;
      this.pollBaselineLastMessageId = last?.id ?? null;
      this.pollBaselineLastMessageText = last?.text ?? "";
      this.pollWaitingForReply = true;
      this.pollObservedReplySignature = null;
    }
    this.pollUntilMs = Math.max(this.pollUntilMs, this.nowMs() + windowMs);
    this.ensureCompensationPolling();
  }

  private getSettledReplySignature(): string | null {
    if (!this.pollWaitingForReply) return null;
    const session = this.deps.getState().herdrSession;
    if (!session || session.exited || isHerdrSessionWorking(session)) return null;
    if (session.optimisticMessages.length > 0) return null;
    const last = session.messages[session.messages.length - 1];
    if (!last || last.role !== "assistant" || last.text.trim().length === 0) return null;
    const changed =
      session.messages.length > this.pollBaselineMessageCount ||
      last.id !== this.pollBaselineLastMessageId ||
      last.text !== this.pollBaselineLastMessageText;
    if (!changed) return null;
    return `${session.messages.length}:${last.id}:${last.text}`;
  }

  private ensureCompensationPolling(): void {
    if (!this.shouldKeepCompensationPolling()) {
      this.stopCompensationPolling();
      return;
    }
    if (this.stopPollTimer !== null) {
      return;
    }
    const scheduledVersion = this.sessionVersion;
    this.stopPollTimer = this.scheduleTimer(() => {
      this.stopPollTimer = null;
      void this.runCompensationPollTick(scheduledVersion);
    }, this.pollIntervalMs);
  }

  private async runCompensationPollTick(scheduledVersion: number): Promise<void> {
    if (scheduledVersion !== this.sessionVersion) {
      return;
    }
    if (!this.shouldKeepCompensationPolling()) {
      this.stopCompensationPolling();
      return;
    }
    if (this.pollInFlightVersion !== scheduledVersion) {
      this.pollInFlightVersion = scheduledVersion;
      try {
        await this.refreshActiveSession(scheduledVersion, true);
      } finally {
        if (this.pollInFlightVersion === scheduledVersion) {
          this.pollInFlightVersion = null;
        }
      }
    }
    if (scheduledVersion !== this.sessionVersion) {
      return;
    }
    const replySig = this.getSettledReplySignature();
    if (replySig !== null) {
      if (this.pollObservedReplySignature === replySig) {
        this.pollWaitingForReply = false;
        this.pollObservedReplySignature = null;
        this.pollUntilMs = 0;
      } else {
        this.pollObservedReplySignature = replySig;
        this.pollUntilMs = Math.min(this.pollUntilMs, this.nowMs() + this.pollIntervalMs * 2);
      }
    } else {
      this.pollObservedReplySignature = null;
    }
    this.ensureCompensationPolling();
  }

  private dispatchHerdr(action: HerdrSessionAction): void {
    this.deps.dispatchLocal({
      type: "herdr_session",
      action,
      composerEmpty: this.deps.getEditorText().length === 0,
    });
  }

  private getSortedOverview(): HerdrOverviewSnapshot | null {
    const herdr = this.deps.ports.getHerdr();
    if (!herdr) return null;
    const raw = herdr.getOverview();
    return {
      ...raw,
      terminals: sortHerdrTerminals(raw.terminals),
    };
  }

  refreshOverlay(): void {
    const state = this.deps.getState();
    if (this.deps.isDisposed() || state.overlay?.kind !== "herdr") return;
    const prevSelectedAddr =
      state.overlay.herdrOverview?.terminals[state.overlay.selectedIndex]?.address ??
      state.herdrSession?.address;
    const rawOverview = this.getSortedOverview();
    const herdrOverview = rawOverview
      ? { ...rawOverview, terminals: selectVisibleHerdrOverlayTerminals(rawOverview) }
      : null;
    let nextIndex = 0;
    if (herdrOverview && herdrOverview.terminals.length > 0 && prevSelectedAddr) {
      const found = herdrOverview.terminals.findIndex((t) => t.address === prevSelectedAddr);
      nextIndex =
        found >= 0 ? found : Math.min(state.overlay.selectedIndex, herdrOverview.terminals.length - 1);
    }
    this.deps.dispatchLocal({
      type: "patch_overlay",
      patch: { herdrOverview, selectedIndex: nextIndex },
    });
  }

  async handleOverlayAction(action: string): Promise<void> {
    const state = this.deps.getState();
    const ov = state.overlay;
    if (!ov || ov.kind !== "herdr") return;
    const herdr = this.deps.ports.getHerdr();
    if (!herdr) return;

    if (action === "r") {
      const ok = await herdr.reconnect();
      this.deps.dispatchLocal({
        type: "patch_overlay",
        patch: { statusLine: ok ? "调度核心已重新连接" : "未检测到运行中的调度核心" },
      });
      this.refreshOverlay();
      return;
    }

    const term = ov.herdrOverview?.terminals[ov.selectedIndex];
    if (!term) return;

    if (action === "enter") {
      await this.enterSession(term);
      return;
    }

    if (action === "g") {
      const safeName = formatHerdrCompactName(term.name) || sanitizeSingleLine(term.address, 48);
      const res = await herdr.focus(term.address);
      this.deps.dispatchLocal({
        type: "patch_overlay",
        patch: {
          statusLine: res.focused
            ? `已切桌面焦点到 ${safeName}`
            : sanitizeSingleLine(res.reason ?? "无法切换焦点", 120),
        },
      });
      return;
    }

    if (action === "d") {
      const safeName = formatHerdrCompactName(term.name) || sanitizeSingleLine(term.address, 48);
      await herdr.close(term.address);
      const curSession = this.deps.getState().herdrSession;
      if (curSession && curSession.queueKey === getHerdrQueueKey(term)) {
        this.exitSession();
      }
      this.deps.dispatchLocal({
        type: "patch_overlay",
        patch: { statusLine: `已关闭 ${safeName}` },
      });
      this.refreshOverlay();
    }
  }

  async enterSession(terminal: HerdrTerminalItem): Promise<void> {
    const state = this.deps.getState();
    const enteringFromMain = state.herdrSession === null;
    const savedHistoryEntry =
      state.inputHistoryCursor >= 0 ? state.inputHistory[state.inputHistoryCursor] : undefined;
    const savedMainComposer = enteringFromMain
      ? {
          text: this.deps.getEditorText(),
          attachments: [...state.attachments],
          foldedPastes: [...state.foldedPastes],
          inputHistoryCursor: state.inputHistoryCursor,
          inputHistoryStash: state.inputHistoryStash,
          ...(savedHistoryEntry !== undefined ? { inputHistoryEntry: savedHistoryEntry } : {}),
        }
      : undefined;

    this.stopCompensationPolling();
    this.sessionVersion += 1;
    this.refreshSeq += 1;
    const version = this.sessionVersion;

    this.deps.dispatchLocal({ type: "close_overlay" });
    this.deps.dispatchLocal({ type: "close_suggest" });
    this.deps.clearEditor();
    this.deps.dispatchLocal({ type: "clear_folded_pastes" });
    this.deps.dispatchLocal({ type: "clear_attachments" });
    this.dispatchHerdr({
      type: "enter_session",
      terminal,
      ...(savedMainComposer ? { savedMainComposer } : {}),
    });

    await this.refreshActiveSession(version, false);
    this.ensureCompensationPolling();
  }

  exitSession(): void {
    const state = this.deps.getState();
    if (!state.herdrSession) return;
    const saved = state.savedMainComposer;
    this.stopCompensationPolling();
    this.sessionVersion += 1;
    this.refreshSeq += 1;
    this.deps.dispatchLocal({ type: "close_suggest" });
    this.dispatchHerdr({ type: "exit_session" });
    if (saved) {
      this.deps.setEditorText(saved.text, true);
    } else {
      this.deps.clearEditor();
    }
  }

  toggleBlockedFocus(): void {
    const state = this.deps.getState();
    const session = state.herdrSession;
    if (!session || !session.blockedPrompt?.blocked) return;
    const leavingCard = state.focusLayer === "herdr_blocked";
    this.dispatchHerdr({
      type: "set_manually_blurred_blocked",
      fingerprint: leavingCard ? session.blockedPrompt.screenFingerprint : null,
    });
    this.deps.dispatchLocal({
      type: "set_focus",
      layer: leavingCard ? "composer" : "herdr_blocked",
    });
  }

  handlePluginSignal(): void {
    const state = this.deps.getState();
    if (this.deps.isDisposed()) return;
    if (state.overlay?.kind === "herdr") {
      this.refreshOverlay();
    }

    const overview = this.getSortedOverview();
    if (!overview) return;

    const session = this.deps.getState().herdrSession;
    if (session) {
      const prevStatus = session.status;
      const prevTurn = session.turn;
      const matched =
        overview.terminals.find(
          (t) =>
            t.address === session.address &&
            (!session.terminalInstanceId ||
              !t.terminalInstanceId ||
              t.terminalInstanceId === session.terminalInstanceId),
        ) ?? null;
      this.dispatchHerdr({ type: "sync_terminal", terminal: matched });
      if (matched) {
        const leftWorking = prevStatus === "working" && matched.status !== "working";
        const turnAdvanced = matched.turn > prevTurn;
        if (leftWorking || turnAdvanced) {
          this.armPostActionPolling(HERDR_POST_SETTLE_TAIL_WINDOW_MS, false);
        } else {
          this.ensureCompensationPolling();
        }
        void this.refreshActiveSession(this.sessionVersion, true);
      } else {
        this.stopCompensationPolling();
      }
    }

    const queues = this.deps.getState().herdrQueues;
    for (const [queueKey, items] of Object.entries(queues)) {
      if (items.length === 0) {
        this.pausedQueueKeys.delete(queueKey);
        continue;
      }
      const term = overview.terminals.find((t) => getHerdrQueueKey(t) === queueKey);
      if (!term) {
        this.pausedQueueKeys.add(queueKey);
        continue;
      }
      if (term.status === "working") {
        this.pausedQueueKeys.delete(queueKey);
        continue;
      }
      if (
        term.state === "live" &&
        term.status !== "blocked" &&
        !this.pausedQueueKeys.has(queueKey)
      ) {
        void this.tryDrainQueue(queueKey);
      }
    }
  }

  async refreshActiveSession(
    expectedVersion = this.sessionVersion,
    silent = false,
  ): Promise<void> {
    const herdr = this.deps.ports.getHerdr();
    const session = this.deps.getState().herdrSession;
    if (!herdr || !session || this.deps.isDisposed()) return;
    if (expectedVersion !== this.sessionVersion) return;

    const overview = this.getSortedOverview();
    if (overview) {
      const prevStatus = session.status;
      const prevTurn = session.turn;
      const matched =
        overview.terminals.find(
          (t) =>
            t.address === session.address &&
            (!session.terminalInstanceId ||
              !t.terminalInstanceId ||
              t.terminalInstanceId === session.terminalInstanceId),
        ) ?? null;
      this.dispatchHerdr({ type: "sync_terminal", terminal: matched });
      if (!matched) {
        this.stopCompensationPolling();
        return;
      }
      const leftWorking = prevStatus === "working" && matched.status !== "working";
      const turnAdvanced = matched.turn > prevTurn;
      if (leftWorking || turnAdvanced) {
        this.armPostActionPolling(HERDR_POST_SETTLE_TAIL_WINDOW_MS, false);
      }
    }

    const latestSession = this.deps.getState().herdrSession;
    if (!latestSession || latestSession.queueKey !== session.queueKey || latestSession.exited) {
      return;
    }
    const targetAddress = latestSession.address;
    const targetQueueKey = latestSession.queueKey;
    const isBlocked = latestSession.status === "blocked";
    const tailLimit =
      latestSession.oldestIndex !== null
        ? HERDR_CHAT_PAGE_SIZE
        : Math.min(HERDR_CHAT_MAX_LIMIT, Math.max(HERDR_CHAT_PAGE_SIZE, latestSession.loadedLimit));

    const reqSeq = ++this.refreshSeq;

    if (!silent) {
      this.dispatchHerdr({ type: "set_loading", loading: true });
    }

    try {
      const [page, blockedPrompt] = await Promise.all([
        herdr.readChat(targetAddress, { limit: tailLimit }),
        isBlocked
          ? herdr.readBlockedPrompt(targetAddress).catch(() => null)
          : Promise.resolve(null),
      ]);
      const cur = this.deps.getState().herdrSession;
      if (
        this.deps.isDisposed() ||
        expectedVersion !== this.sessionVersion ||
        reqSeq !== this.refreshSeq ||
        !cur ||
        cur.queueKey !== targetQueueKey ||
        cur.exited
      ) {
        return;
      }

      const prevTarget = cur.blockedReplyTarget;
      this.dispatchHerdr({
        type: "apply_chat_refresh",
        page,
        blockedPrompt: cur.status === "blocked" ? blockedPrompt : null,
        loadedLimit: tailLimit,
      });

      const afterSession = this.deps.getState().herdrSession;
      if (prevTarget !== null && afterSession?.blockedReplyTarget === null) {
        this.deps.setTransientNote("弹窗内容已变化，请重新查看后再回复", 3000);
      }
    } catch (error) {
      const cur = this.deps.getState().herdrSession;
      if (
        this.deps.isDisposed() ||
        expectedVersion !== this.sessionVersion ||
        reqSeq !== this.refreshSeq ||
        !cur ||
        cur.queueKey !== targetQueueKey
      ) {
        return;
      }
      this.dispatchHerdr({
        type: "set_error",
        errorLine: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async loadOlderMessages(): Promise<void> {
    const herdr = this.deps.ports.getHerdr();
    const session = this.deps.getState().herdrSession;
    if (
      !herdr ||
      !session ||
      session.loading ||
      session.loadingOlder ||
      !session.chatAvailable ||
      !session.hasMore
    ) {
      return;
    }

    const version = this.sessionVersion;
    const targetAddress = session.address;
    const targetQueueKey = session.queueKey;
    const expectedOldestIndex = session.oldestIndex;
    const expectedFileGeneration = session.transcriptFileGeneration;
    this.dispatchHerdr({ type: "set_loading", loading: false, loadingOlder: true });

    try {
      const useCursor = expectedOldestIndex !== null && expectedOldestIndex > 0;
      const nextLimit = useCursor
        ? HERDR_CHAT_PAGE_SIZE
        : Math.min(HERDR_CHAT_MAX_LIMIT, session.loadedLimit + HERDR_CHAT_PAGE_SIZE);
      const page = await herdr.readChat(
        targetAddress,
        useCursor
          ? {
              limit: HERDR_CHAT_PAGE_SIZE,
              beforeIndex: expectedOldestIndex,
              ...(expectedFileGeneration ? { expectedFileGeneration } : {}),
            }
          : {
              limit: nextLimit,
              ...(expectedFileGeneration ? { expectedFileGeneration } : {}),
            },
      );
      const cur = this.deps.getState().herdrSession;
      if (
        this.deps.isDisposed() ||
        version !== this.sessionVersion ||
        !cur ||
        cur.queueKey !== targetQueueKey
      ) {
        return;
      }
      if (
        cur.oldestIndex !== expectedOldestIndex ||
        cur.transcriptFileGeneration !== expectedFileGeneration
      ) {
        this.dispatchHerdr({ type: "set_loading", loading: false, loadingOlder: false });
        return;
      }
      if (page.generationChanged) {
        this.refreshSeq += 1;
      }
      this.dispatchHerdr({
        type: "apply_older_page",
        page,
        loadedLimit: page.generationChanged
          ? HERDR_CHAT_PAGE_SIZE
          : useCursor
            ? cur.loadedLimit + page.messages.length
            : nextLimit,
      });
    } catch (error) {
      const cur = this.deps.getState().herdrSession;
      if (
        this.deps.isDisposed() ||
        version !== this.sessionVersion ||
        !cur ||
        cur.queueKey !== targetQueueKey
      ) {
        return;
      }
      this.dispatchHerdr({
        type: "set_error",
        errorLine: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async focusCurrentWindow(): Promise<void> {
    const herdr = this.deps.ports.getHerdr();
    const session = this.deps.getState().herdrSession;
    if (!herdr || !session) return;
    try {
      const res = await herdr.focus(session.address);
      this.deps.setTransientNote(
        res.focused ? `已切焦点到 ${session.name}` : (res.reason ?? "无法切换桌面焦点"),
        2500,
      );
    } catch (error) {
      this.deps.setTransientNote(
        error instanceof Error ? error.message : String(error),
        3000,
      );
    }
  }

  private checkBlockedCardActionable(
    prompt: HerdrBlockedPromptSnapshot | null,
    expectedTarget?: HerdrBlockedReplyTarget,
    replyDraftText?: string,
  ): { readonly ok: true; readonly prompt: HerdrBlockedPromptSnapshot } | { readonly ok: false; readonly reason: string } {
    const session = this.deps.getState().herdrSession;
    if (!session || session.exited || !prompt || !prompt.blocked) {
      return { ok: false, reason: "当前确认弹窗已失效" };
    }
    if (expectedTarget) {
      if (
        prompt.address !== expectedTarget.address ||
        prompt.terminalInstanceId !== expectedTarget.terminalInstanceId ||
        prompt.turn !== expectedTarget.turn ||
        prompt.foregroundPid !== expectedTarget.foregroundPid ||
        prompt.foregroundProgram !== expectedTarget.foregroundProgram ||
        prompt.screenFingerprint !== expectedTarget.screenFingerprint
      ) {
        return { ok: false, reason: "弹窗内容已变化，请重新查看后再回复" };
      }
    }
    if (!prompt.complete) {
      return { ok: false, reason: "当前屏幕快照不完整，请按 G 切回原窗口亲自确认" };
    }
    const cardMeta = {
      address: prompt.address,
      terminalInstanceId: prompt.terminalInstanceId,
      turn: prompt.turn,
      screenFingerprint: prompt.screenFingerprint,
    };
    if (!session.scrollPinnedBottom || !this.deps.isBlockedCardVisible(cardMeta)) {
      return { ok: false, reason: "确认卡未完整显示在当前视口内，请先按 Ctrl+End 回到底部或按 G 切原窗口" };
    }
    const vp = this.deps.getViewportSize();
    if (!canRenderFullHerdrBlockedPrompt(prompt.text, vp.width, vp.height)) {
      return { ok: false, reason: "窗口过小，提示未完整显示，请按 G 切回原窗口亲自确认" };
    }
    if (replyDraftText !== undefined && replyDraftText.length > 0) {
      const boxVp = computeHerdrBlockedViewport(vp.width, vp.height);
      const promptLines = wrapHerdrBlockedPromptLines(prompt.text, Math.max(12, boxVp.textCols)).length;
      const replyLines = wrapHerdrBlockedPromptLines(
        `回复弹窗: ${replyDraftText}█  Enter 发送  Esc 返回`,
        Math.max(12, boxVp.textCols),
      ).length;
      if (promptLines + Math.max(0, replyLines - 1) > boxVp.maxLines) {
        return { ok: false, reason: "回复内容过长导致确认原文超出视口，请按 G 切回原窗口亲自确认" };
      }
    }
    return { ok: true, prompt };
  }

  async handleBlockedQuickKey(key: string): Promise<void> {
    const herdr = this.deps.ports.getHerdr();
    const session = this.deps.getState().herdrSession;
    if (!herdr || !session) return;

    const check = this.checkBlockedCardActionable(session.blockedPrompt);
    if (!check.ok) {
      this.deps.setTransientNote(check.reason, 3000);
      return;
    }
    const prompt = check.prompt;
    const version = this.sessionVersion;

    try {
      await herdr.respondBlocked(session.address, {
        keys: [key, "Enter"],
        expectedScreenFingerprint: prompt.screenFingerprint,
        expectedTerminalInstanceId: prompt.terminalInstanceId,
        expectedTurn: prompt.turn,
        ...(prompt.foregroundPid !== undefined ? { expectedForegroundPid: prompt.foregroundPid } : {}),
        ...(prompt.foregroundProgram !== undefined
          ? { expectedForegroundProgram: prompt.foregroundProgram }
          : {}),
      });
      this.dispatchHerdr({
        type: "clear_blocked_prompt_if_matches",
        address: session.address,
        terminalInstanceId: prompt.terminalInstanceId,
        turn: prompt.turn,
        ...(prompt.foregroundPid !== undefined ? { foregroundPid: prompt.foregroundPid } : {}),
        ...(prompt.foregroundProgram !== undefined
          ? { foregroundProgram: prompt.foregroundProgram }
          : {}),
        screenFingerprint: prompt.screenFingerprint,
      });
      if (this.sessionVersion === version && this.deps.getState().herdrSession?.queueKey === session.queueKey) {
        this.deps.setTransientNote(`已向 ${session.name} 发送 ${key}`, 2000);
        this.armPostActionPolling(HERDR_POST_ACTION_POLL_WINDOW_MS, true);
        await this.refreshActiveSession(version, true);
      }
    } catch (error) {
      this.deps.setTransientNote(
        sanitizeSingleLine(error instanceof Error ? error.message : String(error), 140),
        3500,
      );
      if (this.sessionVersion === version && this.deps.getState().herdrSession?.queueKey === session.queueKey) {
        await this.refreshActiveSession(version, true);
      }
    }
  }

  enterBlockedReply(): void {
    const session = this.deps.getState().herdrSession;
    if (!session) return;

    const check = this.checkBlockedCardActionable(session.blockedPrompt);
    if (!check.ok) {
      this.deps.setTransientNote(check.reason, 3000);
      return;
    }
    const prompt = check.prompt;

    this.dispatchHerdr({
      type: "enter_blocked_reply",
      target: {
        address: session.address,
        terminalInstanceId: prompt.terminalInstanceId,
        turn: prompt.turn,
        ...(prompt.foregroundPid !== undefined ? { foregroundPid: prompt.foregroundPid } : {}),
        ...(prompt.foregroundProgram !== undefined
          ? { foregroundProgram: prompt.foregroundProgram }
          : {}),
        screenFingerprint: prompt.screenFingerprint,
        text: prompt.text,
      },
    });
  }

  async submitBlockedReply(): Promise<void> {
    const herdr = this.deps.ports.getHerdr();
    const session = this.deps.getState().herdrSession;
    const target = session?.blockedReplyTarget;
    const draft = session?.blockedReplyDraft.trim() ?? "";
    const curPrompt = session?.blockedPrompt ?? null;
    if (!herdr || !session || !target || draft.length === 0) {
      this.dispatchHerdr({ type: "cancel_blocked_reply" });
      return;
    }

    const check = this.checkBlockedCardActionable(curPrompt, target, draft);
    this.dispatchHerdr({ type: "cancel_blocked_reply" });
    if (!check.ok) {
      this.deps.setTransientNote(check.reason, 3000);
      return;
    }
    const version = this.sessionVersion;

    try {
      await herdr.respondBlocked(target.address, {
        text: draft,
        expectedScreenFingerprint: target.screenFingerprint,
        expectedTerminalInstanceId: target.terminalInstanceId,
        expectedTurn: target.turn,
        ...(target.foregroundPid !== undefined ? { expectedForegroundPid: target.foregroundPid } : {}),
        ...(target.foregroundProgram !== undefined
          ? { expectedForegroundProgram: target.foregroundProgram }
          : {}),
      });
      this.dispatchHerdr({
        type: "clear_blocked_prompt_if_matches",
        address: target.address,
        terminalInstanceId: target.terminalInstanceId,
        turn: target.turn,
        ...(target.foregroundPid !== undefined ? { foregroundPid: target.foregroundPid } : {}),
        ...(target.foregroundProgram !== undefined
          ? { foregroundProgram: target.foregroundProgram }
          : {}),
        screenFingerprint: target.screenFingerprint,
      });
      if (this.sessionVersion === version && this.deps.getState().herdrSession?.queueKey === session.queueKey) {
        this.deps.setTransientNote(`已向 ${session.name} 发送弹窗回复`, 2000);
        this.armPostActionPolling(HERDR_POST_ACTION_POLL_WINDOW_MS, true);
        await this.refreshActiveSession(version, true);
      }
    } catch (error) {
      this.deps.setTransientNote(
        sanitizeSingleLine(error instanceof Error ? error.message : String(error), 140),
        3500,
      );
      if (this.sessionVersion === version && this.deps.getState().herdrSession?.queueKey === session.queueKey) {
        await this.refreshActiveSession(version, true);
      }
    }
  }

  async handleSubmit(
    rawText: string,
    expandedText: string,
    attachments: readonly TuiPendingAttachment[],
    interrupt: boolean,
  ): Promise<void> {
    const state = this.deps.getState();
    const session = state.herdrSession;
    const herdr = this.deps.ports.getHerdr();
    if (!session || !herdr) return;
    if (expandedText.length === 0 && attachments.length === 0) return;

    if (session.exited) {
      this.deps.setTransientNote("该外部助手已退出，无法发送消息", 2500);
      return;
    }
    if (session.status === "blocked") {
      this.deps.setTransientNote("助手正等待确认，请先响应原位确认卡或按 G 切原窗口", 3000);
      return;
    }

    if (interrupt && this.inFlightQueueKeys.has(session.queueKey)) {
      this.deps.setTransientNote("当前消息正在投递中，请稍候再试", 2000);
      return;
    }

    const existingQueueLen = (state.herdrQueues[session.queueKey] ?? []).length;
    const foldedPastes = [...state.foldedPastes];
    const submittedAttachments = [...attachments];
    this.deps.clearEditor();
    this.deps.dispatchLocal({ type: "close_suggest" });
    this.deps.dispatchLocal({ type: "clear_folded_pastes" });
    this.deps.dispatchLocal({ type: "clear_attachments" });
    this.pausedQueueKeys.delete(session.queueKey);

    if (
      !interrupt &&
      (isHerdrSessionWorking(session) ||
        this.inFlightQueueKeys.has(session.queueKey) ||
        existingQueueLen > 0)
    ) {
      const queued: HerdrQueuedMessage = {
        id: this.deps.nextSeq("hq"),
        text: rawText.trim(),
        foldedPastes,
        ...(submittedAttachments.length > 0 ? { attachments: submittedAttachments } : {}),
      };
      this.dispatchHerdr({
        type: "enqueue_message",
        queueKey: session.queueKey,
        message: queued,
      });
      if (!isHerdrSessionWorking(session) && !this.inFlightQueueKeys.has(session.queueKey)) {
        void this.tryDrainQueue(session.queueKey);
      }
      return;
    }

    const ok = await this.runSerializedSend(session.queueKey, async () => {
      return await this.deliverToHerdr({
        address: session.address,
        queueKey: session.queueKey,
        ...(session.terminalInstanceId ? { terminalInstanceId: session.terminalInstanceId } : {}),
        expectedTurn: session.turn,
        text: expandedText,
        ...(submittedAttachments.length > 0 ? { attachments: submittedAttachments } : {}),
        interruptFirst: interrupt && isHerdrSessionWorking(session),
      });
    });

    if (!ok && !this.deps.isDisposed()) {
      const latestState = this.deps.getState();
      if (
        latestState.herdrSession?.queueKey === session.queueKey &&
        this.deps.getEditorText().length === 0 &&
        latestState.attachments.length === 0
      ) {
        for (const paste of foldedPastes) {
          this.deps.dispatchLocal({ type: "add_folded_paste", paste });
        }
        for (const att of submittedAttachments) {
          this.deps.dispatchLocal({ type: "add_attachment", item: att });
        }
        if (rawText.length > 0) {
          this.deps.setEditorText(rawText, true);
        }
      } else {
        this.pausedQueueKeys.add(session.queueKey);
        const preserved: HerdrQueuedMessage = {
          id: this.deps.nextSeq("hq"),
          text: rawText.trim(),
          foldedPastes,
          ...(submittedAttachments.length > 0 ? { attachments: submittedAttachments } : {}),
        };
        this.dispatchHerdr({
          type: "enqueue_message",
          queueKey: session.queueKey,
          message: preserved,
          prepend: true,
        });
      }
    }
  }

  private async runSerializedSend(
    queueKey: string,
    task: () => Promise<boolean>,
  ): Promise<boolean> {
    if (this.inFlightQueueKeys.has(queueKey)) {
      return false;
    }
    this.inFlightQueueKeys.add(queueKey);
    try {
      return await task();
    } finally {
      this.inFlightQueueKeys.delete(queueKey);
      if (!this.deps.isDisposed() && !this.pausedQueueKeys.has(queueKey)) {
        const remaining = this.deps.getState().herdrQueues[queueKey] ?? [];
        if (remaining.length > 0) {
          void this.tryDrainQueue(queueKey);
        }
      }
    }
  }

  private async deliverToHerdr(params: {
    readonly address: string;
    readonly queueKey: string;
    readonly terminalInstanceId?: string;
    readonly expectedTurn?: number;
    readonly text: string;
    readonly attachments?: readonly TuiPendingAttachment[];
    readonly interruptFirst: boolean;
    readonly shouldAbortBeforeSend?: () => boolean;
    readonly onUploadPhaseComplete?: () => void;
    readonly onDelivered?: () => void;
  }): Promise<boolean> {
    const herdr = this.deps.ports.getHerdr();
    if (!herdr) return false;

    const attachments = params.attachments ?? [];
    const attachmentLabels = attachments.map((item) => item.label);
    const trimmedText = params.text.trim();
    const optimisticId =
      this.deps.getState().herdrSession?.queueKey === params.queueKey &&
      (trimmedText.length > 0 || attachmentLabels.length > 0)
        ? this.deps.nextSeq("hopt")
        : null;
    if (optimisticId !== null) {
      this.dispatchHerdr({
        type: "append_optimistic_user",
        message: {
          id: optimisticId,
          text: trimmedText,
          ...(trimmedText.length > 0 && attachmentLabels.length === 0 ? { sentText: trimmedText } : {}),
          ...(attachmentLabels.length > 0 ? { attachmentLabels } : {}),
        },
      });
    }

    const rollbackOptimistic = (): void => {
      if (optimisticId !== null && this.deps.getState().herdrSession?.queueKey === params.queueKey) {
        this.dispatchHerdr({ type: "remove_optimistic_user", id: optimisticId });
      }
    };

    try {
      const uploadedPaths: string[] = [];
      if (attachments.length > 0) {
        if (!herdr.putFile) {
          throw new Error("当前 Herdr 端口不支持上传文件附件");
        }
        let clipboardIndex = 0;
        for (const item of attachments) {
          if (params.shouldAbortBeforeSend?.()) {
            rollbackOptimistic();
            return false;
          }
          const att = item.attachment;
          const input =
            att.kind === "image_data"
              ? {
                  kind: "bytes" as const,
                  filename: buildHerdrClipboardFilename(att.image.mediaType, ++clipboardIndex),
                  dataBase64: att.image.dataBase64,
                  ...(params.terminalInstanceId
                    ? { expectedTerminalInstanceId: params.terminalInstanceId }
                    : {}),
                }
              : {
                  kind: "path" as const,
                  localPath: att.path,
                  ...(params.terminalInstanceId
                    ? { expectedTerminalInstanceId: params.terminalInstanceId }
                    : {}),
                };
          const putRes = await herdr.putFile(params.address, input);
          uploadedPaths.push(putRes.path);
        }
      }

      if (params.shouldAbortBeforeSend?.()) {
        rollbackOptimistic();
        return false;
      }
      params.onUploadPhaseComplete?.();

      const finalText = formatHerdrMessageWithUploadedPaths(params.text, uploadedPaths);
      if (finalText.trim().length === 0) {
        rollbackOptimistic();
        return false;
      }
      if (optimisticId !== null && this.deps.getState().herdrSession?.queueKey === params.queueKey) {
        this.dispatchHerdr({
          type: "update_optimistic_user",
          id: optimisticId,
          sentText: finalText,
        });
      }

      if (params.interruptFirst) {
        try {
          await herdr.interrupt(
            params.address,
            undefined,
            {
              ...(params.terminalInstanceId
                ? { expectedTerminalInstanceId: params.terminalInstanceId }
                : {}),
              ...(params.expectedTurn !== undefined ? { expectedTurn: params.expectedTurn } : {}),
            },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("expected status \"working\"")) {
            throw err;
          }
        }
      }
      const res = await herdr.sendMessage(
        params.address,
        finalText,
        undefined,
        params.terminalInstanceId
          ? { expectedTerminalInstanceId: params.terminalInstanceId }
          : undefined,
      );
      if (res && !res.sent) {
        rollbackOptimistic();
        const reason = sanitizeSingleLine(res.reason ?? "消息未被外部助手接收", 140);
        if (this.deps.getState().herdrSession?.queueKey === params.queueKey) {
          this.dispatchHerdr({ type: "set_error", errorLine: reason });
        }
        this.deps.setTransientNote(reason, 3000);
        return false;
      }
      params.onDelivered?.();
      if (this.deps.getState().herdrSession?.queueKey === params.queueKey) {
        if (optimisticId === null) {
          this.dispatchHerdr({
            type: "append_optimistic_user",
            message: {
              id: this.deps.nextSeq("hopt"),
              text: trimmedText,
              sentText: finalText,
              ...(attachmentLabels.length > 0 ? { attachmentLabels } : {}),
            },
          });
        }
        this.armPostActionPolling(HERDR_POST_ACTION_POLL_WINDOW_MS, true);
        await this.refreshActiveSession(this.sessionVersion, true);
      }
      return true;
    } catch (error) {
      rollbackOptimistic();
      if (params.shouldAbortBeforeSend?.()) {
        return false;
      }
      const msg = sanitizeSingleLine(error instanceof Error ? error.message : String(error), 140);
      if (this.deps.getState().herdrSession?.queueKey === params.queueKey) {
        this.dispatchHerdr({ type: "set_error", errorLine: msg });
      }
      this.deps.setTransientNote(msg, 3000);
      return false;
    }
  }

  isUploadingQueuedHead(queueKey: string): boolean {
    const inFlightId = this.inFlightMessageIds.get(queueKey);
    return (
      inFlightId !== undefined &&
      this.inFlightUploadingMessageIds.has(inFlightId) &&
      !this.cancelledUploadMessageIds.has(inFlightId)
    );
  }

  async abortCurrentAndReturnQueue(): Promise<void> {
    const state = this.deps.getState();
    const session = state.herdrSession;
    const herdr = this.deps.ports.getHerdr();
    if (!session || !herdr) return;

    const queued = state.herdrQueues[session.queueKey] ?? [];
    const inFlightId = this.inFlightMessageIds.get(session.queueKey);
    const uploadingItem =
      inFlightId &&
      this.inFlightUploadingMessageIds.has(inFlightId) &&
      !this.cancelledUploadMessageIds.has(inFlightId)
        ? queued.find((item) => item.id === inFlightId)
        : undefined;

    if (uploadingItem) {
      this.cancelledUploadMessageIds.add(uploadingItem.id);
      this.inFlightUploadingMessageIds.delete(uploadingItem.id);
      this.dispatchHerdr({
        type: "remove_queued_by_id",
        queueKey: session.queueKey,
        id: uploadingItem.id,
      });
      const currentText = this.deps.getEditorText();
      const usedTokens = new Set<string>(state.foldedPastes.map((p) => p.token));
      let returnedText = uploadingItem.text;
      for (const paste of uploadingItem.foldedPastes) {
        let token = paste.token;
        if (usedTokens.has(token) || currentText.includes(token)) {
          let suffix = 2;
          const baseLabel = `[粘贴 ${paste.lineCount} 行`;
          let candidate = `${baseLabel} #${suffix}]`;
          while (
            usedTokens.has(candidate) ||
            returnedText.includes(candidate) ||
            currentText.includes(candidate)
          ) {
            suffix += 1;
            candidate = `${baseLabel} #${suffix}]`;
          }
          returnedText = returnedText.replace(token, () => candidate);
          token = candidate;
        }
        usedTokens.add(token);
        this.deps.dispatchLocal({
          type: "add_folded_paste",
          paste: { ...paste, token },
        });
      }
      for (const att of uploadingItem.attachments ?? []) {
        this.deps.dispatchLocal({ type: "add_attachment", item: att });
      }
      const combined =
        returnedText.length > 0 && currentText.length > 0
          ? `${returnedText}\n${currentText}`
          : returnedText.length > 0
            ? returnedText
            : currentText;
      if (combined.length > 0) {
        this.deps.setEditorText(combined, true);
      }
      if (!isHerdrSessionWorking(session)) {
        this.deps.setTransientNote("已撤回正在上传的消息", 2000);
        return;
      }
    } else {
      if (!isHerdrSessionWorking(session)) {
        return;
      }
      this.pausedQueueKeys.delete(session.queueKey);
    }

    try {
      await herdr.interrupt(
        session.address,
        undefined,
        {
          ...(session.terminalInstanceId
            ? { expectedTerminalInstanceId: session.terminalInstanceId }
            : {}),
          expectedTurn: session.turn,
        },
      );
      this.deps.setTransientNote(`已打断 ${session.name}`, 2000);
      await this.refreshActiveSession(this.sessionVersion, true);
      if (!uploadingItem) {
        void this.tryDrainQueue(session.queueKey);
      }
    } catch (error) {
      this.deps.setTransientNote(
        error instanceof Error ? error.message : String(error),
        3000,
      );
    }
  }

  popQueuedIntoEditor(): void {
    const state = this.deps.getState();
    const session = state.herdrSession;
    if (!session) return;
    if (this.deps.getEditorText().length > 0 || state.attachments.length > 0) {
      this.deps.setTransientNote("输入框非空，请先清空后再取回排队消息", 2000);
      return;
    }
    const queue = state.herdrQueues[session.queueKey] ?? [];
    if (queue.length === 0) return;
    const last = queue[queue.length - 1];
    if (!last) return;
    if (this.inFlightMessageIds.get(session.queueKey) === last.id) {
      this.deps.setTransientNote("该排队消息正在投递中，暂不可取回", 2000);
      return;
    }
    this.pausedQueueKeys.delete(session.queueKey);
    this.dispatchHerdr({ type: "pop_last_queued", queueKey: session.queueKey });
    for (const paste of last.foldedPastes) {
      this.deps.dispatchLocal({ type: "add_folded_paste", paste });
    }
    for (const att of last.attachments ?? []) {
      this.deps.dispatchLocal({ type: "add_attachment", item: att });
    }
    this.deps.setEditorText(last.text, true);
  }

  async tryDrainQueue(queueKey: string): Promise<void> {
    if (
      this.deps.isDisposed() ||
      this.inFlightQueueKeys.has(queueKey) ||
      this.pausedQueueKeys.has(queueKey)
    ) {
      return;
    }
    const queue = this.deps.getState().herdrQueues[queueKey] ?? [];
    if (queue.length === 0) return;

    const overview = this.getSortedOverview();
    const term = overview?.terminals.find((t) => getHerdrQueueKey(t) === queueKey);
    if (!term || term.state !== "live" || term.status === "working" || term.status === "blocked") {
      return;
    }

    await this.runSerializedSend(queueKey, async () => {
      const head = this.deps.getState().herdrQueues[queueKey]?.[0];
      if (!head) return false;
      this.inFlightMessageIds.set(queueKey, head.id);
      if (head.attachments && head.attachments.length > 0) {
        this.inFlightUploadingMessageIds.add(head.id);
      }
      try {
        let expanded = head.text;
        for (const paste of head.foldedPastes) {
          expanded = expanded.replace(paste.token, paste.fullText);
        }
        let delivered = false;
        const ok = await this.deliverToHerdr({
          address: term.address,
          queueKey,
          ...(term.terminalInstanceId ? { terminalInstanceId: term.terminalInstanceId } : {}),
          text: expanded,
          ...(head.attachments && head.attachments.length > 0 ? { attachments: head.attachments } : {}),
          interruptFirst: false,
          shouldAbortBeforeSend: () => this.cancelledUploadMessageIds.has(head.id),
          onUploadPhaseComplete: () => {
            this.inFlightUploadingMessageIds.delete(head.id);
          },
          onDelivered: () => {
            delivered = true;
            this.dispatchHerdr({ type: "remove_queued_by_id", queueKey, id: head.id });
          },
        });
        if (!ok && !delivered && !this.cancelledUploadMessageIds.has(head.id)) {
          this.pausedQueueKeys.add(queueKey);
        }
        return ok;
      } finally {
        this.inFlightUploadingMessageIds.delete(head.id);
        this.cancelledUploadMessageIds.delete(head.id);
        if (this.inFlightMessageIds.get(queueKey) === head.id) {
          this.inFlightMessageIds.delete(queueKey);
        }
      }
    });
  }
}
