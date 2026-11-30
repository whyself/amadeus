import path from "node:path";
import type { CliRenderer, KeyEvent, PasteEvent, Selection } from "@opentui/core";
import type {
  CommandMeta,
  HostEvent,
  HostSubscription,
  SessionHost,
  UserAttachment,
} from "../../host/types.ts";
import { getTuiTheme, isTuiThemeId, TUI_LAYOUT, TUI_MOTION, TUI_THEME_IDS } from "../design/tokens.ts";
import type { TuiThemeId } from "../design/tokens.ts";
import type {
  McpAuthPromptView,
  TuiClock,
  TuiHistoryStore,
  TuiPlatform,
  TuiPortRegistry,
  TuiPreferencesPatch,
  TuiPreferencesStore,
} from "../ports/types.ts";
import {
  isHerdrSessionWorking,
  selectVisibleHerdrOverlayTerminals,
} from "../state/herdr-session.ts";
import {
  createInitialTuiState,
  estimateCurrentContextTokens,
  hasRunningMindSync,
  hydrateHistoryIntoState,
  isHostBusy,
  reduceHostEvent,
  reduceLocalAction,
  shouldAutoAllowApproval,
} from "../state/reducer.ts";
import {
  buildApprovalMemoryKey,
  expandFoldedPastesLiteral,
  extractApprovalMemoryDirectory,
  extractTriggerAtQuery,
  findFoldedPasteAtBackspace,
  hasLinkHostMismatch,
  isImageExtension,
  looksLikeDroppedFilePathList,
  shouldFoldPaste,
  validateOpenableUrl,
} from "../state/sanitize.ts";
import type {
  TuiFoldedPaste,
  TuiOverlayKind,
  TuiPendingAttachment,
  TuiQueuedMessage,
  TuiState,
  TuiSuggestItem,
} from "../state/types.ts";
import { TuiMainView } from "../views/main-view.ts";
import { getModelWindowOverflowInfo } from "../views/panels/model-panel.ts";
import { arbitrateKeyPress } from "./arbiter.ts";
import { HerdrSessionController } from "./herdr-session-controller.ts";
import { MindDocController } from "./mind-doc.ts";

export interface TuiControllerConfig {
  readonly renderer: CliRenderer;
  readonly host: SessionHost;
  readonly ports: TuiPortRegistry;
  readonly platform: TuiPlatform;
  readonly clock: TuiClock;
  readonly preferencesStore: TuiPreferencesStore;
  readonly historyStore: TuiHistoryStore;
  readonly reducedMotion?: boolean;
  readonly initialThemeId?: TuiThemeId;
  readonly approverId?: string;
  readonly useNativeAnimationTick?: boolean;
  readonly onBeforeStartHost?: () => Promise<void> | void;
  readonly onPrepareExit?: () => Promise<void> | void;
  readonly onExit?: () => Promise<void> | void;
}

interface TuiSlashCommandSpec {
  readonly name: string;
  readonly description: string;
  readonly usage?: string;
  readonly overlay?: TuiOverlayKind;
  readonly group: "core" | "panel";
}

interface SlashArgOption {
  readonly value: string;
  readonly detail: string;
  readonly hasMoreArgs?: boolean;
}

const TUI_SLASH_COMMANDS: readonly TuiSlashCommandSpec[] = [
  { name: "help", description: "查看全部指令、子命令用法与快捷键速查", group: "core" },
  { name: "copy", description: "一键复制最近一条助手回复文本", group: "core" },
  {
    name: "theme",
    usage: "[paper|cobalt|obsidian]",
    description: "切换界面主题（无参轮换）",
    group: "core",
  },
  {
    name: "mode",
    usage: "[default|full_access]",
    description: "切换权限模式（无参轮换）",
    group: "core",
  },
  {
    name: "notify",
    usage: "[on|off|test]",
    description: "开关或测试定时与审批终端桌面通知（无参轮换）",
    group: "core",
  },
  { name: "compact", description: "手动压缩当前上下文", group: "core" },
  { name: "model", description: "切换模型档案与思考档位", overlay: "models", group: "panel" },
  { name: "effort", description: "切换当前模型的思考档位", overlay: "models", group: "panel" },
  { name: "plugins", description: "打开插件管理面板", overlay: "plugins", group: "panel" },
  { name: "mind", description: "打开长期记忆面板", overlay: "mind", group: "panel" },
  { name: "mcp", description: "打开外部工具连接器面板", overlay: "mcp", group: "panel" },
  { name: "herdr", description: "打开外部编程助手选择器", overlay: "herdr", group: "panel" },
  { name: "schedule", description: "打开定时任务面板", overlay: "scheduler", group: "panel" },
  { name: "exit", description: "退出 Amadeus TUI", group: "core" },
];

const HERDR_SESSION_SLASH_COMMANDS: readonly {
  readonly name: string;
  readonly description: string;
}[] = [
  { name: "herdr", description: "打开外部编程助手选择器" },
  { name: "focus", description: "切换桌面焦点到当前外部助手原窗口" },
  { name: "theme", description: "切换界面主题 (paper | cobalt | obsidian)" },
  { name: "exit", description: "退出 Amadeus TUI" },
];

const STATIC_SLASH_SUBCOMMANDS = new Map<string, readonly SlashArgOption[]>([
  [
    "theme",
    [
      { value: "paper", detail: "浅墨晨纸（浅色默认）" },
      { value: "cobalt", detail: "钴蓝夜幕（深色）" },
      { value: "obsidian", detail: "暖墨炭纸（深色）" },
    ],
  ],
  [
    "mode",
    [
      { value: "default", detail: "确认模式 (ask)" },
      { value: "full_access", detail: "全自动模式 (full access)" },
    ],
  ],
  [
    "notify",
    [
      { value: "on", detail: "开启终端响铃与桌面通知" },
      { value: "off", detail: "关闭终端响铃与桌面通知" },
      { value: "test", detail: "立即发送测试通知并诊断桌面弹窗状态" },
    ],
  ],
  [
    "mind",
    [
      { value: "status", detail: "查看人格与长期记忆概况" },
      { value: "sync", detail: "立即整理记忆并同步外部历史" },
      { value: "toggle", detail: "切换记忆开关 (soul|memory|daydream|external)", hasMoreArgs: true },
    ],
  ],
  [
    "mcp",
    [
      { value: "status", detail: "查看 MCP 服务连接状态" },
      { value: "login", detail: "发起指定服务登录授权", hasMoreArgs: true },
      { value: "logout", detail: "登出指定服务", hasMoreArgs: true },
      { value: "reconnect", detail: "重连指定服务", hasMoreArgs: true },
      { value: "enable", detail: "启用指定服务", hasMoreArgs: true },
      { value: "disable", detail: "停用指定服务", hasMoreArgs: true },
      { value: "tools", detail: "查看指定服务工具目录", hasMoreArgs: true },
    ],
  ],
  [
    "herdr",
    [
      { value: "status", detail: "查看 Herdr 调度核心状态" },
      { value: "list", detail: "列出外部编程助手终端" },
      { value: "focus", detail: "切换桌面焦点到指定助手", hasMoreArgs: true },
      { value: "close", detail: "关闭指定外部助手", hasMoreArgs: true },
      { value: "reconnect", detail: "重新连接调度核心" },
    ],
  ],
  [
    "schedule",
    [
      { value: "list", detail: "列出全部定时规则与触发器" },
      { value: "events", detail: "列出可订阅插件事件主题" },
      { value: "inspect", detail: "查看单条规则详情", hasMoreArgs: true },
      { value: "pause", detail: "暂停指定规则", hasMoreArgs: true },
      { value: "resume", detail: "恢复指定规则", hasMoreArgs: true },
      { value: "delete", detail: "删除指定规则", hasMoreArgs: true },
      { value: "run", detail: "立即手动执行指定规则", hasMoreArgs: true },
      { value: "reload", detail: "从磁盘重新加载规则" },
    ],
  ],
  [
    "plugins",
    [
      { value: "list", detail: "列出全部插件状态" },
      { value: "enable", detail: "热启用指定插件", hasMoreArgs: true },
      { value: "disable", detail: "热停用指定插件", hasMoreArgs: true },
    ],
  ],
  ["dsweb", [{ value: "status", detail: "查看 DeepSeek Web Tools 状态" }]],
]);

const TUI_CORE_COMMAND_NAMES = new Set(
  TUI_SLASH_COMMANDS.filter((c) => c.group === "core").map((c) => c.name),
);

const MIND_TOGGLE_OPTIONS: readonly SlashArgOption[] = [
  { value: "soul", detail: "切换人格设定注入" },
  { value: "memory", detail: "切换长期记忆注入" },
  { value: "daydream", detail: "切换后台自动整理" },
  { value: "external", detail: "切换外部历史同步" },
];

function formatNormalizedUsage(commandName: string, usage?: string): string {
  const trimmed = usage?.trim() ?? "";
  if (trimmed.length === 0) return `/${commandName}`;
  if (trimmed.startsWith(`/${commandName}`)) return trimmed;
  if (trimmed.startsWith("/")) return trimmed;
  return `/${commandName} ${trimmed}`;
}

function formatAtInsertText(filePath: string): string {
  return /\s/.test(filePath) ? `@"${filePath}"` : `@${filePath}`;
}

function extractUsageSubcommands(usage?: string): readonly SlashArgOption[] {
  if (!usage) return [];
  const match = /[<[]([^>\]]+)[>\]]/.exec(usage);
  const inner = match?.[1];
  if (!inner || !inner.includes("|")) return [];
  const out: SlashArgOption[] = [];
  const seen = new Set<string>();
  for (const part of inner.split("|")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    const first = tokens[0]?.toLowerCase() ?? "";
    if (!first || !/^[a-z0-9_-]+$/.test(first) || seen.has(first)) continue;
    seen.add(first);
    out.push({
      value: first,
      detail: part.trim(),
      ...(tokens.length > 1 ? { hasMoreArgs: true } : {}),
    });
  }
  return out;
}

function isCtrlModifierKeyName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "control" ||
    lower === "ctrl" ||
    lower === "leftctrl" ||
    lower === "rightctrl" ||
    lower === "leftcontrol" ||
    lower === "rightcontrol"
  );
}

