import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildTuiPathPolicy,
  resolveInitialPermissionMode,
  resolveScratchDir,
  resolveTuiDataPaths,
} from "../../scripts/tui.ts";
import { emptyUsage, evaluatePathAccess } from "../../src/index.ts";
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
import {
  BRAILLE_SPINNER_FRAMES,
  computeAutoscrollStep,
  computeBootParticleCells,
  computeExitParticleCells,
  computeFineProgressTrackCells,
  computeSpinnerGlyph,
  computeThinkingShimmerCells,
  computeWordmarkFrames,
  renderThinkingLineStyledText,
} from "../../src/tui/design/animation.ts";
import { getTuiTheme, TUI_THEME_IDS } from "../../src/tui/design/tokens.ts";
import { RGBA, TextAttributes } from "@opentui/core";
import {
  encodeUtf16LeNullTerminated,
  parseHdropBytes,
} from "../../src/tui/platform/clipboard-worker.ts";
import { encodeDibToPng } from "../../src/tui/platform/dib-png.ts";
import { parseWindowsLnkTarget } from "../../src/tui/platform/lnk.ts";
import {
  createFileHistoryStore,
  createFilePreferencesStore,
} from "../../src/tui/platform/storage.ts";
import {
  buildTerminalAttentionSequence,
  buildTerminalThemeOscSequence,
  classifyHexBackgroundScheme,
  openSafeExternalUrl,
  resetTerminalThemeOscColors,
  TERMINAL_THEME_OSC_RESET,
  writeTerminalAttentionAlert,
  writeTerminalThemeOscColors,
} from "../../src/tui/platform/windows.ts";
import {
  extractBareUrlMatches,
  formatToolGroupCompactSummary,
  linkifyMarkdownInlineSpans,
  normalizeMarkdownDisplayText,
} from "../../src/tui/ui/primitives.ts";
import { computeMessageWindowSlice } from "../../src/tui/views/main-view.ts";
import { getModelWindowOverflowInfo } from "../../src/tui/views/panels/model-panel.ts";
import {
  buildMindSyncProgressBar,
  createInitialTuiState,
  estimateCurrentContextTokens,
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
  expandFoldedPastesLiteral,
  extractTriggerAtQuery,
  findFoldedPasteAtBackspace,
  hasLinkHostMismatch,
  sanitizeThinkingSummary,
  sanitizeUntrustedText,
  shouldFoldPaste,
  validateOpenableUrl,
} from "../../src/tui/state/sanitize.ts";

