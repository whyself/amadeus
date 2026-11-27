import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HostState } from "../../src/host/types.ts";
import type { HerdrPluginHandle } from "../../src/plugins/herdr/types.ts";
import type { SessionEvent } from "../../src/session/types.ts";
import { bindHerdrPort } from "../../src/tui/app.ts";
import {
  AMADEUS_LOGO_MASK,
  computeFooterGlyphFrame,
  computeSweepLogoCells,
} from "../../src/tui/brand/logo.ts";
import { arbitrateKeyPress } from "../../src/tui/control/arbiter.ts";
import { getTuiTheme, TUI_THEME_IDS } from "../../src/tui/design/tokens.ts";
import { parseHdropBytes } from "../../src/tui/platform/clipboard-worker.ts";
import { encodeDibToPng } from "../../src/tui/platform/dib-png.ts";
import { parseWindowsLnkTarget } from "../../src/tui/platform/lnk.ts";
import {
  createFileHistoryStore,
  createFilePreferencesStore,
} from "../../src/tui/platform/storage.ts";
import {
  buildMindSyncProgressBar,
  createInitialTuiState,
  formatMindSyncMessageText,
  hasRunningMindSync,
  hydrateHistoryIntoState,
  isHostBusy,
  reduceHostEvent,
  reduceLocalAction,
  selectFooterViewModel,
  shouldAutoAllowApproval,
} from "../../src/tui/state/reducer.ts";
import {
  buildApprovalMemoryKey,
  extractTriggerAtQuery,
  hasLinkHostMismatch,
  sanitizeUntrustedText,
  shouldFoldPaste,
  validateOpenableUrl,
} from "../../src/tui/state/sanitize.ts";

function makeHostState(overrides?: Partial<HostState>): HostState {
  return {
    sessionId: "main",
    activeSegment: 1,
    activeSegmentFile: "seg-0001.jsonl",
    status: "ready",
    queuedTurns: 0,
    permissionMode: "default",
    prefixHash: null,
    pendingPrefixRefresh: null,
    modelId: "test-model",
    pendingApprovals: [],
    tools: [],
    commands: [],
    plugins: [],
    ...overrides,
  };
}

function buildUnicodeLnkFixture(targetPath: string): Uint8Array {
  const utf16Target = Buffer.from(`${targetPath}\0`, "utf16le");
  const linkInfoHeaderSize = 36;
  const linkInfoSize = linkInfoHeaderSize + utf16Target.length;
  const total = 76 + linkInfoSize;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x4c, true);
  view.setUint32(20, 0x02 | 0x80, true);
  view.setUint32(76, linkInfoSize, true);
  view.setUint32(80, linkInfoHeaderSize, true);
  view.setUint32(84, 0x01, true);
  view.setUint32(104, linkInfoHeaderSize, true);
  view.setUint32(108, 0, true);
  buf.set(utf16Target, 76 + linkInfoHeaderSize);
  return buf;
}

function buildDibFixture(width: number, height: number, bitCount: 24 | 32): Uint8Array {
  const rowStride = ((width * bitCount + 31) >>> 5) * 4;
  const buf = new Uint8Array(40 + rowStride * height);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 40, true);
  view.setInt32(4, width, true);
  view.setInt32(8, height, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, bitCount, true);
  view.setUint32(16, 0, true);
  buf[40] = 0xff;
  buf[41] = 0x5c;
  buf[42] = 0x26;
  if (bitCount === 32) {
    buf[43] = 0xff;
  }
  return buf;
}

function buildWideHdropFixture(paths: readonly string[]): Uint8Array {
  const encoded = Buffer.from(`${paths.join("\0")}\0\0`, "utf16le");
  const buf = new Uint8Array(20 + encoded.length);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 20, true);
  view.setUint32(16, 1, true);
  buf.set(encoded, 20);
  return buf;
}