function isStandaloneCtrlPress(key: KeyEvent): boolean {
  if (isCtrlModifierKeyName(key.name)) return true;
  return key.ctrl && key.name.trim().length === 0;
}

const RECENT_AUTO_COPY_GUARD_MS = 2_500;
const EMPTY_SELECTION_CLEAR_DELAY_MS = 550;

function isCtrlLeftMouseButtonCode(buttonCode: number): boolean {
  return (buttonCode & (3 | 32 | 64 | 128)) === 0 && (buttonCode & 16) !== 0;
}

function scanChunkForCtrlLeftMouseDown(
  carry: string,
  chunkText: string,
): { readonly matched: boolean; readonly nextCarry: string } {
  const combined = carry.length > 0 ? `${carry}${chunkText}` : chunkText;
  let matched = false;
  let i = 0;
  let trailingStart = combined.length;

  while (i < combined.length) {
    if (combined.charCodeAt(i) !== 0x1b) {
      i += 1;
      continue;
    }
    if (i + 1 >= combined.length) {
      trailingStart = i;
      break;
    }
    if (combined.charCodeAt(i + 1) !== 0x5b) {
      i += 1;
      continue;
    }
    if (i + 2 >= combined.length) {
      trailingStart = i;
      break;
    }
    const kindCode = combined.charCodeAt(i + 2);
    if (kindCode === 0x3c) {
      let j = i + 3;
      let valid = true;
      let complete = false;
      while (j < combined.length) {
        const ch = combined.charCodeAt(j);
        if (ch === 0x4d || ch === 0x6d) {
          complete = true;
          break;
        }
        if ((ch >= 0x30 && ch <= 0x39) || ch === 0x3b) {
          j += 1;
          continue;
        }
        valid = false;
        break;
      }
      if (!valid) {
        i += 2;
        continue;
      }
      if (!complete) {
        trailingStart = i;
        break;
      }
      if (combined.charCodeAt(j) === 0x4d) {
        const body = combined.slice(i + 3, j);
        const parts = body.split(";");
        if (parts.length === 3) {
          const cb = Number(parts[0]);
          const cx = Number(parts[1]);
          const cy = Number(parts[2]);
          if (
            Number.isInteger(cb) &&
            Number.isInteger(cx) &&
            Number.isInteger(cy) &&
            cb >= 0 &&
            isCtrlLeftMouseButtonCode(cb)
          ) {
            matched = true;
          }
        }
      }
      i = j + 1;
      continue;
    }
    if (kindCode === 0x4d) {
      if (i + 5 >= combined.length) {
        trailingStart = i;
        break;
      }
      const cb = combined.charCodeAt(i + 3) - 32;
      if (cb >= 0 && isCtrlLeftMouseButtonCode(cb)) {
        matched = true;
      }
      i += 6;
      continue;
    }
    i += 2;
  }

  const rawCarry = trailingStart < combined.length ? combined.slice(trailingStart) : "";
  const nextCarry = rawCarry.length <= 24 ? rawCarry : "";
  return { matched, nextCarry };
}

export class TuiController {
  private readonly renderer: CliRenderer;
  private readonly host: SessionHost;
  private readonly ports: TuiPortRegistry;
  private readonly platform: TuiPlatform;
  private readonly clock: TuiClock;
  private readonly preferencesStore: TuiPreferencesStore;
  private readonly historyStore: TuiHistoryStore;
  private readonly approverId: string;
  private readonly useNativeAnimationTick: boolean;
  private readonly explicitInitialThemeId: boolean;
  private readonly onBeforeStartHost?: () => Promise<void> | void;
  private readonly onPrepareExit?: () => Promise<void> | void;
  private readonly onExit?: () => Promise<void> | void;

  private state: TuiState;
  private readonly view: TuiMainView;
  private readonly herdrController: HerdrSessionController;
  private readonly mindDocController: MindDocController;
  private subscription: HostSubscription | null = null;
  private disposed = false;
  private startEpochMs: number;
  private localSeq = 0;
  private suggestVersion = 0;
  private suppressedSuggestText: string | null = null;
  private renderScheduled = false;
  private stopRenderTimer: (() => void) | null = null;
  private stopAnimTimer: (() => void) | null = null;
  private stopBootTimer: (() => void) | null = null;
  private stopExitAnimTimer: (() => void) | null = null;
  private stopDeferredSelectionClearTimer: (() => void) | null = null;
  private recentAutoCopiedText: string | null = null;
  private recentAutoCopiedUntilMs: number | null = null;
  private stdinMouseCarry = "";
  private resolveExitAnim: (() => void) | null = null;
  private exitInProgress = false;
  private lastAttentionKey = "";
  private lastAttentionAtMs = -10_000;
  private drainingQueue = false;
  private mindSyncEventCount = 0;
  private mindOverlayRefreshSeq = 0;
  private readonly stdinDataPreHandler: (chunk: string | Buffer) => void;
  private readonly keyHandler: (key: KeyEvent) => void;
  private readonly keyReleaseHandler: (key: KeyEvent) => void;
  private readonly selectionHandler: (selection: Selection) => void;
  private readonly resizeHandler: () => void;