function makeHostState(overrides?: Partial<HostState>): HostState {
  const modelId = overrides?.modelId ?? "test-model";
  return {
    sessionId: "main",
    activeSegment: 1,
    activeSegmentFile: "seg-0001.jsonl",
    status: "ready",
    queuedTurns: 0,
    permissionMode: "default",
    prefixHash: null,
    pendingPrefixRefresh: null,
    modelId,
    activeModel: {
      profileId: "default",
      label: modelId,
      modelId,
      supportedEfforts: [],
      contextWindow: 128_000,
      maxOutputTokens: 4_096,
      nativeWebSearch: false,
    },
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
      expect(theme.selectionBg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(theme.selectionFg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(theme.selectionBg).not.toBe(theme.selectionFg);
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

  test("本机安全图片与文档放行，严格拒绝可执行脚本、UNC 共享、远程 file:// 与不存在文件", async () => {
    const winPng = validateOpenableUrl("C:\\Users\\alice\\Desktop\\blog_local_moment.png");
    expect(winPng.ok).toBe(true);
    expect(winPng.kind).toBe("local_file");
    expect(winPng.localFilePath).toBe("C:\\Users\\alice\\Desktop\\blog_local_moment.png");
    expect(winPng.normalizedUrl).toBe("file:///C:/Users/alice/Desktop/blog_local_moment.png");
    expect(hasLinkHostMismatch("https://example.com", winPng.normalizedUrl!).mismatch).toBe(false);

    const winCnSpace = validateOpenableUrl("D:/资料 目录/产品 说明.pdf");
    expect(winCnSpace.ok).toBe(true);
    expect(winCnSpace.kind).toBe("local_file");
    expect(winCnSpace.localFilePath).toBe("D:\\资料 目录\\产品 说明.pdf");

    const fileUri = validateOpenableUrl("file:///C:/Users/alice/Desktop/%E6%88%AA%E5%9B%BE%201.png");
    expect(fileUri.ok).toBe(true);
    expect(fileUri.kind).toBe("local_file");
    expect(fileUri.localFilePath).toBe("C:\\Users\\alice\\Desktop\\截图 1.png");

    const posixMd = validateOpenableUrl("/tmp/notes/readme.md");
    expect(posixMd.ok).toBe(true);
    expect(posixMd.kind).toBe("local_file");
    expect(posixMd.localFilePath).toBe("/tmp/notes/readme.md");

    for (const bad of [
      "C:\\Users\\alice\\Desktop\\evil.exe",
      "C:\\Users\\alice\\Desktop\\run.ps1",
      "C:\\Users\\alice\\Desktop\\run.bat",
      "C:\\Users\\alice\\Desktop\\run.cmd",
      "C:\\Users\\alice\\Desktop\\run.lnk",
      "C:\\Users\\alice\\Desktop\\script.js",
      "C:\\Users\\alice\\Desktop\\pic.png:evil.exe",
      "C:\\Users\\alice\\Desktop\\pic.png.",
      "C:\\Users\\alice\\Desktop\\pic.png ",
      "C:\\Users\\alice\\Desktop\\pic.png\n",
      "C:\\Users\\alice\\Desktop\\pic_\uD800.png",
      "\\\\evil-server\\share\\shot.png",
      "//evil-server/share/shot.png",
      "\\/evil-server\\share\\shot.png",
      "/\\evil-server\\share\\shot.png",
      "file://evil-server/share/shot.png",
      "file:////evil-server/share/shot.png",
      "file:///C:/Users/alice/Desktop/pic.png?",
      "file:///C:/Users/alice/Desktop/pic.png?foo=bar",
      "relative/path/shot.png",
    ]) {
      expect(validateOpenableUrl(bad).ok).toBe(false);
    }

    const paperTheme = getTuiTheme("paper");
    const localSpans = linkifyMarkdownInlineSpans(
      [
        {
          text: "截图",
          code: false,
          link: { url: "C:\\Users\\alice\\Desktop\\blog_local_moment.png" },
        },
      ],
      paperTheme,
    );
    expect(localSpans).toHaveLength(1);
    expect(localSpans[0]?.link).toBeUndefined();
    expect(localSpans[0]?.target).toBe(
      JSON.stringify({ text: "截图", url: "C:\\Users\\alice\\Desktop\\blog_local_moment.png" }),
    );
    expect(((localSpans[0]?.attributes ?? 0) & TextAttributes.UNDERLINE) !== 0).toBe(true);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-open-local-"));
    try {
      const missingPng = path.join(tmpDir, "missing.png");
      expect(await openSafeExternalUrl(missingPng)).toBe(false);
      expect(await openSafeExternalUrl(path.join(tmpDir, "bad.exe"))).toBe(false);
      expect(await openSafeExternalUrl("\\\\evil-server\\share\\shot.png")).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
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
    expect(extractTriggerAtQuery("/mind toggle s", 14)).toEqual({
      mode: "slash",
      query: "mind toggle s",
      tokenStart: 0,
      tokenEnd: 14,
    });
    expect(extractTriggerAtQuery("/theme cobalt", 9)).toEqual({
      mode: "slash",
      query: "theme co",
      tokenStart: 0,
      tokenEnd: 13,
    });
    expect(
      expandFoldedPastesLiteral("A [粘贴 2 行] B", [
        { token: "[粘贴 2 行]", fullText: "price $$100 $& $'" },
      ]),
    ).toBe("A price $$100 $& $' B");
    expect(extractTriggerAtQuery("请看 @src\\app", 11)).toEqual({
      mode: "at",
      query: "src\\app",
      tokenStart: 3,
      tokenEnd: 11,
    });
    expect(extractTriggerAtQuery("foo@bar.com", 11).mode).toBeNull();

    const pasteText = "prefix [粘贴 15 行] suffix";
    const tokenEnd = "prefix [粘贴 15 行]".length;
    expect(
      findFoldedPasteAtBackspace(pasteText, tokenEnd, [{ id: "p1", token: "[粘贴 15 行]" }]),
    ).toEqual({
      id: "p1",
      start: "prefix ".length,
      end: tokenEnd,
    });
    expect(
      findFoldedPasteAtBackspace(pasteText, pasteText.length, [{ id: "p1", token: "[粘贴 15 行]" }]),
    ).toBeNull();
  });
});

describe("TUI 投影器、历史回放与按键仲裁", () => {
  test("历史回放与实时事件投影，审批会话放行记忆仅对非强制且允许记忆的请求生效", () => {
    const base = createInitialTuiState({
      hostState: makeHostState(),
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
    expect(footer.permissionLabel).toBe("ask");

    const fullAccessFooter = selectFooterViewModel(
      { ...state, permissionMode: "full_access" },
      1000,
    );
    expect(fullAccessFooter.permissionLabel).toBe("full access");
    expect(fullAccessFooter.permissionTone).toBe("warning");

    const withNotice = reduceHostEvent(
      state,
      {
        type: "notification",
        notification: {
          source: "browser",
          level: "action_required",
          title: "请完成验证",
          body: "打开页面验证",
          metadata: { url: "https://example.com/login" },
        },
      },
      1500,
    );
    const noticeFooter = selectFooterViewModel(withNotice, 1500);
    expect(noticeFooter.alertItems.some((item) => item.text.includes("浏览器"))).toBe(false);

    const lastNotice = withNotice.messages[withNotice.messages.length - 1];
    expect(lastNotice?.kind).toBe("notice");
    if (lastNotice?.kind === "notice") {
      expect(lastNotice.expanded).toBe(true);
      const collapsed = reduceLocalAction(withNotice, {
        type: "toggle_message_expand",
        id: lastNotice.id,
      });
      const toggledItem = collapsed.messages.find((m) => m.id === lastNotice.id);
      expect(toggledItem?.kind === "notice" ? toggledItem.expanded : null).toBe(false);
    }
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

    expect(
      arbitrateKeyPress(
        { name: "c", ctrl: true, meta: false, shift: false },
        {
          state: idleState,
          composerText: "keep-me",
          cursorAtStart: false,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 2000,
          hasSelection: true,
        },
      ),
    ).toEqual({ kind: "copy_selection" });

    expect(
      arbitrateKeyPress(
        { name: "c", ctrl: true, meta: false, shift: true },
        {
          state: idleState,
          composerText: "keep-me",
          cursorAtStart: false,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 2000,
          hasSelection: true,
        },
      ),
    ).toEqual({ kind: "copy_selection" });

    expect(
      arbitrateKeyPress(
        { name: "escape", ctrl: false, meta: false, shift: false },
        {
          state: queuedState,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 2000,
          hasSelection: true,
        },
      ),
    ).toEqual({ kind: "clear_selection" });

    expect(
      arbitrateKeyPress(
        { name: "backspace", ctrl: false, meta: false, shift: false },
        {
          state: idleState,
          composerText: "[粘贴 15 行]",
          cursorAtStart: false,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 2000,
          hasFoldedPasteBeforeCursor: true,
        },
      ),
    ).toEqual({ kind: "remove_folded_paste" });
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

    const utf16 = encodeUtf16LeNullTerminated("你好A");
    expect(utf16.byteLength).toBe(8);
    expect(utf16[6]).toBe(0);
    expect(utf16[7]).toBe(0);
    expect(new TextDecoder("utf-16le").decode(utf16.subarray(0, 6))).toBe("你好A");
  });

  test("终端 OSC 10/11 同步、OSC 110/111 复位与深浅色分类在 TTY 下输出且非 TTY 安全跳过", () => {
    expect(buildTerminalThemeOscSequence("#1B1F24", "#F7F6F2")).toBe(
      "\x1b]10;rgb:1b/1f/24\x1b\\\x1b]11;rgb:f7/f6/f2\x1b\\",
    );
    expect(buildTerminalThemeOscSequence("bad", "#F7F6F2")).toBeNull();
    expect(classifyHexBackgroundScheme("#0F1420")).toBe("dark");
    expect(classifyHexBackgroundScheme("#F7F6F2")).toBe("light");
    expect(classifyHexBackgroundScheme("invalid")).toBeNull();

    const writes: string[] = [];
    const ttyStdout = {
      isTTY: true as const,
      write: (chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      },
    };
    const nonTtyStdout = {
      isTTY: false as const,
      write: (chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      },
    };

    expect(writeTerminalThemeOscColors(nonTtyStdout, "#1B1F24", "#F7F6F2")).toBe(false);
    expect(resetTerminalThemeOscColors(nonTtyStdout)).toBe(false);
    expect(writes).toEqual([]);

    expect(writeTerminalThemeOscColors(ttyStdout, "#1B1F24", "#F7F6F2")).toBe(true);
    expect(resetTerminalThemeOscColors(ttyStdout)).toBe(true);
    expect(writes).toEqual([
      "\x1b]10;rgb:1b/1f/24\x1b\\\x1b]11;rgb:f7/f6/f2\x1b\\",
      TERMINAL_THEME_OSC_RESET,
    ]);
  });

  test("终端 BEL 与 OSC 9/99 桌面通知转义控制字符防注入并遵守开关", () => {
    const osc9 = buildTerminalAttentionSequence({
      title: "定时\x1b]52;c;evil\x07提醒;标题",
      body: "第1行\n第2行\x07",
      protocol: "osc9",
    });
    expect(osc9.startsWith("\x07\x1b]9;")).toBe(true);
    expect(osc9.endsWith("\x07")).toBe(true);
    expect(osc9).not.toContain("52;c;evil");
    expect(osc9).not.toContain("\n");
    expect(osc9).toContain("定时提醒：标题 - 第1行 第2行");

    const osc99 = buildTerminalAttentionSequence({
      title: "Amadeus 提醒",
      body: "待确认操作",
      protocol: "osc99",
    });
    expect(osc99).toContain("\x1b]99;i=1:d=0:p=title;Amadeus 提醒\x1b\\");
    expect(osc99).toContain("\x1b]99;i=1:d=1:p=body;待确认操作\x1b\\");

    const written: string[] = [];
    const tty = {
      isTTY: true as const,
      write: (chunk: string | Uint8Array) => {
        written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      },
    };
    expect(
      writeTerminalAttentionAlert(
        tty,
        { title: "hi" },
        { AMADEUS_TUI_NOTIFICATIONS: "0" },
        { isTestRunner: false },
      ),
    ).toBe(false);
    expect(
      writeTerminalAttentionAlert(
        { isTTY: false, write: () => true },
        { title: "hi" },
        {},
        { isTestRunner: false },
      ),
    ).toBe(false);
    expect(writeTerminalAttentionAlert(tty, { title: "hi" }, { NODE_ENV: "production" })).toBe(
      false,
    );
    expect(
      writeTerminalAttentionAlert(
        tty,
        { title: "hi", body: "body" },
        {},
        { isTestRunner: false },
      ),
    ).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("\x1b]9;hi - body\x07");
  });

  test("TUI 默认数据目录收口到 ~/.amadeus 并通过路径策略保护敏感目录与配置文件", () => {
    const fakeHome = path.resolve("C:\\Users\\demo");
    const fakeLocalAppData = path.resolve("C:\\Users\\demo\\AppData\\Local");
    const defaults = resolveTuiDataPaths({
      argv: [],
      env: { LOCALAPPDATA: fakeLocalAppData },
      homeDir: fakeHome,
      platform: "win32",
    });
    expect(defaults.isCustomDataDir).toBe(false);
    expect(defaults.dataDir).toBe(path.join(fakeHome, ".amadeus"));
    expect(defaults.sessionDir).toBe(path.join(fakeHome, ".amadeus", "sessions", "main"));
    expect(defaults.tuiDataDir).toBe(path.join(fakeHome, ".amadeus", "tui"));
    expect(defaults.mcpConfigPath).toBe(path.join(fakeHome, ".amadeus", "mcp.json"));
    expect(defaults.pluginsConfigPath).toBe(path.join(fakeHome, ".amadeus", "plugins.yaml"));
    expect(defaults.mcpTokenPath).toBe(
      path.join(fakeLocalAppData, "Amadeus", "secrets", "mcp-auth.json"),
    );

    const customDir = path.resolve("C:\\tmp\\amadeus-custom");
    const custom = resolveTuiDataPaths({
      argv: ["--data-dir", customDir],
      env: { LOCALAPPDATA: fakeLocalAppData },
      homeDir: fakeHome,
      platform: "win32",
    });
    expect(custom.isCustomDataDir).toBe(true);
    expect(custom.dataDir).toBe(customDir);
    expect(custom.sessionDir).toBe(path.join(customDir, "sessions", "main"));
    expect(custom.mcpTokenPath).toBe(path.join(customDir, "secrets", "mcp-auth.json"));

    const policy = buildTuiPathPolicy(path.resolve("C:\\work"), defaults);
    expect(
      evaluatePathAccess(path.join(defaults.dataDir, "sessions", "main", "seg-0001.jsonl"), "read", policy)
        .decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(path.join(defaults.dataDir, "tui", "history.json"), "read", policy).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(path.join(defaults.dataDir, "mcp.json"), "read", policy).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(path.join(defaults.dataDir, "plugins.yaml"), "read", policy).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(
        path.join(defaults.dataDir, "browser-profile", "Default", "Local Storage", "leveldb", "state.ldb"),
        "read",
        policy,
      ).decision,
    ).toBe("deny");

    const customTokenInRoot = resolveTuiDataPaths({
      argv: [],
      env: {
        LOCALAPPDATA: fakeLocalAppData,
        AMADEUS_MCP_TOKEN_STORE: path.join(fakeHome, ".amadeus", "my-token.json"),
      },
      homeDir: fakeHome,
      platform: "win32",
    });
    const customTokenPolicy = buildTuiPathPolicy(
      path.join(fakeHome, ".amadeus"),
      customTokenInRoot,
    );
    expect(
      evaluatePathAccess(customTokenInRoot.mcpTokenPath, "read", customTokenPolicy).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(`${customTokenInRoot.mcpTokenPath}.lock`, "read", customTokenPolicy)
        .decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(
        `${customTokenInRoot.mcpTokenPath}.4321.a1b2c3d4.tmp`,
        "read",
        customTokenPolicy,
      ).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(
        path.join(fakeHome, ".amadeus", "downloads", "file.pdf"),
        "write",
        customTokenPolicy,
      ).decision,
    ).toBe("allow");

    const workDir = path.resolve("C:\\work");
    expect(resolveScratchDir(workDir, {})).toBe(path.join(workDir, ".tmp"));
    expect(resolveScratchDir(workDir, { AMADEUS_SCRATCH_DIR: "cache/tmp" })).toBe(
      path.join(workDir, "cache", "tmp"),
    );
    const customScratch = path.resolve("C:\\scratch-area");
    expect(resolveScratchDir(workDir, { AMADEUS_SCRATCH_DIR: customScratch })).toBe(customScratch);

    const scratchPolicy = buildTuiPathPolicy(workDir, defaults, undefined, customScratch);
    expect(
      evaluatePathAccess(path.join(workDir, ".tmp", "draft.md"), "write", scratchPolicy).decision,
    ).toBe("allow");
    expect(
      evaluatePathAccess(path.join(customScratch, "note.txt"), "write", scratchPolicy).decision,
    ).toBe("allow");

    const hostileScratchPolicy = buildTuiPathPolicy(
      workDir,
      defaults,
      undefined,
      path.join(defaults.dataDir, "sessions"),
    );
    expect(
      evaluatePathAccess(
        path.join(defaults.dataDir, "sessions", "main", "seg-0001.jsonl"),
        "write",
        hostileScratchPolicy,
      ).decision,
    ).toBe("deny");
  });

  test("expandFoldedPastesLiteral 单遍扫描展开，不误替换前段原文中的后续占位符", () => {
    const expanded = expandFoldedPastesLiteral("[粘贴 5 行] + [粘贴 5 行 #2]", [
      { token: "[粘贴 5 行]", fullText: "LITERAL_[粘贴 5 行 #2]_$$&" },
      { token: "[粘贴 5 行 #2]", fullText: "SECOND_BODY" },
    ]);
    expect(expanded).toBe("LITERAL_[粘贴 5 行 #2]_$$& + SECOND_BODY");
  });

  test("主题偏好与输入历史原子读写", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-tui-store-"));
    try {
      const prefStore = createFilePreferencesStore(tmpDir);
      expect((await prefStore.load()).themeId).toBe("paper");
      expect((await prefStore.load()).hasSavedTheme).toBe(false);
      await prefStore.save({ themeId: "obsidian", hasSavedTheme: false, desktopNotifications: false });
      const afterNotifyOnly = await prefStore.load();
      expect(afterNotifyOnly.hasSavedTheme).toBe(false);
      expect(afterNotifyOnly.desktopNotifications).toBe(false);
      await prefStore.save({ themeId: "cobalt", hasSavedTheme: true, desktopNotifications: false });
      const afterTheme = await prefStore.load();
      expect(afterTheme.themeId).toBe("cobalt");
      expect(afterTheme.hasSavedTheme).toBe(true);
      expect(afterTheme.desktopNotifications).toBe(false);

      const historyStore = createFileHistoryStore(tmpDir);
      expect(await historyStore.load()).toEqual([]);
      await historyStore.save(["first", "second"]);
      expect(await historyStore.load()).toEqual(["first", "second"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("preferences.json 读写 permissionMode、忽略非法值并与现有偏好字段共存互不覆盖", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-tui-mode-pref-"));
    try {
      const store = createFilePreferencesStore(tmpDir);
      const initial = await store.load();
      expect(initial.permissionMode).toBeUndefined();

      await store.save({
        themeId: "cobalt",
        hasSavedTheme: true,
        desktopNotifications: false,
        lastModelProfileId: "claude-main",
        lastReasoningEffort: "high",
      });

      const updatedFull = await store.update!({ permissionMode: "full_access" });
      expect(updatedFull.permissionMode).toBe("full_access");
      expect(updatedFull.themeId).toBe("cobalt");
      expect(updatedFull.desktopNotifications).toBe(false);
      expect(updatedFull.lastModelProfileId).toBe("claude-main");
      expect(updatedFull.lastReasoningEffort).toBe("high");

      const reloadedFull = await createFilePreferencesStore(tmpDir).load();
      expect(reloadedFull).toEqual({
        themeId: "cobalt",
        hasSavedTheme: true,
        desktopNotifications: false,
        lastModelProfileId: "claude-main",
        lastReasoningEffort: "high",
        permissionMode: "full_access",
      });

      await store.update!({ permissionMode: "default" });
      await store.update!({ themeId: "obsidian" });
      const reloadedDefault = await createFilePreferencesStore(tmpDir).load();
      expect(reloadedDefault).toEqual({
        themeId: "obsidian",
        hasSavedTheme: true,
        desktopNotifications: false,
        lastModelProfileId: "claude-main",
        lastReasoningEffort: "high",
        permissionMode: "default",
      });

      const prefsPath = path.join(tmpDir, "preferences.json");
      for (const badMode of ["yolo", "FULL_ACCESS", "", 123, null, {}]) {
        await writeFile(
          prefsPath,
          JSON.stringify({
            themeId: "paper",
            desktopNotifications: true,
            permissionMode: badMode,
          }),
          "utf8",
        );
        const parsed = await createFilePreferencesStore(tmpDir).load();
        expect(parsed.permissionMode).toBeUndefined();
        expect(parsed.themeId).toBe("paper");
        expect(parsed.desktopNotifications).toBe(true);
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("resolveInitialPermissionMode 按持久化偏好 > 环境变量 > default 优先级解析并拒绝非法环境变量", () => {
    expect(resolveInitialPermissionMode("default", "full_access")).toBe("full_access");
    expect(resolveInitialPermissionMode("full_access", "default")).toBe("default");
    expect(resolveInitialPermissionMode("full_access", undefined)).toBe("full_access");
    expect(resolveInitialPermissionMode("  full_access  ", undefined)).toBe("full_access");
    expect(resolveInitialPermissionMode("default", undefined)).toBe("default");
    expect(resolveInitialPermissionMode(undefined, "full_access")).toBe("full_access");
    expect(resolveInitialPermissionMode("", "full_access")).toBe("full_access");
    expect(resolveInitialPermissionMode("   ", "full_access")).toBe("full_access");
    expect(resolveInitialPermissionMode(undefined, "default")).toBe("default");
    expect(resolveInitialPermissionMode(undefined, undefined)).toBe("default");
    expect(resolveInitialPermissionMode("", undefined)).toBe("default");
    expect(() => resolveInitialPermissionMode("invalid", "full_access")).toThrow(
      /AMADEUS_PERMISSION_MODE/,
    );
    expect(() => resolveInitialPermissionMode("yolo", "full_access")).toThrow(
      /AMADEUS_PERMISSION_MODE/,
    );
    expect(() => resolveInitialPermissionMode("DEFAULT", "default")).toThrow(
      /AMADEUS_PERMISSION_MODE/,
    );
    expect(() => resolveInitialPermissionMode("invalid", undefined)).toThrow(
      /AMADEUS_PERMISSION_MODE/,
    );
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

  test("bindHerdrPort 暴露本机首位机器、spaces 拓扑与活跃 Space 归属", () => {
    const mockHandle: Pick<HerdrPluginHandle, "getSnapshot"> = {
      getSnapshot: () => ({
        connected: true,
        coreId: "core-local-1",
        coreName: "amadeus",
        localMachineName: "amadeus",
        machines: [{ name: "ubuntu24", state: "connected", coreId: "core-remote-1" }],
        spaces: [
          {
            id: "sp-blog",
            localId: "sp-blog",
            machine: "local",
            name: "blog",
            folder: "D:\\Projects\\blog",
            tabs: [
              {
                id: "tb-1",
                title: "Codex",
                terminalAddress: "t6q",
                terminalAddresses: ["t6q"],
              },
            ],
          },
        ],
        terminals: [
          {
            address: "t6q",
            terminalInstanceId: "inst-t6q",
            machine: "local",
            name: "t6q",
            agent: "codex",
            cwd: "D:\\Projects\\blog",
            state: "live",
            status: "idle",
            turn: 6,
            spaceId: "sp-blog",
            spaceName: "blog",
            tabName: "Codex",
            inActiveSpace: true,
            managedByAmadeus: false,
            managedByCurrentSession: false,
            chatTranscriptSupported: true,
          },
          {
            address: "t5v",
            terminalInstanceId: "inst-t5v",
            machine: "local",
            name: "t5v",
            agent: "antigravity",
            cwd: "C:\\Users\\alice",
            state: "live",
            status: "idle",
            turn: 0,
            spaceId: "sp-old-deleted",
            inActiveSpace: false,
            managedByAmadeus: true,
            managedByCurrentSession: true,
            chatTranscriptSupported: true,
          },
        ],
        templates: [],
        programs: [],
        updatedAtMs: 2_000,
      }),
    };
    const port = bindHerdrPort(() => mockHandle as HerdrPluginHandle);
    const overview = port?.getOverview();
    expect(overview?.localMachineName).toBe("amadeus");
    expect(overview?.machines).toEqual([
      { name: "amadeus", connected: true, isLocal: true },
      { name: "ubuntu24", connected: true, isLocal: false },
    ]);
    expect(overview?.spaces).toHaveLength(1);
    expect(overview?.spaces?.[0]?.name).toBe("blog");
    expect(overview?.spaces?.[0]?.tabs[0]?.terminalAddresses).toEqual(["t6q"]);

    const active = overview?.terminals.find((t) => t.address === "t6q");
    const headless = overview?.terminals.find((t) => t.address === "t5v");
    expect(active?.inActiveSpace).toBe(true);
    expect(active?.spaceName).toBe("blog");
    expect(active?.tabName).toBe("Codex");
    expect(headless?.inActiveSpace).toBe(false);
    expect(headless?.spaceName).toBeUndefined();
    expect(headless?.tabName).toBeUndefined();
  });

  test("mind.sync_progress 原地更新超细线进度条、不阻断主会话且覆盖 manual / sealed_auto / failed", () => {
    expect(buildMindSyncProgressBar(0, 1)).toBe("────────────────");
    expect(buildMindSyncProgressBar(1, 4)).toBe("━━━━────────────");
    expect(buildMindSyncProgressBar(4, 4)).toBe("━━━━━━━━━━━━━━━━");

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
      const formatted = formatMindSyncMessageText(msg1, 9000);
      expect(formatted).toContain("记忆整理中");
      expect(formatted).toContain("━━━━────────────");
      expect(formatted).toContain("2/4 · 8s");
      expect(formatted).not.toContain("[");
      expect(formatted).not.toContain("█");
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
      const extText = formatMindSyncMessageText(state.messages[0], 3500);
      expect(extText).toContain("核对外部历史中");
      expect(extText).toContain("2s");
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

  test("确定性粒子汇聚/闪光/字标逐字浮现/退出消散、16 列细线流光轨道、盲文旋转与中键快滑步长", () => {
    const paper = getTuiTheme("paper");
    const bootA = computeBootParticleCells(paper, 240, false);
    const bootB = computeBootParticleCells(paper, 240, false);
    expect(bootA).toEqual(bootB);

    const bootFlash = computeBootParticleCells(paper, 1950, false);
    const bootFlashBlue = bootFlash.filter((c) => c.color !== null && c.color !== paper.ink);
    expect(bootFlashBlue.length).toBeGreaterThan(0);

    const bootHold = computeBootParticleCells(paper, 2750, false);
    const bootHoldLit = bootHold.filter((c) => c.color !== null);
    expect(bootHoldLit.length).toBeGreaterThan(0);
    expect(bootHoldLit.every((c) => c.color === paper.ink)).toBe(true);

    const wmBefore = computeWordmarkFrames(paper, "booting", 700, false);
    expect(wmBefore.every((f) => !f.visible)).toBe(true);
    const wmEarly = computeWordmarkFrames(paper, "booting", 800, false);
    expect(wmEarly[0]?.visible).toBe(true);
    expect(wmEarly[6]?.visible).toBe(false);
    const wmDone = computeWordmarkFrames(paper, "booting", 1550, false);
    expect(wmDone.every((f) => f.visible)).toBe(true);

    expect(computeMessageWindowSlice(0, null, 30)).toEqual({ startIndex: 0, hiddenCount: 0 });
    expect(computeMessageWindowSlice(12, null, 30)).toEqual({ startIndex: 0, hiddenCount: 0 });
    expect(computeMessageWindowSlice(65, null, 30)).toEqual({ startIndex: 35, hiddenCount: 35 });
    expect(computeMessageWindowSlice(68, 35, 30)).toEqual({ startIndex: 35, hiddenCount: 35 });
    expect(computeMessageWindowSlice(68, 5, 30)).toEqual({ startIndex: 5, hiddenCount: 5 });

    const exitStart = computeExitParticleCells(paper, 40, false).filter((c) => c.color !== null);
    const exitMid = computeExitParticleCells(paper, 420, false).filter((c) => c.color !== null);
    const exitEnd = computeExitParticleCells(paper, 860, false).filter((c) => c.color !== null);
    expect(exitStart.length).toBeGreaterThan(0);
    expect(exitMid.length).toBeGreaterThan(0);
    expect(exitMid).not.toEqual(exitStart);
    expect(exitEnd).toHaveLength(0);

    expect(computeSpinnerGlyph(0, false)).toBe(BRAILLE_SPINNER_FRAMES[0] ?? "⠋");
    expect(computeSpinnerGlyph(180, false)).toBe(BRAILLE_SPINNER_FRAMES[2] ?? "⠹");
    expect(computeSpinnerGlyph(270, true)).toBe(BRAILLE_SPINNER_FRAMES[0] ?? "⠋");

    const singleBatchTrackA = computeFineProgressTrackCells({
      theme: paper,
      completedUnits: 0,
      totalUnits: 1,
      elapsedMs: 120,
      reducedMotion: false,
    });
    const singleBatchTrackB = computeFineProgressTrackCells({
      theme: paper,
      completedUnits: 0,
      totalUnits: 1,
      elapsedMs: 560,
      reducedMotion: false,
    });
    expect(singleBatchTrackA).toHaveLength(16);
    expect(singleBatchTrackA.some((c) => c.ch === "─")).toBe(true);
    expect(singleBatchTrackA).not.toEqual(singleBatchTrackB);

    const determinateTrack = computeFineProgressTrackCells({
      theme: paper,
      completedUnits: 2,
      totalUnits: 4,
      elapsedMs: 100,
      reducedMotion: false,
    });
    expect(determinateTrack.filter((c) => c.ch === "━")).toHaveLength(8);
    expect(determinateTrack.filter((c) => c.ch === "─")).toHaveLength(8);

    expect(computeAutoscrollStep(10, 10)).toBe(0);
    expect(computeAutoscrollStep(10, 11)).toBe(0);
    expect(computeAutoscrollStep(10, 14)).toBeGreaterThan(0);
    expect(computeAutoscrollStep(10, 4)).toBeLessThan(0);
    expect(computeAutoscrollStep(10, 100)).toBeLessThanOrEqual(12);
  });

  test("工具调用折叠摘要、历史入参关联与 Ctrl+O / 仪式 / 快滑按键仲裁", () => {
    const runningSummary = formatToolGroupCompactSummary([
      { id: "t1", name: "read_file", status: "success" },
      { id: "t2", name: "search_files", status: "running" },
      { id: "t3", name: "read_file", status: "running" },
    ]);
    expect(runningSummary.state).toBe("running");
    expect(runningSummary.headline).toBe("tool use · read_file (2/3)");

    const doneSummary = formatToolGroupCompactSummary([
      { id: "t1", name: "read_file", status: "success" },
      { id: "t2", name: "read_file", status: "success" },
      { id: "t3", name: "write_file", status: "error", errorLine: "denied" },
    ]);
    expect(doneSummary.state).toBe("error");
    expect(doneSummary.errorCount).toBe(1);
    expect(doneSummary.headline).toBe("3 tools · read_file ×2, write_file");

    const base = createInitialTuiState({ hostState: makeHostState() });
    const hydrated = hydrateHistoryIntoState(base, [
      {
        id: "e-a",
        seq: 1,
        parentId: null,
        ts: "2026-11-27T00:00:00.000Z",
        type: "assistant_message",
        content: "",
        toolCalls: [{ id: "c1", name: "read_file", argumentsJson: '{"filePath":"src/a.ts"}' }],
        stopReason: "tool_use",
      },
      {
        id: "e-t",
        seq: 2,
        parentId: "e-a",
        ts: "2026-11-27T00:00:01.000Z",
        type: "tool_result",
        callId: "c1",
        toolName: "read_file",
        content: "LINE_1\nLINE_2",
        isError: false,
        durationMs: 12,
      },
    ]);
    const toolMsg = hydrated.messages[0];
    expect(toolMsg?.kind).toBe("tool");
    if (toolMsg?.kind === "tool") {
      expect(toolMsg.argsSummary).toBe("filePath=src/a.ts");
      expect(toolMsg.resultSummary).toBe("LINE_1");
    }

    expect(
      arbitrateKeyPress(
        { name: "o", ctrl: true, meta: false, shift: false },
        {
          state: base,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "toggle_tool_details" });

    const bootingState = { ...base, lifecycleStage: "booting" as const, hostReady: true };
    expect(
      arbitrateKeyPress(
        { name: "space", ctrl: false, meta: false, shift: false },
        {
          state: bootingState,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "skip_boot_intro" });

    const exitingState = { ...base, lifecycleStage: "exiting" as const };
    expect(
      arbitrateKeyPress(
        { name: "c", ctrl: true, meta: false, shift: false },
        {
          state: exitingState,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "skip_exit_animation" });

    const autoscrollState = {
      ...base,
      autoscroll: { target: "main" as const, anchorY: 10, currentY: 14 },
    };
    expect(
      arbitrateKeyPress(
        { name: "escape", ctrl: false, meta: false, shift: false },
        {
          state: autoscrollState,
          composerText: "",
          cursorAtStart: true,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "cancel_autoscroll" });

    const loadingReducedState = { ...base, lifecycleStage: "ready" as const, hostReady: false };
    expect(
      arbitrateKeyPress(
        { name: "return", ctrl: false, meta: false, shift: false },
        {
          state: loadingReducedState,
          composerText: "hi",
          cursorAtStart: false,
          cursorAtFirstLine: true,
          cursorAtLastLine: true,
          nowMs: 1000,
        },
      ),
    ).toEqual({ kind: "noop" });

    const dedupedBlocked = hydrateHistoryIntoState(base, [
      {
        id: "hb-1",
        seq: 1,
        parentId: null,
        ts: "2026-11-27T00:00:00.000Z",
        type: "hook_blocked",
        hookName: "path_guard",
        toolName: "write_file",
        reason: "denied",
      },
      {
        id: "tr-1",
        seq: 2,
        parentId: "hb-1",
        ts: "2026-11-27T00:00:00.000Z",
        type: "tool_result",
        callId: "call-1",
        toolName: "write_file",
        content: "denied",
        isError: true,
        durationMs: 2,
      },
    ]);
    expect(dedupedBlocked.messages.filter((m) => m.kind === "tool")).toHaveLength(1);
  });

  test("思考行流光扫字、无斜体与孤立标点摘要过滤，以及裸链接自动识别与排除本地文件名", () => {
    expect(sanitizeThinkingSummary("。")).toBe("");
    expect(sanitizeThinkingSummary("、... —")).toBe("");
    expect(sanitizeThinkingSummary("好")).toBe("");
    expect(sanitizeThinkingSummary("分析代码结构")).toBe("分析代码结构");

    const paper = getTuiTheme("paper");
    const shimmerA = computeThinkingShimmerCells({
      theme: paper,
      elapsedMs: 200,
      reducedMotion: false,
    });
    const shimmerB = computeThinkingShimmerCells({
      theme: paper,
      elapsedMs: 700,
      reducedMotion: false,
    });
    expect(shimmerA.map((c) => c.ch)).toEqual(["思", "考", "中"]);
    expect(shimmerA).not.toEqual(shimmerB);
    expect(shimmerA.some((c) => c.color !== paper.inkSecondary)).toBe(true);

    const shimmerReduced = computeThinkingShimmerCells({
      theme: paper,
      elapsedMs: 700,
      reducedMotion: true,
    });
    expect(shimmerReduced.every((c) => c.color === paper.inkSecondary)).toBe(true);

    const styledThinking = renderThinkingLineStyledText({
      theme: paper,
      summary: null,
      elapsedMs: 180,
      durationSec: 4,
      reducedMotion: false,
    });
    expect(styledThinking.chunks.map((c) => c.text).join("")).toBe("⠹ 思考中 · 4s");
    expect(
      styledThinking.chunks.every((c) => ((c.attributes ?? 0) & TextAttributes.ITALIC) === 0),
    ).toBe(true);

    const clippedThinking = renderThinkingLineStyledText({
      theme: paper,
      summary: "这是一段非常非常长的思考摘要需要在窄屏下裁剪为单行避免换行抖动",
      elapsedMs: 180,
      durationSec: 4,
      reducedMotion: false,
      maxWidth: 28,
    });
    expect(clippedThinking.chunks.map((c) => c.text).join("")).toContain("…");

    let thinkingState = createInitialTuiState({ hostState: makeHostState() });
    thinkingState = reduceHostEvent(
      thinkingState,
      { type: "turn_started", turnId: "t-think", channel: "cli" },
      10_000,
    );
    expect(thinkingState.thinkingStartedAtMs).toBe(10_000);
    expect(thinkingState.thinkingSummary).toBeNull();
    thinkingState = reduceHostEvent(
      thinkingState,
      {
        type: "loop_event",
        turnId: "t-think",
        channel: "cli",
        event: { type: "reasoning_delta", text: "。" },
      },
      11_000,
    );
    expect(thinkingState.thinkingSummary).toBeNull();
    expect(thinkingState.thinkingLine).toBe("思考中");

    thinkingState = reduceHostEvent(
      thinkingState,
      {
        type: "loop_event",
        turnId: "t-think",
        channel: "cli",
        event: { type: "reasoning_delta", text: "读取配置与依赖" },
      },
      12_000,
    );
    expect(thinkingState.thinkingSummary).toBe("读取配置与依赖");
    thinkingState = reduceHostEvent(
      thinkingState,
      {
        type: "loop_event",
        turnId: "t-think",
        channel: "cli",
        event: { type: "reasoning_delta", text: "..." },
      },
      13_000,
    );
    expect(thinkingState.thinkingSummary).toBe("读取配置与依赖");
    thinkingState = reduceHostEvent(
      thinkingState,
      {
        type: "loop_event",
        turnId: "t-think",
        channel: "cli",
        event: { type: "text_delta", text: "最终回复" },
      },
      14_000,
    );
    const flushedThinking = thinkingState.messages.find((m) => m.kind === "thinking");
    expect(flushedThinking?.kind).toBe("thinking");
    if (flushedThinking?.kind === "thinking") {
      expect(flushedThinking.content).toContain("读取配置与依赖");
    }

    const hydratedThinking = hydrateHistoryIntoState(
      createInitialTuiState({ hostState: makeHostState() }),
      [
        {
          id: "h-a1",
          seq: 1,
          parentId: null,
          ts: "2026-11-27T00:00:00.000Z",
          type: "assistant_message",
          content: "历史结论",
          reasoning: `${".".repeat(80)}\n历史思考第一步\n历史思考第二步`,
          stopReason: "stop",
        },
      ],
    );
    expect(hydratedThinking.messages.map((m) => m.kind)).toEqual(["thinking", "assistant"]);
    if (hydratedThinking.messages[0]?.kind === "thinking") {
      expect(hydratedThinking.messages[0].content).toContain("历史思考第二步");
    }

    const sampleText =
      "来源：bunnysave.com/articles/deal-1、apnews.com/article/story-2（见 steamdb.com/zh-CN/app/730/ 与 ithome.com/1/030/344.htm），以及 dealy.tw/deals/9 和 https://example.com/wiki/Foo_(bar)。跳过 src/index.ts、src\\example.dev、example.com-foo、package.json、MEMORY.md、config.yaml 与 user@example.com。";
    const foundUrls = extractBareUrlMatches(sampleText);
    expect(foundUrls.map((m) => ({ text: m.text, url: m.url }))).toEqual([
      { text: "bunnysave.com/articles/deal-1", url: "https://bunnysave.com/articles/deal-1" },
      { text: "apnews.com/article/story-2", url: "https://apnews.com/article/story-2" },
      { text: "steamdb.com/zh-CN/app/730/", url: "https://steamdb.com/zh-CN/app/730/" },
      { text: "ithome.com/1/030/344.htm", url: "https://ithome.com/1/030/344.htm" },
      { text: "dealy.tw/deals/9", url: "https://dealy.tw/deals/9" },
      { text: "https://example.com/wiki/Foo_(bar)", url: "https://example.com/wiki/Foo_(bar)" },
    ]);

    const linkedSpans = linkifyMarkdownInlineSpans(
      [
        { text: "看 apnews.com/article/1 和 ", code: false },
        { text: "dealy.tw/in-code", code: true },
        { text: " 或 ", code: false },
        { text: "文档", code: false, link: { url: "https://github.com/org" } },
        { text: " ", code: false },
        { text: "不安全", code: false, link: { url: "http://example.com/insecure" } },
        { text: " ", code: false },
        { text: "https://github.com/org", code: false, link: { url: "https://evil.example/phish" } },
      ],
      paper,
    );
    const bareSpan = linkedSpans.find((s) => s.text === "apnews.com/article/1");
    expect(bareSpan?.link?.url).toBe("https://apnews.com/article/1");
    expect((bareSpan?.attributes ?? 0) & TextAttributes.UNDERLINE).toBe(TextAttributes.UNDERLINE);
    expect(bareSpan?.target).toBe(
      JSON.stringify({ text: "apnews.com/article/1", url: "https://apnews.com/article/1" }),
    );
    const codeSpan = linkedSpans.find((s) => s.text === "dealy.tw/in-code");
    expect(codeSpan?.link).toBeUndefined();
    const mdSpan = linkedSpans.find((s) => s.text === "文档");
    expect(mdSpan?.link?.url).toBe("https://github.com/org");
    expect((mdSpan?.attributes ?? 0) & TextAttributes.UNDERLINE).toBe(TextAttributes.UNDERLINE);
    expect(mdSpan?.target).toBe(JSON.stringify({ text: "文档", url: "https://github.com/org" }));
    const insecureSpan = linkedSpans.find((s) => s.text === "不安全");
    expect(insecureSpan?.link).toBeUndefined();
    expect(insecureSpan?.target).toBe(
      JSON.stringify({ text: "不安全", url: "http://example.com/insecure" }),
    );
    const mismatchSpan = linkedSpans.find((s) => s.text === "https://github.com/org");
    expect(mismatchSpan?.link).toBeUndefined();
    expect(mismatchSpan?.target).toBe(
      JSON.stringify({ text: "https://github.com/org", url: "https://evil.example/phish" }),
    );
  });

  test("lastInputTokens 随历史回放、实时 usage 与压缩减压同步更新并准确判定小窗溢出", () => {
    const base = createInitialTuiState({ hostState: makeHostState() });
    const hydrated = hydrateHistoryIntoState(base, [
      {
        id: "u1",
        parentId: null,
        seq: 1,
        ts: "2026-11-28T00:00:00.000Z",
        type: "usage_recorded",
        usage: {
          uncachedInputTokens: 10_000,
          cacheReadTokens: 120_000,
          cacheWriteTokens: 5_000,
          outputTokens: 600,
        },
        source: "turn",
      },
      {
        id: "u2",
        parentId: "u1",
        seq: 2,
        ts: "2026-11-28T00:00:01.000Z",
        type: "usage_recorded",
        usage: {
          uncachedInputTokens: 3_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 800,
        },
        source: "compaction",
      },
    ]);
    expect(hydrated.lastInputTokens).toBe(135_000);
    expect(estimateCurrentContextTokens(hydrated)).toBe(135_000);
    expect(
      getModelWindowOverflowInfo(estimateCurrentContextTokens(hydrated), {
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
      }),
    ).toEqual({
      overflows: true,
      currentTokens: 135_000,
      targetInputBudget: 119_808,
    });
    expect(
      getModelWindowOverflowInfo(estimateCurrentContextTokens(hydrated), {
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
      }).overflows,
    ).toBe(false);

    const afterClear = reduceHostEvent(
      hydrated,
      {
        type: "context_relieved",
        result: { action: "tool_cleared", clearedUpToSeq: 2, savedTokens: 25_000 },
      },
      2_000,
    );
    expect(afterClear.lastInputTokens).toBe(110_000);

    const afterCompact = reduceHostEvent(
      afterClear,
      {
        type: "context_relieved",
        result: {
          action: "compacted",
          coveredUpToSeq: 2,
          summaryTokens: 4_500,
          usage: emptyUsage(),
          previousSegment: 1,
          nextSegment: 2,
          nextFile: "seg-0002.jsonl",
        },
      },
      3_000,
    );
    expect(afterCompact.lastInputTokens).toBe(4_500);
    expect(
      getModelWindowOverflowInfo(estimateCurrentContextTokens(afterCompact), {
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
      }).overflows,
    ).toBe(false);
  });

  test("Markdown 展示层规范化 <br> 换行、模糊宽圆圈序号与去误高亮邮箱且完整保护代码区", () => {
    expect(
      normalizeMarkdownDisplayText(
        "第一行<br>第二行<br/>第三行 <br /> 第四行<BR>\n第五行<br><br>第六行",
      ),
    ).toBe("第一行\n第二行\n第三行\n第四行\n第五行\n\n第六行");
    expect(
      normalizeMarkdownDisplayText("⓪①②③⑩⑳㉑㉟㊱㊿⓿❶❿⓫⓴➀➉➊➓⑴⒇⒈⒛ ㈠—…·"),
    ).toBe(
      "(0)(1)(2)(3)(10)(20)(21)(35)(36)(50)(0)(1)(10)(11)(20)(1)(10)(1)(10)(1)(20)1.20. ㈠—…·",
    );

    const emailText =
      "联系 alice@example.com、alice.ai@example.net 与 dev.io@example.org，访问 docs.amadeus.dev";
    expect(extractBareUrlMatches(emailText).map((m) => ({ text: m.text, url: m.url }))).toEqual([
      { text: "docs.amadeus.dev", url: "https://docs.amadeus.dev" },
    ]);
    expect(hasLinkHostMismatch("联系 alice.ai@example.net", "https://example.com").mismatch).toBe(
      false,
    );

    const paper = getTuiTheme("paper");
    const fakeAccent = RGBA.fromHex(paper.accent);
    const spans = linkifyMarkdownInlineSpans(
      [
        {
          text: "①林知远<br>②工作方式",
          code: false,
        },
        {
          text: "alice@example.com",
          code: false,
          fg: fakeAccent,
          attributes: TextAttributes.UNDERLINE | TextAttributes.BOLD,
          link: { url: "mailto:alice@example.com" },
        },
        {
          text: "foo<br>① bar",
          code: true,
        },
        {
          text: "x<br>①",
          code: false,
          math: "x<br>①",
        },
        {
          text: "不安全",
          code: false,
          fg: fakeAccent,
          attributes: TextAttributes.UNDERLINE,
          link: { url: "http://example.com/insecure" },
        },
      ],
      paper,
    );

    expect(spans[0]?.text).toBe("(1)林知远\n(2)工作方式");
    const emailSpan = spans[1];
    expect(emailSpan?.text).toBe("alice@example.com");
    expect(emailSpan?.link).toBeUndefined();
    expect(emailSpan?.target).toBeUndefined();
    expect(emailSpan?.fg).toBeUndefined();
    expect((emailSpan?.attributes ?? 0) & TextAttributes.UNDERLINE).toBe(0);
    expect((emailSpan?.attributes ?? 0) & TextAttributes.BOLD).toBe(TextAttributes.BOLD);

    expect(spans[2]?.text).toBe("foo<br>① bar");
    expect(spans[3]?.text).toBe("x<br>①");

    const badLinkSpan = spans[4];
    expect(badLinkSpan?.link).toBeUndefined();
    expect(badLinkSpan?.fg).toBeUndefined();
    expect((badLinkSpan?.attributes ?? 0) & TextAttributes.UNDERLINE).toBe(0);
    expect(badLinkSpan?.target).toBe(
      JSON.stringify({ text: "不安全", url: "http://example.com/insecure" }),
    );
  });
});