describe("TUI 视觉令牌与品牌动画纯函数", () => {
  test("三套主题齐全，斜扫高光与底注呼吸按帧生成且在降动效下静止", () => {
    expect(AMADEUS_LOGO_MASK.length).toBe(10);
    for (const id of TUI_THEME_IDS) {
      const theme = getTuiTheme(id);
      const midSweep = computeSweepLogoCells(theme, 1200, false);
      const highlighted = midSweep.filter(
        (c) => c.color !== null && c.color !== theme.ink,
      );
      expect(highlighted.length).toBeGreaterThan(0);

      const reduced = computeSweepLogoCells(theme, 1200, true);
      const reducedHighlighted = reduced.filter(
        (c) => c.color !== null && c.color !== theme.ink,
      );
      expect(reducedHighlighted.length).toBe(0);

      expect(computeFooterGlyphFrame(theme, "idle", 0, false).color).toBe(theme.inkMuted);
      expect(computeFooterGlyphFrame(theme, "approval", 0, false).color).toBe(theme.warning);
      expect(computeFooterGlyphFrame(theme, "error", 0, false).color).toBe(theme.danger);
      expect(computeFooterGlyphFrame(theme, "running", 300, true).color).toBe(theme.accent);
    }
  });
});

describe("TUI 文本清洗、URL 安全判定与粘贴折叠", () => {
  test("剥离 CSI/OSC/CR/C1 控制字符并保留换行与制表符", () => {
    const dirty = "\u001b[31mHello\u001b[0m\t\u001b]8;;https://evil.test\u0007Link\u001b]8;;\u0007\rWorld\u0085\nNext";
    expect(sanitizeUntrustedText(dirty)).toBe("Hello\tLinkWorld\nNext");
  });

  test("仅放行 HTTPS 与回环 HTTP，拦截内嵌凭据与伪装域名", () => {
    expect(validateOpenableUrl("https://example.com/docs").ok).toBe(true);
    expect(validateOpenableUrl("http://127.0.0.1:8080/cb").ok).toBe(true);
    expect(validateOpenableUrl("http://localhost:3000/auth").ok).toBe(true);
    expect(validateOpenableUrl("http://example.com/insecure").ok).toBe(false);
    expect(validateOpenableUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateOpenableUrl("https://user:pass@example.com/").ok).toBe(false);

    expect(hasLinkHostMismatch("https://github.com/org", "https://evil.example/phish").mismatch).toBe(
      true,
    );
    expect(hasLinkHostMismatch("https://github.com/org", "https://www.github.com/org").mismatch).toBe(
      false,
    );
    expect(hasLinkHostMismatch("查看文档", "https://example.com/docs").mismatch).toBe(false);
  });

  test("长粘贴折叠与 @ / 触发词提取", () => {
    const shortText = "line1\nline2";
    expect(shouldFoldPaste(shortText).shouldFold).toBe(false);
    const manyLines = Array.from({ length: 15 }, (_, i) => `row-${i}`).join("\n");
    expect(shouldFoldPaste(manyLines)).toEqual({ shouldFold: true, lineCount: 15 });

    expect(extractTriggerAtQuery("/her", 4)).toEqual({
      mode: "slash",
      query: "her",
      tokenStart: 0,
      tokenEnd: 4,
    });
    expect(extractTriggerAtQuery("请看 @src\\app", 11)).toEqual({
      mode: "at",
      query: "src\\app",
      tokenStart: 3,
      tokenEnd: 11,
    });
    expect(extractTriggerAtQuery("foo@bar.com", 11).mode).toBeNull();
  });
});