  constructor(config: TuiControllerConfig) {
    this.renderer = config.renderer;
    this.host = config.host;
    this.ports = config.ports;
    this.platform = config.platform;
    this.clock = config.clock;
    this.preferencesStore = config.preferencesStore;
    this.historyStore = config.historyStore;
    this.approverId = config.approverId ?? "tui";
    this.useNativeAnimationTick = config.useNativeAnimationTick === true;
    this.explicitInitialThemeId = config.initialThemeId !== undefined;
    if (config.onBeforeStartHost) {
      this.onBeforeStartHost = config.onBeforeStartHost;
    }
    if (config.onPrepareExit) {
      this.onPrepareExit = config.onPrepareExit;
    }
    if (config.onExit) {
      this.onExit = config.onExit;
    }
    this.startEpochMs = this.clock.now();

    this.state = createInitialTuiState({
      hostState: this.host.getState(),
      ...(config.initialThemeId ? { themeId: config.initialThemeId } : {}),
      ...(config.reducedMotion !== undefined ? { reducedMotion: config.reducedMotion } : {}),
    });

    this.view = new TuiMainView(this.renderer, this.state.themeId, {
      onEditorContentChange: () => {
        this.clearRecentAutoCopyGuard();
        void this.handleEditorContentChange();
      },
      onEditorCursorChange: () => {
        if (this.state.suggestMode !== null) {
          void this.handleEditorContentChange();
        }
      },
      onEditorPaste: (event) => {
        this.clearRecentAutoCopyGuard();
        this.handleEditorPaste(event);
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
      onClickUnreadHint: () => {
        this.view.scrollToEdge("bottom");
      },
      onToggleMessageExpand: (id) => {
        this.dispatchLocal({ type: "toggle_message_expand", id });
      },
      onScrollPinnedChange: (pinned) => {
        if (this.state.scrollPinnedBottom !== pinned) {
          this.dispatchLocal({ type: "set_scroll_pinned", pinned });
        }
      },
      onRequestLoadOlderMainHistory: () => {
        if (this.view.expandOlderHistoryWindow()) {
          this.renderNow();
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
      onAutoscrollStart: (target, anchorY) => {
        this.dispatchLocal({
          type: "set_autoscroll",
          autoscroll: { target, anchorY, currentY: anchorY },
        });
      },
      onAutoscrollMove: (currentY) => {
        if (this.state.autoscroll && this.state.autoscroll.currentY !== currentY) {
          this.state = reduceLocalAction(this.state, {
            type: "set_autoscroll",
            autoscroll: { ...this.state.autoscroll, currentY },
          });
        }
      },
      onAutoscrollStop: () => {
        if (this.state.autoscroll !== null) {
          this.dispatchLocal({ type: "set_autoscroll", autoscroll: null });
        }
      },
      onMindDocEditorContentChange: () => {
        this.clearRecentAutoCopyGuard();
        this.mindDocController.handleEditorContentChange();
      },
      onSyncTerminalThemeColors: (fgHex, bgHex) => {
        this.platform.syncTerminalThemeColors?.(fgHex, bgHex);
      },
      onResetTerminalThemeColors: () => {
        this.platform.resetTerminalThemeColors?.();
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
        this.suppressedSuggestText = text.length > 0 ? text : null;
        this.suggestVersion += 1;
        this.view.editor.setText(text);
        if (gotoEnd) {
          this.view.editor.gotoBufferEnd();
        }
      },
      clearEditor: () => {
        this.suppressedSuggestText = null;
        this.suggestVersion += 1;
        this.view.editor.clear();
      },
      getViewportSize: () => ({
        width: this.renderer.width || this.renderer.terminalWidth,
        height: this.renderer.height || this.renderer.terminalHeight,
      }),
      isBlockedCardVisible: (expected) => this.view.isHerdrBlockedCardVisible(expected),
      isDisposed: () => this.disposed,
    });

    this.mindDocController = new MindDocController({
      ports: this.ports,
      getState: () => this.state,
      dispatchLocal: (action) => this.dispatchLocal(action),
      setTransientNote: (text, durationMs) => this.setTransientNote(text, durationMs),
      enterEditBuffer: (content) => this.view.mindDocView.enterEditBuffer(content),
      getEditDraftText: () => this.view.mindDocView.getDraftText(),
      scrollByLines: (delta) => this.view.mindDocView.scrollByLines(delta),
      scrollByPage: (direction) => this.view.mindDocView.scrollByPage(direction),
      scrollToEdge: (edge) => this.view.mindDocView.scrollToEdge(edge),
      exitHerdrIfActive: () => {
        if (this.state.herdrSession) {
          this.herdrController.exitSession();
        }
      },
      isDisposed: () => this.disposed,
    });

    this.stdinDataPreHandler = (chunk: string | Buffer) => {
      if (this.disposed) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("latin1");
      const scanned = scanChunkForCtrlLeftMouseDown(this.stdinMouseCarry, text);
      this.stdinMouseCarry = scanned.nextCarry;
      if (scanned.matched && this.renderer.hasSelection) {
        this.cancelDeferredSelectionClear();
        this.renderer.clearSelection();
      }
    };
    this.keyHandler = (key: KeyEvent) => {
      this.handleGlobalKeyPress(key);
    };
    this.keyReleaseHandler = (key: KeyEvent) => {
      if (this.disposed) return;
      if (isCtrlModifierKeyName(key.name) || !key.ctrl) {
        this.view.setCtrlPressed(false);
      }
    };
    this.selectionHandler = (selection: Selection) => {
      void this.handleMouseSelectionFinished(selection);
    };
    this.resizeHandler = () => {
      this.renderNow();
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
    if (this.disposed) return;

    let resolvedThemeId = prefs.themeId;
    if (!this.explicitInitialThemeId && prefs.hasSavedTheme === false) {
      const detectedScheme = await this.platform
        .detectTerminalColorScheme?.(this.renderer)
        .catch(() => null);
      if (this.disposed) return;
      if (detectedScheme === "dark") {
        resolvedThemeId = "obsidian";
      } else if (detectedScheme === "light") {
        resolvedThemeId = "paper";
      }
    }

    this.state = reduceLocalAction(this.state, {
      type: "set_theme",
      themeId: resolvedThemeId,
      persisted: prefs.hasSavedTheme === true,
    });
    this.state = reduceLocalAction(this.state, {
      type: "set_desktop_notifications",
      enabled: prefs.desktopNotifications ?? true,
    });
    this.state = reduceLocalAction(this.state, { type: "set_history", entries: history });

    const resolvedTheme = getTuiTheme(resolvedThemeId);
    this.platform.syncTerminalThemeColors?.(resolvedTheme.ink, resolvedTheme.canvas);

    this.renderer.stdin?.prependListener?.("data", this.stdinDataPreHandler);
    this.renderer.keyInput.on("keypress", this.keyHandler);
    this.renderer.keyInput.on("keyrelease", this.keyReleaseHandler);
    this.renderer.on("selection", this.selectionHandler);
    this.renderer.on("resize", this.resizeHandler);

    const bootStartedAtMs = this.clock.now();
    this.startEpochMs = bootStartedAtMs;
    if (!this.state.reducedMotion) {
      this.state = reduceLocalAction(this.state, { type: "set_host_ready", ready: false });
      this.state = reduceLocalAction(this.state, {
        type: "set_lifecycle_stage",
        stage: "booting",
        startedAtMs: bootStartedAtMs,
      });
      this.restartAnimationLoop();
      this.renderNow();
    } else {
      this.state = reduceLocalAction(this.state, { type: "set_host_ready", ready: false });
      this.state = reduceLocalAction(this.state, {
        type: "set_lifecycle_stage",
        stage: "ready",
        startedAtMs: bootStartedAtMs,
      });
    }

    try {
      this.subscription = this.host.subscribe(
        (event) => {
          this.handleHostEvent(event);
        },
        { canApprove: true, approverId: this.approverId },
      );

      if (this.onBeforeStartHost) {
        await this.onBeforeStartHost();
        if (this.disposed) return;
      }

      const hostStatus = this.host.getState().status;
      if (hostStatus === "created") {
        await this.host.start();
        if (this.disposed) return;
      }

      const events = await this.host.getHistory();
      if (this.disposed) return;

      const currentHostState = this.host.getState();
      this.state = hydrateHistoryIntoState(
        {
          ...this.state,
          modelId: currentHostState.modelId,
          activeModel: currentHostState.activeModel ?? this.state.activeModel,
          hostStatus: currentHostState.status,
          hostQueuedTurns: currentHostState.queuedTurns,
          permissionMode: currentHostState.permissionMode,
          pendingApprovals: currentHostState.pendingApprovals,
          commands: currentHostState.commands,
          plugins: currentHostState.plugins,
        },
        events,
      );
      this.view.resetHistoryWindow();
      this.state = reduceLocalAction(this.state, { type: "set_host_ready", ready: true });
      this.refreshBackgroundAlerts();

      if (this.state.lifecycleStage === "booting") {
        const elapsed = this.clock.now() - this.state.stageStartedAtMs;
        if (elapsed >= TUI_MOTION.bootTotalMs) {
          this.finishBootIntro();
        } else {
          this.stopBootTimer?.();
          this.stopBootTimer = this.clock.setTimeout(() => {
            this.stopBootTimer = null;
            this.finishBootIntro();
          }, TUI_MOTION.bootTotalMs - elapsed);
          this.renderNow();
        }
      } else {
        this.startEpochMs = this.clock.now();
        this.restartAnimationLoop();
        this.renderNow();
      }
    } catch (error) {
      this.stopBootTimer?.();
      this.stopBootTimer = null;
      this.cancelDeferredSelectionClear();
      this.clearRecentAutoCopyGuard();
      this.stopAnimTimer?.();
      this.stopAnimTimer = null;
      this.renderer.stdin?.off?.("data", this.stdinDataPreHandler);
      this.stdinMouseCarry = "";
      this.renderer.keyInput.off("keypress", this.keyHandler);
      this.renderer.keyInput.off("keyrelease", this.keyReleaseHandler);
      this.renderer.off("selection", this.selectionHandler);
      this.renderer.off("resize", this.resizeHandler);
      this.subscription?.unsubscribe();
      this.subscription = null;
      throw error;
    }
  }

  private finishBootIntro(): void {
    if (this.disposed || this.state.lifecycleStage !== "booting") return;
    this.stopBootTimer?.();
    this.stopBootTimer = null;
    const now = this.clock.now();
    this.startEpochMs = now;
    this.state = reduceLocalAction(this.state, {
      type: "set_lifecycle_stage",
      stage: "ready",
      startedAtMs: now,
    });
    this.restartAnimationLoop();
    this.renderNow();
  }

  skipExitAnimation(): void {
    this.stopExitAnimTimer?.();
    this.stopExitAnimTimer = null;
    const done = this.resolveExitAnim;
    this.resolveExitAnim = null;
    done?.();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.skipExitAnimation();
    this.stopBootTimer?.();
    this.stopBootTimer = null;
    this.cancelDeferredSelectionClear();
    this.clearRecentAutoCopyGuard();
    this.renderer.stdin?.off?.("data", this.stdinDataPreHandler);
    this.stdinMouseCarry = "";
    this.renderer.keyInput.off("keypress", this.keyHandler);
    this.renderer.keyInput.off("keyrelease", this.keyReleaseHandler);
    this.renderer.off("selection", this.selectionHandler);
    this.renderer.off("resize", this.resizeHandler);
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
    this.platform.dispose?.();
    await this.preferencesStore.flush?.().catch(() => undefined);
    this.view.destroy();
  }

  private nextSeq(prefix: string): string {
    this.localSeq += 1;
    return `${prefix}-${this.localSeq}`;
  }

  private renderNow(): void {
    if (this.disposed) return;
    this.stopRenderTimer?.();
    this.stopRenderTimer = null;
    this.renderScheduled = false;
    const now = this.clock.now();
    this.view.renderState(this.state, now, now - this.startEpochMs);
    if (this.state.lifecycleStage === "ready" && this.state.overlay === null && this.state.mindDoc !== null) {
      this.view.focusEditor(false);
      this.view.mindDocView.focusEditor(
        this.state.mindDoc.mode === "editing" && !this.state.mindDoc.saving,
      );
    } else {
      this.view.mindDocView.focusEditor(false);
      this.view.focusEditor(
        this.state.lifecycleStage === "ready" &&
          this.state.overlay === null &&
          (this.state.focusLayer === "composer" || this.state.focusLayer === "suggest"),
      );
    }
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

  private getAnimationMode(state: TuiState): "none" | "particle" | "splash" | "active" | "footer" {
    if (state.lifecycleStage === "booting" || state.lifecycleStage === "exiting") {
      return state.reducedMotion ? "none" : "particle";
    }
    if (state.autoscroll !== null) {
      return "active";
    }
    if (state.reducedMotion) {
      return state.thinkingLine !== null || hasRunningMindSync(state) ? "footer" : "none";
    }
    const showSplash =
      state.mindDoc === null &&
      state.herdrSession === null &&
      !state.splashDismissed &&
      state.messages.length === 0 &&
      state.pendingApprovals.length === 0;
    if (showSplash) return "splash";
    const hasRunningTool = state.messages.some(
      (item) => item.kind === "tool" && item.status === "running",
    );
    if (
      hasRunningTool ||
      hasRunningMindSync(state) ||
      state.thinkingLine !== null ||
      isHerdrSessionWorking(state.herdrSession)
    ) {
      return "active";
    }
    const hasAuthTimer = Boolean(
      state.overlay && state.overlay.kind === "mcp" && state.overlay.mcpAuthPrompt,
    );
    if (
      isHostBusy(state) ||
      Boolean(state.mindDoc && (state.mindDoc.loading || state.mindDoc.saving)) ||
      hasAuthTimer
    ) {
      return "footer";
    }
    return "none";
  }

  private restartAnimationLoop(): void {
    this.stopAnimTimer?.();
    this.stopAnimTimer = null;
    if (this.disposed) return;

    const mode = this.getAnimationMode(this.state);
    if (mode === "none") {
      return;
    }

    const fps =
      mode === "particle"
        ? TUI_MOTION.particleMaxFps
        : mode === "splash"
          ? TUI_MOTION.splashMaxFps
          : mode === "active"
            ? TUI_MOTION.activeMaxFps
            : TUI_MOTION.footerMaxFps;
    if (this.useNativeAnimationTick) {
      this.stopAnimTimer = this.renderer.onAnimationTick(fps, () => {
        if (this.disposed) return;
        const now = this.clock.now();
        this.view.renderAnimationTick(this.state, now, now - this.startEpochMs);
      });
      return;
    }

    const intervalMs = Math.max(40, Math.floor(1000 / fps));
    this.stopAnimTimer = this.clock.setInterval(() => {
      if (this.disposed) return;
      const now = this.clock.now();
      this.view.renderAnimationTick(this.state, now, now - this.startEpochMs);
      this.renderer.requestRender();
    }, intervalMs);
  }

  private dispatchLocal(action: Parameters<typeof reduceLocalAction>[1]): void {
    const prevAnimMode = this.getAnimationMode(this.state);
    this.state = reduceLocalAction(this.state, action);
    if (prevAnimMode !== this.getAnimationMode(this.state)) {
      this.restartAnimationLoop();
    }
    this.renderNow();
  }

  private handleHostEvent(event: HostEvent): void {
    if (this.disposed) return;
    const now = this.clock.now();
    const prevAnimMode = this.getAnimationMode(this.state);

    if (event.type === "approval_requested") {
      if (shouldAutoAllowApproval(this.state, event.request)) {
        this.subscription?.resolveApproval?.(event.approvalId, { decision: "allow" });
        return;
      }
      const toolLabel = event.request.targetToolName ?? event.request.toolName;
      this.triggerTerminalAttention(
        `approval:${event.approvalId}`,
        "Amadeus 需要确认",
        `工具 ${toolLabel} 等待审批`,
      );
    }

    if (event.type === "turn_started" && event.origin === "system_trigger") {
      this.triggerTerminalAttention(
        `trigger:${event.turnId}`,
        "Amadeus 定时唤醒",
        "定时任务已触发，正在执行",
      );
    }

    if (event.type === "notification") {
      const note = event.notification;
      if (
        note.source.trim().toLowerCase() === "scheduler" ||
        note.level === "action_required" ||
        note.level === "warning"
      ) {
        const deliveryId =
          note.metadata && typeof note.metadata["deliveryId"] === "string"
            ? note.metadata["deliveryId"]
            : null;
        const dedupeKey = deliveryId
          ? `note:${note.source}:${deliveryId}`
          : `note:${note.source}:${note.title}:${note.body.slice(0, 48)}`;
        this.triggerTerminalAttention(
          dedupeKey,
          note.title || "Amadeus 提醒",
          note.body,
        );
      }
    }

    if (event.type === "plugin_event" && event.topic === "mind.sync_progress") {
      this.mindSyncEventCount += 1;
    }

    this.state = reduceHostEvent(this.state, event, now, {
      latestHostState: this.host.getState(),
      composerEmpty: this.view.editor.plainText.length === 0,
    });

    if (event.type === "model_changed") {
      void this.persistPreferences({
        lastModelProfileId: event.next.profileId,
        lastReasoningEffort: event.next.reasoningEffort ?? null,
      });
      const effortSuffix = event.next.reasoningEffort ? ` · ${event.next.reasoningEffort}` : "";
      const overflow = getModelWindowOverflowInfo(
        estimateCurrentContextTokens(this.state),
        event.next,
      );
      if (overflow.overflows) {
        this.setTransientNote(
          `已切换模型：${event.next.label}${effortSuffix}（⚠ 当前上下文可能超出窗口，请先执行 /compact）`,
          4_500,
        );
      } else {
        this.setTransientNote(`已切换模型：${event.next.label}${effortSuffix}`, 2_500);
      }
    }
    if (event.type === "command_result" && event.command === "mode" && event.result.ok) {
      void this.persistPreferences({ permissionMode: this.state.permissionMode });
    }
    if (event.type === "plugin_event") {
      this.handlePluginSignal(event.source, event.topic);
    }

    if (prevAnimMode !== this.getAnimationMode(this.state)) {
      this.restartAnimationLoop();
    }

    if (
      event.type === "loop_event" &&
      (event.event.type === "text_delta" ||
        event.event.type === "reasoning_delta" ||
        event.event.type === "tool_exec_end")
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
      this.refreshHerdrAlerts(true);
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

  private triggerTerminalAttention(dedupeKey: string, title: string, body?: string): void {
    if (this.disposed || !this.state.desktopNotificationsEnabled) return;
    const now = this.clock.now();
    if (dedupeKey === this.lastAttentionKey && now - this.lastAttentionAtMs < 2_000) {
      return;
    }
    this.lastAttentionKey = dedupeKey;
    this.lastAttentionAtMs = now;
    try {
      const maybeAsync = this.platform.notifyTerminalAttention?.({
        title,
        ...(body ? { body } : {}),
      });
      if (maybeAsync && typeof maybeAsync.catch === "function") {
        void maybeAsync.catch(() => undefined);
      }
    } catch {
      void 0;
    }
  }

  private refreshHerdrAlerts(notifyOnIncrease = false): void {
    const herdr = this.ports.getHerdr();
    const prevBlocked = this.state.herdrBlockedCount;
    if (!herdr) {
      this.state = reduceLocalAction(this.state, { type: "set_alerts", herdrBlockedCount: 0 });
      return;
    }
    const ov = herdr.getOverview();
    const blocked = selectVisibleHerdrOverlayTerminals(ov).filter(
      (t) => t.status === "blocked",
    ).length;
    this.state = reduceLocalAction(this.state, {
      type: "set_alerts",
      herdrBlockedCount: blocked,
    });
    if (notifyOnIncrease && blocked > prevBlocked) {
      this.triggerTerminalAttention(
        `herdr-blocked:${blocked}`,
        "外部编程助手等待确认",
        `${blocked} 个终端处于阻塞状态`,
      );
    }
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

  private getActiveSelectionText(): string {
    const rendererText = this.renderer.getSelection()?.getSelectedText() ?? "";
    if (rendererText.length > 0) return rendererText;
    if (this.state.mindDoc?.mode === "editing" && this.view.mindDocView.hasSelection()) {
      return this.view.mindDocView.getSelectedText();
    }
    if (this.view.editor.hasSelection()) {
      return this.view.editor.getSelectedText();
    }
    return "";
  }

  private clearRecentAutoCopyGuard(): void {
    this.recentAutoCopiedText = null;
    this.recentAutoCopiedUntilMs = null;
  }

  private getRecentAutoCopiedText(nowMs: number): string {
    if (
      this.recentAutoCopiedText !== null &&
      this.recentAutoCopiedUntilMs !== null &&
      nowMs < this.recentAutoCopiedUntilMs
    ) {
      return this.recentAutoCopiedText;
    }
    this.clearRecentAutoCopyGuard();
    return "";
  }

  private cancelDeferredSelectionClear(): void {
    this.stopDeferredSelectionClearTimer?.();
    this.stopDeferredSelectionClearTimer = null;
  }

  private scheduleDeferredSelectionClear(targetSelection: Selection): void {
    this.cancelDeferredSelectionClear();
    this.stopDeferredSelectionClearTimer = this.clock.setTimeout(() => {
      this.stopDeferredSelectionClearTimer = null;
      if (this.disposed) return;
      if (this.renderer.getSelection() === targetSelection && !targetSelection.isDragging) {
        this.renderer.clearSelection();
        this.renderer.requestRender();
      }
    }, EMPTY_SELECTION_CLEAR_DELAY_MS);
  }

  private clearAllSelections(): void {
    this.cancelDeferredSelectionClear();
    if (this.renderer.hasSelection) {
      this.renderer.clearSelection();
    }
    this.view.mindDocView.clearSelection();
    if (this.view.editor.hasSelection()) {
      this.view.editor.clearSelection();
    }
  }

  private async copyTextToClipboard(text: string): Promise<boolean> {
    if (text.length === 0) return false;
    let oscOk = false;
    try {
      oscOk = this.renderer.copyToClipboardOSC52(text);
    } catch {
      oscOk = false;
    }
    const nativeOk = await this.platform.writeClipboardText(text).catch(() => false);
    return oscOk || nativeOk;
  }

  private async handleMouseSelectionFinished(selection: Selection): Promise<void> {
    if (this.disposed) return;
    this.cancelDeferredSelectionClear();
    const text = selection?.getSelectedText() ?? "";
    if (text.length === 0) {
      this.clearRecentAutoCopyGuard();
      this.scheduleDeferredSelectionClear(selection);
      return;
    }
    this.view.clearHoveredLink();
    const shouldDeferClearForTripleClick =
      selection.behavior === "word" &&
      selection.anchor.x === selection.focus.x &&
      selection.anchor.y === selection.focus.y;
    if (shouldDeferClearForTripleClick) {
      this.scheduleDeferredSelectionClear(selection);
    } else if (this.renderer.hasSelection) {
      this.renderer.clearSelection();
      this.renderer.requestRender();
    }
    this.recentAutoCopiedText = text;
    this.recentAutoCopiedUntilMs = this.clock.now() + RECENT_AUTO_COPY_GUARD_MS;
    const copied = await this.copyTextToClipboard(text);
    if (copied && !this.disposed) {
      this.setTransientNote("已复制", 1800);
    }
  }

  private getEditorCursorStringIndex(): number {
    const editor = this.view.editor;
    return editor.editBuffer.cellOffsetToStringIndex(editor.cursorOffset);
  }

  private removeFoldedPasteAtCursor(): void {
    const editor = this.view.editor;
    const text = editor.plainText;
    const cursorIndex = this.getEditorCursorStringIndex();
    const hit = findFoldedPasteAtBackspace(text, cursorIndex, this.state.foldedPastes);
    if (!hit) return;
    const nextText = `${text.slice(0, hit.start)}${text.slice(hit.end)}`;
    editor.setText(nextText);
    editor.cursorOffset = editor.editBuffer.stringIndexToCellOffset(hit.start);
    this.dispatchLocal({ type: "remove_folded_paste", id: hit.id });
  }

  private handleGlobalKeyPress(key: KeyEvent): void {
    if (this.disposed) return;
    if (isStandaloneCtrlPress(key)) {
      key.preventDefault();
      key.stopPropagation();
      this.view.setCtrlPressed(true);
      return;
    }
    if (!key.ctrl) {
      this.view.setCtrlPressed(false);
    }
    const nowMs = this.clock.now();
    const isCtrlC = key.ctrl && key.name.toLowerCase() === "c";
    const activeSelectionText = this.getActiveSelectionText();
    const recentCopiedText =
      isCtrlC && activeSelectionText.length === 0 ? this.getRecentAutoCopiedText(nowMs) : "";
    if (!isCtrlC) {
      this.clearRecentAutoCopyGuard();
    }
    const editor = this.view.editor;
    const cursor = editor.logicalCursor;
    const visualCursor = editor.visualCursor;
    const totalVisualLines = Math.max(
      1,
      editor.editorView?.getTotalVirtualLineCount?.() ?? editor.lineCount,
    );
    const plainText = editor.plainText;
    const hasSelection = activeSelectionText.length > 0 || recentCopiedText.length > 0;
    const hasFoldedPasteBeforeCursor =
      this.state.foldedPastes.length > 0 &&
      findFoldedPasteAtBackspace(
        plainText,
        this.getEditorCursorStringIndex(),
        this.state.foldedPastes,
      ) !== null;
    const herdrUploadingHead =
      this.state.herdrSession !== null &&
      this.herdrController.isUploadingQueuedHead(this.state.herdrSession.queueKey);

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
        composerText: plainText,
        cursorAtStart: cursor.row === 0 && cursor.col === 0,
        cursorAtFirstLine: visualCursor.visualRow === 0,
        cursorAtLastLine: visualCursor.visualRow >= totalVisualLines - 1,
        nowMs,
        hasSelection,
        hasFoldedPasteBeforeCursor,
        herdrUploadingHead,
      },
    );

    if (intent.kind !== "arm_exit" && this.state.exitArmedUntilMs !== null) {
      this.state = reduceLocalAction(this.state, { type: "arm_exit", untilMs: null });
    }

    if (intent.kind === "pass_to_editor" || intent.kind === "pass_to_mind_editor") {
      return;
    }

    key.preventDefault();
    key.stopPropagation();

    switch (intent.kind) {
      case "noop":
        return;

      case "copy_selection": {
        const text = activeSelectionText.length > 0 ? activeSelectionText : recentCopiedText;
        this.clearRecentAutoCopyGuard();
        this.clearAllSelections();
        this.renderNow();
        if (text.length > 0) {
          void this.copyTextToClipboard(text).then((copied) => {
            if (copied && !this.disposed) {
              this.setTransientNote("已复制", 1800);
            }
          });
        }
        return;
      }

      case "clear_selection":
        this.clearRecentAutoCopyGuard();
        this.clearAllSelections();
        this.renderNow();
        return;

      case "clear_composer":
        this.suppressedSuggestText = null;
        this.suggestVersion += 1;
        editor.clear();
        this.dispatchLocal({ type: "set_history_cursor", cursor: -1, stash: "" });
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

      case "skip_boot_intro":
        this.finishBootIntro();
        return;

      case "skip_exit_animation":
        this.skipExitAnimation();
        return;

      case "cancel_autoscroll":
        this.dispatchLocal({ type: "set_autoscroll", autoscroll: null });
        return;

      case "toggle_tool_details": {
        this.dispatchLocal({ type: "toggle_tool_details" });
        this.setTransientNote(
          this.state.toolDetailsExpanded
            ? "已展开工具明细与思考链（Ctrl+O 收起）"
            : "已收起工具明细与思考链（Ctrl+O 展开）",
          1800,
        );
        return;
      }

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

      case "remove_folded_paste":
        this.removeFoldedPasteAtCursor();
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
        this.acceptCurrentSuggestion(key.name.toLowerCase() === "return" || key.name.toLowerCase() === "enter");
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

      case "mind_doc_close":
        this.mindDocController.closeDocument();
        return;

      case "mind_doc_enter_edit":
        this.mindDocController.enterEditMode();
        return;

      case "mind_doc_cancel_edit":
        this.mindDocController.cancelEditMode();
        return;

      case "mind_doc_save":
        void this.mindDocController.saveCurrentDocument();
        return;

      case "mind_doc_reload":
        void this.mindDocController.reloadCurrentDocument();
        return;

      case "mind_doc_scroll_line":
        this.mindDocController.scrollByLines(intent.delta);
        return;

      case "mind_doc_scroll_page":
        this.mindDocController.scrollByPage(intent.direction);
        return;

      case "mind_doc_scroll_edge":
        this.mindDocController.scrollToEdge(intent.edge);
        return;
    }
  }

  private mergeFoldedPastesUnique(
    basePastes: readonly TuiFoldedPaste[],
    incomingText: string,
    incomingPastes: readonly TuiFoldedPaste[],
    existingEditorText: string,
  ): { readonly text: string; readonly pastes: readonly TuiFoldedPaste[] } {
    const usedTokens = new Set<string>(basePastes.map((p) => p.token));
    const merged: TuiFoldedPaste[] = [...basePastes];
    let text = incomingText;
    for (const paste of incomingPastes) {
      let token = paste.token;
      if (usedTokens.has(token) || existingEditorText.includes(token)) {
        let suffix = 2;
        const baseLabel = `[粘贴 ${paste.lineCount} 行`;
        let candidate = `${baseLabel} #${suffix}]`;
        while (usedTokens.has(candidate) || text.includes(candidate) || existingEditorText.includes(candidate)) {
          suffix += 1;
          candidate = `${baseLabel} #${suffix}]`;
        }
        text = text.replace(token, () => candidate);
        token = candidate;
      }
      usedTokens.add(token);
      merged.push({ ...paste, token });
    }
    return { text, pastes: merged };
  }

  private abortAndReturnQueue(): void {
    this.host.abort();
    this.renderNow();
    void this.tryDrainLocalQueue();
  }

  private popQueuedIntoEditor(): void {
    if (this.state.localQueue.length === 0) return;
    if (this.view.editor.plainText.length > 0) {
      this.setTransientNote("输入框非空，请先清空后再取回排队消息", 2000);
      return;
    }
    const last = this.state.localQueue[this.state.localQueue.length - 1];
    if (!last) return;
    const rebased = this.mergeFoldedPastesUnique(
      this.state.foldedPastes,
      last.text,
      last.foldedPastes,
      this.view.editor.plainText,
    );
    this.state = {
      ...reduceLocalAction(this.state, { type: "pop_last_queued" }),
      attachments: [...this.state.attachments, ...last.attachments],
      foldedPastes: rebased.pastes,
    };
    this.view.editor.setText(rebased.text);
    this.view.editor.gotoBufferEnd();
    this.renderNow();
  }

  private expandFoldedPastes(text: string, pastes: readonly TuiFoldedPaste[] = this.state.foldedPastes): string {
    return expandFoldedPastesLiteral(text, pastes);
  }

  private async handleSubmit(interrupt: boolean): Promise<void> {
    this.suppressedSuggestText = null;
    const rawText = this.view.editor.plainText;
    const foldedPastes = [...this.state.foldedPastes];
    const expandedText = this.expandFoldedPastes(rawText).trim();

    if (this.state.herdrSession) {
      const attachments = [...this.state.attachments];
      if (expandedText.length === 0 && attachments.length === 0) return;
      if (expandedText.startsWith("/")) {
        const spaceIdx = expandedText.indexOf(" ");
        const rawName = (spaceIdx === -1 ? expandedText.slice(1) : expandedText.slice(1, spaceIdx)).toLowerCase();
        const rawArgs = spaceIdx === -1 ? "" : expandedText.slice(spaceIdx + 1).trim();
        if (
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
          if (rawName === "focus") {
            await this.herdrController.focusCurrentWindow();
          } else {
            await this.executeSlashLine(expandedText);
          }
          return;
        }
      }
      if (expandedText.length > 0) {
        this.recordHistory(expandedText);
      }
      await this.herdrController.handleSubmit(rawText, expandedText, attachments, interrupt);
      return;
    }

    const attachments = [...this.state.attachments];

    if (expandedText.length === 0 && attachments.length === 0) {
      return;
    }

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
        foldedPastes,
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
      const expanded = this.expandFoldedPastes(next.text, next.foldedPastes);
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

  private applyHistoryText(text: string): void {
    this.suppressedSuggestText = text.length > 0 ? text : null;
    this.suggestVersion += 1;
    if (this.state.suggestMode !== null) {
      this.dispatchLocal({ type: "close_suggest" });
    }
    this.view.editor.setText(text);
    this.view.editor.gotoBufferEnd();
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
        this.applyHistoryText(history[nextIdx] ?? "");
      } else if (this.state.inputHistoryCursor > 0) {
        const nextIdx = this.state.inputHistoryCursor - 1;
        this.state = reduceLocalAction(this.state, {
          type: "set_history_cursor",
          cursor: nextIdx,
        });
        this.applyHistoryText(history[nextIdx] ?? "");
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
      this.applyHistoryText(history[nextIdx] ?? "");
    } else {
      const stash = this.state.inputHistoryStash;
      this.state = reduceLocalAction(this.state, {
        type: "set_history_cursor",
        cursor: -1,
        stash: "",
      });
      this.applyHistoryText(stash);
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

    if (rawName === "copy") {
      let latestReply = "";
      for (let i = this.state.messages.length - 1; i >= 0; i--) {
        const msg = this.state.messages[i];
        if (msg && msg.kind === "assistant" && msg.content.trim().length > 0) {
          latestReply = msg.content;
          break;
        }
      }
      if (latestReply.length === 0) {
        this.setTransientNote("暂无可复制的助手回复", 2000);
        return;
      }
      const copied = await this.copyTextToClipboard(latestReply);
      this.setTransientNote(copied ? "已复制最近一条回复" : "剪贴板写入失败", 2000);
      return;
    }

    if (rawName === "help") {
      const hostCommands = this.host.listCommands() as readonly CommandMeta[];
      const hostByName = new Map<string, CommandMeta>();
      for (const cmd of hostCommands) {
        hostByName.set(cmd.name.toLowerCase(), cmd);
      }

      const coreLines: string[] = [];
      const panelLines: string[] = [];
      const pluginLines: string[] = [];
      const shown = new Set<string>();

      for (const cmd of TUI_SLASH_COMMANDS) {
        shown.add(cmd.name);
        const hostMeta = hostByName.get(cmd.name);
        if (cmd.group === "core") {
          const usageText = formatNormalizedUsage(cmd.name, cmd.usage ?? hostMeta?.usage);
          coreLines.push(`  ${usageText}  ${cmd.description}`);
        } else {
          const hostUsage = hostMeta?.usage
            ? formatNormalizedUsage(cmd.name, hostMeta.usage)
            : null;
          const subHint = hostUsage ? `；带参直达：${hostUsage}` : "";
          const descHint = hostMeta?.description ? ` — ${hostMeta.description}` : "";
          panelLines.push(`  /${cmd.name}  无参${cmd.description}${subHint}${descHint}`);
        }
      }

      for (const cmd of hostCommands) {
        const lower = cmd.name.toLowerCase();
        if (shown.has(lower)) continue;
        shown.add(lower);
        const usageText = formatNormalizedUsage(cmd.name, cmd.usage);
        if (cmd.source === "host" || cmd.source === "builtin") {
          coreLines.push(`  ${usageText}  ${cmd.description}`);
        } else {
          pluginLines.push(`  ${usageText}  ${cmd.description}`);
        }
      }

      const lines: string[] = ["界面与对话控制：", ...coreLines];
      if (panelLines.length > 0) {
        lines.push("", "面板与插件指令（无参打开面板，带参直达子命令）：", ...panelLines);
      }
      if (pluginLines.length > 0) {
        lines.push("", "其他插件与扩展指令：", ...pluginLines);
      }
      lines.push(
        "",
        "常用快捷键：",
        "  Enter 发送/排队 · Ctrl+Enter / Ctrl+G 插话打断 · Ctrl+J / Shift+Enter / Alt+Enter 换行",
        "  Ctrl+O 展开/收起工具明细与思考链 · 鼠标中键点击消息流开启快滑（移动调速，点击或 Esc 退出）",
        "  拖选松手自动复制 · 有选区时 Ctrl+C 复制并清除选区 · Esc 清除选区/关浮层/中止 · PageUp/PageDown 翻页",
        "  Ctrl+C（无选区）清空输入 / 中止 / 空闲两段退出 · 点击底注提醒或展开折叠卡片",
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
      const target = rawArgs.toLowerCase();
      if (target.length > 0 && target !== "default" && target !== "full_access") {
        this.dispatchLocal({
          type: "append_error",
          summary: `未知权限模式 "${rawArgs}"，用法：/mode [default|full_access]`,
          nowMs: this.clock.now(),
        });
        return;
      }
      const nextMode =
        target === "default" || target === "full_access"
          ? target
          : this.state.permissionMode === "default"
            ? "full_access"
            : "default";
      try {
        this.host.setPermissionMode(nextMode, "cli");
        const actualMode = this.host.getState().permissionMode;
        this.state = { ...this.state, permissionMode: actualMode };
        this.renderNow();
        await this.persistPreferences({ permissionMode: actualMode });
      } catch (error) {
        this.dispatchLocal({
          type: "append_error",
          summary: error instanceof Error ? error.message : String(error),
          nowMs: this.clock.now(),
        });
      }
      return;
    }

    if (rawName === "notify") {
      const target = rawArgs.toLowerCase();
      if (target.length > 0 && target !== "on" && target !== "off" && target !== "test") {
        this.dispatchLocal({
          type: "append_error",
          summary: `未知通知选项 "${rawArgs}"，用法：/notify [on|off|test]`,
          nowMs: this.clock.now(),
        });
        return;
      }
      if (target === "test") {
        if (!this.state.desktopNotificationsEnabled) {
          this.dispatchLocal({
            type: "append_note",
            source: "notify",
            level: "warning",
            title: "桌面通知当前已关闭",
            body: "当前处于 /notify off 状态，未发送测试通知。请先执行 /notify on 开启后再运行 /notify test。",
            nowMs: this.clock.now(),
          });
          this.setTransientNote("桌面通知已关闭，请先执行 /notify on", 2500);
          return;
        }
        const testPayload = {
          title: "Amadeus 通知测试",
          body: "正在验证桌面通知通道连通性。",
        };
        if (!this.platform.testDesktopNotification) {
          if (!this.platform.notifyTerminalAttention) {
            this.dispatchLocal({
              type: "append_note",
              source: "notify",
              level: "warning",
              title: "当前平台未接入通知通道",
              body: "当前平台适配器既未实现 testDesktopNotification，也未实现 notifyTerminalAttention，未发送任何通知。",
              nowMs: this.clock.now(),
            });
            this.setTransientNote("当前平台未接入通知通道", 3000);
            return;
          }
          try {
            await this.platform.notifyTerminalAttention(testPayload);
            if (this.disposed) return;
            this.dispatchLocal({
              type: "append_note",
              source: "notify",
              level: "warning",
              title: "未获得桌面通知投递回执",
              body: "当前平台适配器未实现原生桌面通知诊断接口，仅触发终端提醒序列，无法确认系统桌面弹窗状态。",
              nowMs: this.clock.now(),
            });
            this.setTransientNote("未获得桌面通知投递回执", 3000);
          } catch (error) {
            if (this.disposed) return;
            const msg = error instanceof Error ? error.message : String(error);
            this.dispatchLocal({
              type: "append_note",
              source: "notify",
              level: "warning",
              title: "桌面通知诊断异常",
              body: `触发终端提醒时抛出异常：${msg}`,
              nowMs: this.clock.now(),
            });
            this.setTransientNote(`桌面通知诊断异常：${msg}`, 3500);
          }
          return;
        }
        this.setTransientNote("正在测试桌面通知投递…", 2000);
        try {
          const result = await this.platform.testDesktopNotification(testPayload);
          if (this.disposed) return;
          this.dispatchLocal({
            type: "append_note",
            source: "notify",
            level: result.ok ? "info" : "warning",
            title: result.summary,
            body: result.detail,
            nowMs: this.clock.now(),
          });
          this.setTransientNote(result.summary, result.ok ? 2500 : 3500);
        } catch (error) {
          if (this.disposed) return;
          const msg = error instanceof Error ? error.message : String(error);
          this.dispatchLocal({
            type: "append_note",
            source: "notify",
            level: "warning",
            title: "桌面通知诊断异常",
            body: `执行桌面通知诊断时发生未预期异常：${msg}`,
            nowMs: this.clock.now(),
          });
          this.setTransientNote(`桌面通知诊断异常：${msg}`, 3500);
        }
        return;
      }
      const nextEnabled =
        target === "on"
          ? true
          : target === "off"
            ? false
            : !this.state.desktopNotificationsEnabled;
      this.dispatchLocal({ type: "set_desktop_notifications", enabled: nextEnabled });
      await this.persistPreferences({
        hasSavedTheme: this.state.hasSavedTheme,
        desktopNotifications: nextEnabled,
      });
      this.setTransientNote(nextEnabled ? "已开启终端桌面通知与响铃" : "已关闭终端桌面通知与响铃", 2200);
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

  private async persistPreferences(patch: TuiPreferencesPatch): Promise<void> {
    try {
      if (this.preferencesStore.update) {
        await this.preferencesStore.update(patch);
        return;
      }
      const prev = await this.preferencesStore.load();
      const nextTheme = patch.themeId ?? prev.themeId;
      const nextHasSavedTheme =
        patch.hasSavedTheme !== undefined
          ? patch.hasSavedTheme
          : patch.themeId !== undefined
            ? true
            : prev.hasSavedTheme;
      const nextDesktopNotifications = patch.desktopNotifications ?? prev.desktopNotifications;
      const nextProfile =
        patch.lastModelProfileId === null
          ? undefined
          : (patch.lastModelProfileId ?? prev.lastModelProfileId);
      const nextEffort =
        patch.lastReasoningEffort === null
          ? undefined
          : (patch.lastReasoningEffort ?? prev.lastReasoningEffort);
      const nextPermissionMode = patch.permissionMode ?? prev.permissionMode;
      await this.preferencesStore.save({
        themeId: nextTheme,
        ...(nextHasSavedTheme !== undefined ? { hasSavedTheme: nextHasSavedTheme } : {}),
        ...(nextDesktopNotifications !== undefined
          ? { desktopNotifications: nextDesktopNotifications }
          : {}),
        ...(nextProfile !== undefined ? { lastModelProfileId: nextProfile } : {}),
        ...(nextEffort !== undefined ? { lastReasoningEffort: nextEffort } : {}),
        ...(nextPermissionMode !== undefined ? { permissionMode: nextPermissionMode } : {}),
      });
    } catch {
      void 0;
    }
  }

  private async switchTheme(themeId: TuiThemeId): Promise<void> {
    this.dispatchLocal({ type: "set_theme", themeId, persisted: true });
    await this.persistPreferences({
      themeId,
      hasSavedTheme: true,
      desktopNotifications: this.state.desktopNotificationsEnabled,
    });
    this.setTransientNote(`已切换主题：${themeId}`, 2000);
  }

  private async handleEditorContentChange(): Promise<void> {
    const text = this.view.editor.plainText;
    if (this.suppressedSuggestText !== null) {
      if (text === this.suppressedSuggestText) {
        this.suggestVersion += 1;
        if (this.state.suggestMode !== null) {
          this.dispatchLocal({ type: "close_suggest" });
        }
        return;
      }
      this.suppressedSuggestText = null;
    }
    const cursorIndex = this.getEditorCursorStringIndex();
    const trigger = extractTriggerAtQuery(text, cursorIndex);

    if (!trigger.mode) {
      if (this.state.suggestMode !== null) {
        this.dispatchLocal({ type: "close_suggest" });
      }
      return;
    }

    const version = ++this.suggestVersion;
    if (trigger.mode === "slash") {
      const items = this.buildSlashSuggestions(trigger.query);
      if (this.disposed || version !== this.suggestVersion) return;
      if (items.length === 0) {
        if (this.state.suggestMode !== null) {
          this.dispatchLocal({ type: "close_suggest" });
        }
        return;
      }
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
    if (this.disposed || version !== this.suggestVersion) return;
    if (
      this.suppressedSuggestText !== null &&
      this.view.editor.plainText === this.suppressedSuggestText
    ) {
      return;
    }
    if (this.state.suggestMode === "at") {
      this.dispatchLocal({ type: "update_suggest", query: trigger.query, items });
    } else {
      this.dispatchLocal({ type: "open_suggest", mode: "at", query: trigger.query, items });
    }
  }

  private getSlashSubcommandOptions(
    cmdName: string,
    priorArgs: readonly string[],
  ): readonly SlashArgOption[] {
    const isCoreCommand = TUI_CORE_COMMAND_NAMES.has(cmdName);
    const hostCmd = this.host.listCommands().find((c) => c.name.toLowerCase() === cmdName);
    if (!isCoreCommand && !hostCmd) {
      return [];
    }

    if (priorArgs.length === 0) {
      const staticList = STATIC_SLASH_SUBCOMMANDS.get(cmdName);
      if (staticList) return staticList;
      return extractUsageSubcommands(hostCmd?.usage);
    }

    if (priorArgs.length === 1) {
      const sub = (priorArgs[0] ?? "").toLowerCase();
      if (cmdName === "mind" && sub === "toggle") {
        return MIND_TOGGLE_OPTIONS;
      }
      if (
        cmdName === "mcp" &&
        (sub === "login" ||
          sub === "logout" ||
          sub === "reconnect" ||
          sub === "enable" ||
          sub === "disable" ||
          sub === "tools")
      ) {
        const mcp = this.ports.getMcp();
        if (!mcp) return [];
        return mcp.listServers().map((s) => ({
          value: s.id,
          detail: `${s.transport} · ${s.status}`,
        }));
      }
      if (cmdName === "plugins" && (sub === "enable" || sub === "disable")) {
        return this.state.plugins.map((p) => ({
          value: p.name,
          detail: p.enabled ? "当前已启用" : "当前已停用",
        }));
      }
      if (cmdName === "herdr" && (sub === "focus" || sub === "close")) {
        const herdr = this.ports.getHerdr();
        if (!herdr) return [];
        return herdr.getOverview().terminals.map((t) => ({
          value: t.address,
          detail: `${t.name} · ${t.status}`,
        }));
      }
    }

    return [];
  }

  private buildSlashSuggestions(query: string): readonly TuiSuggestItem[] {
    const firstSpace = query.indexOf(" ");
    if (firstSpace !== -1) {
      const cmdName = query.slice(0, firstSpace).toLowerCase();
      const rest = query.slice(firstSpace + 1);
      const endsWithSpace = /\s$/.test(rest);
      const tokens = rest.trim().length > 0 ? rest.trim().split(/\s+/) : [];
      const priorArgs = endsWithSpace ? tokens : tokens.slice(0, -1);
      const currentFragment = endsWithSpace ? "" : (tokens[tokens.length - 1] ?? "").toLowerCase();
      const options = this.getSlashSubcommandOptions(cmdName, priorArgs);
      if (options.length === 0) return [];
      const prefixLine =
        priorArgs.length > 0 ? `/${cmdName} ${priorArgs.join(" ")}` : `/${cmdName}`;
      const matched = options.filter(
        (opt) =>
          currentFragment.length === 0 ||
          opt.value.toLowerCase().includes(currentFragment) ||
          opt.detail.toLowerCase().includes(currentFragment),
      );
      return matched.slice(0, 12).map((opt) => ({
        id: `slash-arg-${cmdName}-${priorArgs.join("-")}-${opt.value}`,
        label: opt.value,
        detail: opt.detail,
        kind: "slash",
        insertText: `${prefixLine} ${opt.value}${opt.hasMoreArgs ? " " : ""}`,
      }));
    }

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
    const hostByName = new Map<string, CommandMeta>();
    for (const cmd of this.host.listCommands() as readonly CommandMeta[]) {
      hostByName.set(cmd.name.toLowerCase(), cmd);
    }

    for (const item of TUI_SLASH_COMMANDS) {
      seen.add(item.name);
      const hostMeta = hostByName.get(item.name);
      const usageSummary = hostMeta?.usage ?? item.usage;
      const detail = usageSummary
        ? `${item.description} · ${usageSummary}`
        : item.description;
      if (
        q.length === 0 ||
        item.name.includes(q) ||
        detail.toLowerCase().includes(q)
      ) {
        const hasArgs = this.getSlashSubcommandOptions(item.name, []).length > 0;
        out.push({
          id: `tui-cmd-${item.name}`,
          label: `/${item.name}`,
          detail,
          kind: "slash",
          insertText: `/${item.name}${hasArgs ? " " : ""}`,
        });
      }
    }

    for (const cmd of this.host.listCommands() as readonly CommandMeta[]) {
      const lower = cmd.name.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      const detail = cmd.usage ? `${cmd.description} · ${cmd.usage}` : cmd.description;
      if (q.length === 0 || lower.includes(q) || detail.toLowerCase().includes(q)) {
        const hasArgs = this.getSlashSubcommandOptions(lower, []).length > 0;
        out.push({
          id: `host-cmd-${cmd.name}`,
          label: `/${cmd.name}`,
          detail,
          kind: "slash",
          insertText: `/${cmd.name}${hasArgs ? " " : ""}`,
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
          insertText: formatAtInsertText(p),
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
        insertText: formatAtInsertText(item.path),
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
        insertText: formatAtInsertText(filePath),
        filePath,
        isImage: isImageExtension(filePath),
      });
    }

    return out.slice(0, 12);
  }

  private acceptCurrentSuggestion(submitIfExact = false): void {
    const text = this.view.editor.plainText;
    const trigger = extractTriggerAtQuery(text, this.getEditorCursorStringIndex());
    if (trigger.mode !== this.state.suggestMode || trigger.query !== this.state.suggestQuery) {
      void this.handleEditorContentChange();
      return;
    }

    const item = this.state.suggestItems[this.state.suggestSelectedIndex];
    if (!item) return;

    if (item.kind === "slash") {
      if (submitIfExact && text.trim() === item.insertText.trim()) {
        this.suggestVersion += 1;
        this.dispatchLocal({ type: "close_suggest" });
        void this.handleSubmit(false);
        return;
      }
      const suffix = text.slice(trigger.tokenEnd);
      const consumeFollowingSpace = item.insertText.endsWith(" ") && suffix.startsWith(" ");
      const normalizedInsert = consumeFollowingSpace
        ? item.insertText.slice(0, -1)
        : item.insertText;
      const nextText = `${normalizedInsert}${suffix}`;
      this.view.editor.setText(nextText);
      const nextCursorIndex = consumeFollowingSpace
        ? normalizedInsert.length + 1
        : normalizedInsert.length;
      this.view.editor.cursorOffset =
        this.view.editor.editBuffer.stringIndexToCellOffset(nextCursorIndex);
      if (item.insertText.endsWith(" ")) {
        void this.handleEditorContentChange();
      } else {
        this.suggestVersion += 1;
        this.dispatchLocal({ type: "close_suggest" });
      }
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
      this.suggestVersion += 1;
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

  private handleEditorPaste(event: PasteEvent): void {
    this.suppressedSuggestText = null;
    const text = new TextDecoder("utf-8").decode(event.bytes);
    if (text.trim().length === 0) {
      event.preventDefault();
      void this.probeClipboardAttachments();
      return;
    }

    const fold = shouldFoldPaste(text);
    if (fold.shouldFold) {
      event.preventDefault();
      const id = this.nextSeq("paste");
      const baseToken = `[粘贴 ${fold.lineCount} 行]`;
      const existingTokens = new Set(this.state.foldedPastes.map((p) => p.token));
      let token = baseToken;
      let suffix = 2;
      while (existingTokens.has(token) || this.view.editor.plainText.includes(token)) {
        token = `[粘贴 ${fold.lineCount} 行 #${suffix}]`;
        suffix += 1;
      }
      this.dispatchLocal({
        type: "add_folded_paste",
        paste: { id, token, fullText: text, lineCount: fold.lineCount },
      });
      this.view.editor.insertText(token);
      return;
    }

    if (looksLikeDroppedFilePathList(text)) {
      event.preventDefault();
      const beforeText = this.view.editor.plainText;
      const insertAt = this.getEditorCursorStringIndex();
      const originSessionKey = this.state.herdrSession?.queueKey ?? null;
      const originSessionVersion = this.herdrController.getSessionVersion();
      void this.platform.extractDroppedPaths(text).then((droppedPaths) => {
        if (this.disposed) return;
        if (
          (this.state.herdrSession?.queueKey ?? null) !== originSessionKey ||
          this.herdrController.getSessionVersion() !== originSessionVersion
        ) {
          return;
        }
        if (droppedPaths.length > 0) {
          for (const filePath of droppedPaths) {
            this.addFileAttachment(filePath);
          }
        } else if (this.view.editor.plainText === beforeText) {
          const nextText = `${beforeText.slice(0, insertAt)}${text}${beforeText.slice(insertAt)}`;
          this.view.editor.setText(nextText);
          this.view.editor.cursorOffset = this.view.editor.editBuffer.stringIndexToCellOffset(
            insertAt + text.length,
          );
          void this.handleEditorContentChange();
        } else {
          this.view.editor.insertText(text);
        }
      });
    }
  }

  private async probeClipboardAttachments(): Promise<void> {
    const originSessionKey = this.state.herdrSession?.queueKey ?? null;
    const originSessionVersion = this.herdrController.getSessionVersion();
    const clip = await this.platform.readClipboard();
    if (this.disposed) return;
    if (
      (this.state.herdrSession?.queueKey ?? null) !== originSessionKey ||
      this.herdrController.getSessionVersion() !== originSessionVersion
    ) {
      return;
    }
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
    this.clearRecentAutoCopyGuard();
    const currentSelection = this.renderer.getSelection();
    if (
      currentSelection &&
      !currentSelection.isDragging &&
      currentSelection.getSelectedText().length === 0
    ) {
      this.cancelDeferredSelectionClear();
      this.renderer.clearSelection();
      this.renderer.requestRender();
    }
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
      this.setTransientNote(
        validated.kind === "local_file"
          ? "无法打开本机文件（文件不存在或无法调用默认程序）"
          : "无法调用系统浏览器打开链接",
        2500,
      );
    }
  }

  private handleClickFooterAlert(): void {
    if (this.state.mindDoc?.saving) {
      this.setTransientNote("正在保存文档，请稍候…", 2000);
      return;
    }
    if (this.state.mindDoc?.mode === "editing" && this.state.mindDoc.dirty) {
      this.setTransientNote("文档有未保存修改，请先 Ctrl+S 保存或 Esc 退出编辑", 2500);
      return;
    }
    if (this.state.pendingApprovals.length > 0) {
      if (this.state.mindDoc) {
        this.mindDocController.closeDocument();
      }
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

  private resolveProfileEffortForOverlay(
    profile: { readonly id: string; readonly defaultEffort?: string; readonly supportedEfforts: readonly string[] } | undefined,
    preferredEffort?: string | null,
  ): string | null {
    if (!profile || profile.supportedEfforts.length === 0) return null;
    if (preferredEffort && profile.supportedEfforts.includes(preferredEffort)) {
      return preferredEffort;
    }
    if (
      profile.id === this.state.activeModel.profileId &&
      this.state.activeModel.reasoningEffort !== undefined &&
      profile.supportedEfforts.includes(this.state.activeModel.reasoningEffort)
    ) {
      return this.state.activeModel.reasoningEffort;
    }
    return profile.defaultEffort ?? profile.supportedEfforts[0] ?? null;
  }

  private async refreshOverlayData(kind: TuiOverlayKind): Promise<void> {
    if (this.disposed || this.state.overlay?.kind !== kind) return;
    const mindReqSeq = kind === "mind" ? ++this.mindOverlayRefreshSeq : this.mindOverlayRefreshSeq;
    try {
      switch (kind) {
        case "models": {
          const profiles = this.host.listModels();
          const activeIdx = profiles.findIndex((p) => p.id === this.state.activeModel.profileId);
          const selectedIndex = activeIdx >= 0 ? activeIdx : 0;
          const selected = profiles[selectedIndex];
          const selectedModelEffort = this.resolveProfileEffortForOverlay(selected);
          this.dispatchLocal({
            type: "patch_overlay",
            patch: {
              modelProfiles: profiles,
              selectedIndex,
              selectedModelEffort,
            },
          });
          break;
        }

        case "plugins":
          this.state = { ...this.state, plugins: this.host.listPlugins() };
          this.renderNow();
          break;

        case "mind": {
          const mind = this.ports.getMind();
          if (!mind) {
            this.dispatchLocal({
              type: "patch_overlay",
              patch: { mindOverview: null, mindDocuments: [], selectedIndex: 0 },
            });
            break;
          }
          const [mindOverview, docsResult] = await Promise.all([
            mind.getOverview(),
            mind.listDocuments
              ? mind.listDocuments().then(
                  (docs) => ({ ok: true as const, docs }),
                  (err: unknown) => ({
                    ok: false as const,
                    error: err instanceof Error ? err.message : String(err),
                  }),
                )
              : Promise.resolve({ ok: true as const, docs: [] as const }),
          ]);
          if (
            this.disposed ||
            mindReqSeq !== this.mindOverlayRefreshSeq ||
            this.state.overlay?.kind !== "mind"
          ) {
            return;
          }
          const latestOverlay = this.state.overlay;
          const currentSelected = latestOverlay.selectedIndex;
          const currentSelectedDocId =
            currentSelected >= 4
              ? latestOverlay.mindDocuments[currentSelected - 4]?.id ?? null
              : null;
          const mindDocuments = docsResult.ok ? docsResult.docs : [];
          const maxIndex = Math.max(0, 4 + mindDocuments.length - 1);
          let nextSelected = Math.min(currentSelected, maxIndex);
          if (currentSelected >= 4 && currentSelectedDocId) {
            const matchedIdx = mindDocuments.findIndex((d) => d.id === currentSelectedDocId);
            if (matchedIdx >= 0) {
              nextSelected = 4 + matchedIdx;
            }
          }
          const nextStatusLine = !docsResult.ok
            ? `读取文档清单失败：${docsResult.error}`
            : latestOverlay.statusLine?.startsWith("读取文档清单失败：")
              ? null
              : latestOverlay.statusLine;
          this.dispatchLocal({
            type: "patch_overlay",
            patch: {
              mindOverview,
              mindDocuments,
              selectedIndex: nextSelected,
              statusLine: nextStatusLine,
            },
          });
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
      if (this.disposed || this.state.overlay?.kind !== kind) return;
      if (kind === "mind" && mindReqSeq !== this.mindOverlayRefreshSeq) return;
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
    if (ov.kind === "models") count = ov.modelProfiles.length;
    else if (ov.kind === "plugins") count = this.state.plugins.length;
    else if (ov.kind === "mind") count = ov.mindOverview ? 4 + ov.mindDocuments.length : 0;
    else if (ov.kind === "mcp") count = ov.mcpServers.length;
    else if (ov.kind === "herdr") count = ov.herdrOverview?.terminals.length ?? 0;
    else if (ov.kind === "scheduler") count = ov.schedulerRules.length;
    if (count === 0) return;

    const next = (ov.selectedIndex + delta + count) % count;
    if (ov.kind === "models") {
      const nextProfile = ov.modelProfiles[next];
      const nextEffort = this.resolveProfileEffortForOverlay(nextProfile);
      this.dispatchLocal({
        type: "patch_overlay",
        patch: {
          selectedIndex: next,
          selectedModelEffort: nextEffort,
          statusLine: null,
        },
      });
      return;
    }
    this.dispatchLocal({ type: "patch_overlay", patch: { selectedIndex: next, statusLine: null } });
  }

  private async handleOverlayAction(action: string): Promise<void> {
    const ov = this.state.overlay;
    if (!ov) return;

    try {
      switch (ov.kind) {
        case "models": {
          const profiles = ov.modelProfiles;
          const selected = profiles[ov.selectedIndex];
          if (action === "r") {
            const prevSelectedId = selected?.id;
            const prevEffort = ov.selectedModelEffort;
            const reloaded = await this.host.reloadModels({ channel: "cli" });
            const preservedIdx = prevSelectedId
              ? reloaded.findIndex((p) => p.id === prevSelectedId)
              : -1;
            const activeIdx = reloaded.findIndex((p) => p.id === this.state.activeModel.profileId);
            const nextIdx = preservedIdx >= 0 ? preservedIdx : activeIdx >= 0 ? activeIdx : 0;
            const nextSelected = reloaded[nextIdx];
            const nextEffort = this.resolveProfileEffortForOverlay(nextSelected, prevEffort);
            this.dispatchLocal({
              type: "patch_overlay",
              patch: {
                modelProfiles: reloaded,
                selectedIndex: nextIdx,
                selectedModelEffort: nextEffort,
                statusLine: `已重载 ${reloaded.length} 个模型档案`,
              },
            });
            break;
          }
          if (!selected) break;
          if (action === "left" || action === "right" || action === "tab") {
            const efforts = selected.supportedEfforts;
            if (efforts.length === 0) {
              this.dispatchLocal({
                type: "patch_overlay",
                patch: { statusLine: `${selected.label} 不支持调节思考档位` },
              });
              break;
            }
            const curIdx = ov.selectedModelEffort ? efforts.indexOf(ov.selectedModelEffort) : -1;
            const step = action === "left" ? -1 : 1;
            const nextIdx =
              curIdx === -1 ? 0 : (curIdx + step + efforts.length) % efforts.length;
            this.dispatchLocal({
              type: "patch_overlay",
              patch: {
                selectedModelEffort: efforts[nextIdx] ?? null,
                statusLine: null,
              },
            });
          } else if (action === "enter" || action === "space") {
            if (!selected.apiKeyConfigured) {
              const missing =
                selected.missingEnvVars.length > 0
                  ? `（缺少 ${selected.missingEnvVars.join(", ")}）`
                  : "";
              this.dispatchLocal({
                type: "patch_overlay",
                patch: { statusLine: `无法切换：${selected.label} 未配置密钥${missing}` },
              });
              break;
            }
            const chosenEffort =
              selected.supportedEfforts.length > 0
                ? (ov.selectedModelEffort ?? selected.defaultEffort)
                : undefined;
            const wasBusy = isHostBusy(this.state);
            const switchPromise = this.host.switchModel(selected.id, chosenEffort, {
              channel: "cli",
            });
            if (wasBusy) {
              this.dispatchLocal({ type: "close_overlay" });
              const overflow = getModelWindowOverflowInfo(
                estimateCurrentContextTokens(this.state),
                selected,
              );
              const overflowSuffix = overflow.overflows
                ? "（⚠ 当前上下文可能超出窗口，生效后请先执行 /compact）"
                : "";
              this.setTransientNote(
                `模型切换已排队（${selected.label}${chosenEffort ? ` · ${chosenEffort}` : ""}），将在当前回合结束后生效${overflowSuffix}`,
                overflow.overflows ? 4_500 : 3_000,
              );
              switchPromise.catch((err) => {
                this.dispatchLocal({
                  type: "append_error",
                  summary: err instanceof Error ? err.message : String(err),
                  nowMs: this.clock.now(),
                });
              });
            } else {
              await switchPromise;
              this.dispatchLocal({ type: "close_overlay" });
            }
          }
          break;
        }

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
          }
          break;
        }

        case "mind": {
          const mind = this.ports.getMind();
          if (!mind || !ov.mindOverview) return;
          if (action === "space" && ov.selectedIndex < 4) {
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
          } else if (action === "enter" && ov.selectedIndex >= 4) {
            const doc = ov.mindDocuments[ov.selectedIndex - 4];
            if (!doc) return;
            await this.mindDocController.openDocument(doc.id, doc.title);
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
      if (this.disposed || this.state.overlay?.kind !== ov.kind) return;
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
      if (this.disposed || this.state.overlay?.kind !== ov.kind) return;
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

  private async requestExit(immediate = false): Promise<void> {
    if (this.exitInProgress) {
      if (immediate) {
        this.skipExitAnimation();
      }
      return;
    }
    this.exitInProgress = true;
    const preparePromise = Promise.resolve()
      .then(() => this.onPrepareExit?.())
      .catch(() => undefined);

    if (!immediate && !this.state.reducedMotion && this.state.lifecycleStage !== "booting") {
      const now = this.clock.now();
      this.state = reduceLocalAction(this.state, {
        type: "set_lifecycle_stage",
        stage: "exiting",
        startedAtMs: now,
      });
      this.restartAnimationLoop();
      this.renderNow();
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          this.stopExitAnimTimer?.();
          this.stopExitAnimTimer = null;
          if (this.resolveExitAnim === done) {
            this.resolveExitAnim = null;
          }
          resolve();
        };
        this.resolveExitAnim = done;
        this.stopExitAnimTimer = this.clock.setTimeout(done, TUI_MOTION.exitDissolveMs);
      });
    }

    await preparePromise;
    await this.dispose();
    if (this.onExit) {
      await this.onExit();
    }
  }
}
