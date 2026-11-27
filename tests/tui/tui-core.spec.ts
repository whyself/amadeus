import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildTuiPathPolicy, resolveTuiDataPaths } from "../../scripts/tui.ts";
import { evaluatePathAccess } from "../../src/index.ts";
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
  buildTerminalThemeOscSequence,
  resetTerminalThemeOscColors,
  TERMINAL_THEME_OSC_RESET,
  writeTerminalThemeOscColors,
} from "../../src/tui/platform/windows.ts";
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
  expandFoldedPastesLiteral,
  extractTriggerAtQuery,
  findFoldedPasteAtBackspace,
  hasLinkHostMismatch,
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

  test("终端 OSC 10/11 同步与 OSC 110/111 复位在 TTY 下输出且非 TTY 安全跳过", () => {
    expect(buildTerminalThemeOscSequence("#1B1F24", "#F7F6F2")).toBe(
      "\x1b]10;#1B1F24\x07\x1b]11;#F7F6F2\x07",
    );
    expect(buildTerminalThemeOscSequence("bad", "#F7F6F2")).toBeNull();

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
      "\x1b]10;#1B1F24\x07\x1b]11;#F7F6F2\x07",
      TERMINAL_THEME_OSC_RESET,
    ]);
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