describe("TUI 投影器、历史回放与按键仲裁", () => {
  test("历史回放与实时事件投影，审批会话放行记忆仅对非强制且允许记忆的请求生效", () => {
    const base = createInitialTuiState({
      hostState: makeHostState(),
      nativeWebSearch: true,
    });
    const history: readonly SessionEvent[] = [
      {
        id: "e1",
        parentId: null,
        seq: 1,
        ts: "2026-11-26T00:00:00.000Z",
        type: "user_message",
        channel: "cli",
        content: "hi",
        attachedPaths: ["C:\\docs\\plan.md"],
      },
      {
        id: "e2",
        parentId: "e1",
        seq: 2,
        ts: "2026-11-26T00:00:01.000Z",
        type: "assistant_message",
        content: "hello",
        stopReason: "stop",
      },
      {
        id: "e3",
        parentId: "e2",
        seq: 3,
        ts: "2026-11-26T00:00:02.000Z",
        type: "tool_result",
        callId: "c1",
        toolName: "read_file",
        content: "ok",
        isError: false,
        durationMs: 12,
      },
    ];
    let state = hydrateHistoryIntoState(base, history);
    expect(state.messages).toHaveLength(3);
    expect(state.splashDismissed).toBe(true);

    state = reduceHostEvent(
      state,
      {
        type: "context_relieved",
        result: { action: "tool_cleared", clearedUpToSeq: 3, savedTokens: 1200 },
      },
      1000,
    );
    const lastMsg = state.messages[state.messages.length - 1];
    expect(lastMsg?.kind).toBe("compaction");
    if (lastMsg?.kind === "compaction") {
      expect(lastMsg.summary).toContain("1200");
    }

    const memKey = buildApprovalMemoryKey("write_file", undefined, "abc123");
    state = reduceLocalAction(state, { type: "remember_approval", key: memKey });
    expect(
      shouldAutoAllowApproval(state, {
        callId: "c-write-1",
        toolName: "write_file",
        argumentsJson: '{"path":"C:\\\\tmp\\\\a.txt"}',
        targetDigest: "abc123",
        args: { path: "C:\\tmp\\a.txt" },
        riskLevel: "local_write",
        concurrencySafe: false,
        reasons: ["write"],
        forced: false,
        sessionMemoryAllowed: true,
      }),
    ).toBe(true);
    expect(
      shouldAutoAllowApproval(state, {
        callId: "c-write-2",
        toolName: "write_file",
        argumentsJson: '{"path":"C:\\\\tmp\\\\a.txt"}',
        targetDigest: "abc123",
        args: { path: "C:\\tmp\\a.txt" },
        riskLevel: "local_write",
        concurrencySafe: false,
        reasons: ["forced"],
        forced: true,
        sessionMemoryAllowed: true,
      }),
    ).toBe(false);

    const footer = selectFooterViewModel(state, 1000);
    expect(footer.modelLabel).toBe("test-model");
    expect(footer.showWebSearch).toBe(true);
    expect(footer.permissionLabel).toBe("确认模式");
  });

  test("按键仲裁覆盖 Ctrl+C 三段分级、队列取回、插话与浮层优先级", () => {
    const idleState = createInitialTuiState({ hostState: makeHostState() });
    expect(
      arbitrateKeyPress(
        { name: "c", ctrl: true, meta: false, shift: false },
        {
          state: idleState,
          composerText: "draft",
          cursorAtStart: false,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "clear_composer" });

    const arm = arbitrateKeyPress(
      { name: "c", ctrl: true, meta: false, shift: false },
      {
        state: idleState,
        composerText: "",
        cursorAtStart: true,
        cursorAtFirstLine: true,
        cursorAtLastLine: true,
        nowMs: 1000,
      },
    );
    expect(arm.kind).toBe("arm_exit");

    const armedState = reduceLocalAction(idleState, { type: "arm_exit", untilMs: 2500 });
    expect(
      arbitrateKeyPress(
        { name: "c", ctrl: true, meta: false, shift: false },
        {
          state: armedState,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1800,
        },
      ),
    ).toEqual({ kind: "exit" });

    const queuedState = reduceLocalAction(
      { ...idleState, hostStatus: "running" },
      {
        type: "enqueue_local",
        message: { id: "q1", text: "follow up", attachments: [], foldedPastes: [] },
      },
    );
    expect(
      arbitrateKeyPress(
        { name: "up", ctrl: false, meta: false, shift: false },
        {
          state: queuedState,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 2000,
        },
      ),
    ).toEqual({ kind: "pop_queued_to_composer" });

    expect(
      arbitrateKeyPress(
        { name: "return", ctrl: true, meta: false, shift: false },
        {
          state: queuedState,
          composerText: "urgent",
          cursorAtStart: false,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 2000,
        },
      ),
    ).toEqual({ kind: "submit_interrupt" });

    const overlayState = reduceLocalAction(queuedState, { type: "open_overlay", kind: "mcp" });
    expect(
      arbitrateKeyPress(
        { name: "escape", ctrl: false, meta: false, shift: false },
        {
          state: overlayState,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 2000,
        },
      ),
    ).toEqual({ kind: "overlay_close" });
  });
});

describe("TUI Windows 平台纯 TS 编解码与本地持久化", () => {
  test("解析 .lnk 快捷方式、DIB 24/32-bit 编码为 PNG 与 CF_HDROP 文件列表", () => {
    const lnkBytes = buildUnicodeLnkFixture("C:\\Users\\Alice\\Desktop\\设计稿.md");
    expect(parseWindowsLnkTarget(lnkBytes)).toBe("C:\\Users\\Alice\\Desktop\\设计稿.md");

    const png24 = encodeDibToPng(buildDibFixture(2, 2, 24));
    expect(png24).not.toBeNull();
    expect(Array.from(png24!.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

    const png32 = encodeDibToPng(buildDibFixture(4, 3, 32));
    expect(png32).not.toBeNull();
    expect(Array.from(png32!.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

    const hdrop = buildWideHdropFixture(["C:\\a.txt", "D:\\pics\\shot.png"]);
    expect(parseHdropBytes(hdrop)).toEqual(["C:\\a.txt", "D:\\pics\\shot.png"]);
  });

  test("主题偏好与输入历史原子读写", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-tui-store-"));
    try {
      const prefStore = createFilePreferencesStore(tmpDir);
      expect((await prefStore.load()).themeId).toBe("paper");
      await prefStore.save({ themeId: "cobalt" });
      expect((await prefStore.load()).themeId).toBe("cobalt");

      const historyStore = createFileHistoryStore(tmpDir);
      expect(await historyStore.load()).toEqual([]);
      await historyStore.save(["first", "second"]);
      expect(await historyStore.load()).toEqual(["first", "second"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("bindHerdrPort 过滤已退出的 finished 历史终端，仅保留存活终端", () => {
    const mockHandle: Pick<HerdrPluginHandle, "getSnapshot"> = {
      getSnapshot: () => ({
        connected: true,
        machines: [{ name: "local", state: "connected" }],
        spaces: [],
        terminals: [
          {
            address: "t5v",
            terminalInstanceId: "inst-live",
            machine: "local",
            name: "t5v",
            agent: "codex",
            cwd: "D:\\Projects\\blog",
            state: "live",
            status: "idle",
            turn: 1,
            managedByAmadeus: true,
            managedByCurrentSession: true,
            chatTranscriptSupported: true,
          },
          {
            address: "t5w",
            terminalInstanceId: "inst-finished",
            machine: "local",
            name: "t5w",
            cwd: "D:\\Projects\\blog",
            state: "finished",
            turn: 0,
            managedByAmadeus: false,
            managedByCurrentSession: false,
            chatTranscriptSupported: false,
          },
        ],
        templates: [],
        programs: [],
        updatedAtMs: 1_000,
      }),
    };
    const port = bindHerdrPort(() => mockHandle as HerdrPluginHandle);
    const overview = port?.getOverview();
    expect(overview?.terminals.map((t) => t.address)).toEqual(["t5v"]);
  });

  test("mind.sync_progress 原地更新进度行、不阻断主会话且覆盖 manual / sealed_auto / failed", () => {
    expect(buildMindSyncProgressBar(2, 4)).toBe("██░░");
    expect(buildMindSyncProgressBar(4, 4)).toBe("████");

    let state = createInitialTuiState({ hostState: makeHostState() });
    state = reduceHostEvent(
      state,
      {
        type: "plugin_event",
        source: "mind",
        topic: "mind.sync_progress",
        payload: {
          syncId: "mind-sync-1",
          mode: "manual",
          phase: "daydream",
          batchIndex: 2,
          totalBatches: 4,
          processedBatches: 1,
          appliedOps: 1,
          skippedDuplicates: 0,
          cursor: "seg1#4",
        },
      },
      1000,
    );
    expect(state.messages).toHaveLength(1);
    expect(hasRunningMindSync(state)).toBe(true);
    expect(isHostBusy(state)).toBe(false);
    const msg1 = state.messages[0];
    expect(msg1?.kind).toBe("mind_sync");
    if (msg1?.kind === "mind_sync") {
      expect(formatMindSyncMessageText(msg1)).toBe("记忆整理中 · [██░░] 第 2/4 批");
    }

    state = reduceHostEvent(
      state,
      {
        type: "plugin_event",
        source: "mind",
        topic: "mind.sync_progress",
        payload: {
          syncId: "mind-sync-1",
          mode: "manual",
          phase: "external_sync",
          processedBatches: 4,
          appliedOps: 3,
          skippedDuplicates: 1,
          cursor: "seg2#12",
        },
      },
      1500,
    );
    expect(state.messages).toHaveLength(1);
    if (state.messages[0]?.kind === "mind_sync") {
      expect(formatMindSyncMessageText(state.messages[0])).toBe("正在核对外部历史…");
    }

    state = reduceHostEvent(
      state,
      {
        type: "plugin_event",
        source: "mind",
        topic: "mind.sync_progress",
        payload: {
          syncId: "mind-sync-1",
          mode: "manual",
          phase: "completed",
          processedBatches: 4,
          appliedOps: 3,
          skippedDuplicates: 1,
          cursor: "seg2#12",
          externalIndexed: 5,
        },
      },
      2000,
    );
    expect(state.messages).toHaveLength(1);
    expect(hasRunningMindSync(state)).toBe(false);
    if (state.messages[0]?.kind === "mind_sync") {
      expect(formatMindSyncMessageText(state.messages[0])).toBe(
        "记忆整理完成 · 处理 4 批，应用 3 项变更，游标 seg2#12，外部同步 5 篇",
      );
    }

    state = reduceHostEvent(
      state,
      {
        type: "plugin_event",
        source: "mind",
        topic: "mind.sync_progress",
        payload: {
          syncId: "mind-sync-2",
          mode: "sealed_auto",
          phase: "failed",
          processedBatches: 0,
          appliedOps: 0,
          skippedDuplicates: 0,
          cursor: null,
          error: "\u001b[31m模型超时\u001b[0m",
        },
      },
      2500,
    );
    expect(state.messages).toHaveLength(2);
    if (state.messages[1]?.kind === "mind_sync") {
      expect(formatMindSyncMessageText(state.messages[1])).toBe("后台记忆整理失败 · 模型超时");
    }

    state = reduceHostEvent(
      state,
      {
        type: "plugin_event",
        source: "mind",
        topic: "mind.sync_progress",
        payload: {
          syncId: "mind-sync-3",
          mode: "manual",
          phase: "daydream",
          batchIndex: 1,
          totalBatches: 3,
          processedBatches: 0,
          appliedOps: 0,
          skippedDuplicates: 0,
          cursor: null,
        },
      },
      3000,
    );
    expect(hasRunningMindSync(state)).toBe(true);
    state = reduceHostEvent(
      state,
      {
        type: "plugin_changed",
        pluginName: "mind",
        action: "disabled",
      },
      3100,
    );
    expect(hasRunningMindSync(state)).toBe(false);
    const disabledItem = state.messages[2];
    expect(disabledItem?.kind).toBe("mind_sync");
    if (disabledItem?.kind === "mind_sync") {
      expect(disabledItem.phase).toBe("failed");
      expect(formatMindSyncMessageText(disabledItem)).toBe("记忆整理失败 · Mind 插件已停用");
    }

    const hydratedWithLive = hydrateHistoryIntoState(state, []);
    expect(hydratedWithLive.messages.filter((m) => m.kind === "mind_sync")).toHaveLength(3);
  });
});
