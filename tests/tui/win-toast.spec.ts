import { describe, expect, test } from "bun:test";
import { dlopen, FFIType, linkSymbols, ptr, read } from "bun:ffi";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  AMADEUS_TOAST_AUMID,
  AMADEUS_TOAST_ICON_BG_COLOR,
  buildWindowsToastXml,
  createWindowsToastDispatcher,
  detectBunTestRunner,
  encodeUtf16LeNullTerminatedClean,
  escapeToastXmlText,
  evaluateToastSettingPrecheck,
  evaluateWindowsDesktopToastGate,
  formatHresultHex,
  formatWindowsToastDiagnostic,
  guidToBytesLe,
  HRESULT_ERROR_NOT_FOUND,
  IID_ITOAST_NOTIFICATION_FACTORY,
  IID_ITOAST_NOTIFICATION_MANAGER_STATICS,
  IID_IXML_DOCUMENT,
  IID_IXML_DOCUMENT_IO,
  isBunTestCommandLine,
  isDisabledNotificationSetting,
  isValidToastAumid,
  mapNotificationSettingCode,
  normalizeWindowsToastContent,
  probePostShowToastSetting,
  resolveDefaultAmadeusIconPath,
  resolveToastOutcomeAfterShow,
  sanitizeWindowsToastText,
  sendWindowsDesktopToast,
  shouldSendWindowsDesktopToast,
  truncateUtf16CodeUnits,
  WINRT_TOAST_MAX_BODY_UNITS,
  WINRT_TOAST_MAX_TITLE_UNITS,
  type WindowsToastWorkerResponse,
} from "../../src/tui/platform/win-toast.ts";
import { createWindowsTuiPlatform } from "../../src/tui/platform/windows.ts";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function verifyXmlParsesInMemoryOnWindows(xml: string): boolean {
  if (process.platform !== "win32") return true;
  const combase = dlopen("combase.dll", {
    RoInitialize: { args: [FFIType.u32], returns: FFIType.i32 },
    RoUninitialize: { args: [], returns: FFIType.void },
    WindowsCreateString: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    WindowsDeleteString: { args: [FFIType.u64], returns: FFIType.i32 },
    RoActivateInstance: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
  });

  let roInitialized = false;
  let hClass = 0n;
  let hXml = 0n;
  let xmlInsp = 0n;
  let xmlIo = 0n;

  const releaseCom = (addr: bigint): void => {
    if (addr === 0n) return;
    const vtbl = read.u64(addr, 0);
    const fnPtr = read.u64(vtbl, 16);
    const lib = linkSymbols({
      release: { args: [FFIType.u64], returns: FFIType.u32, ptr: fnPtr },
    });
    try {
      lib.symbols.release(addr);
    } finally {
      lib.close();
    }
  };

  try {
    const hrInit = Number(combase.symbols.RoInitialize(1));
    if (hrInit === 0 || hrInit === 1) {
      roInitialized = true;
    }

    const classBuf = encodeUtf16LeNullTerminatedClean("Windows.Data.Xml.Dom.XmlDocument");
    const classOut = new BigUint64Array(1);
    if (
      Number(
        combase.symbols.WindowsCreateString(
          ptr(classBuf),
          classBuf.byteLength / 2 - 1,
          ptr(classOut),
        ),
      ) < 0
    ) {
      return false;
    }
    hClass = classOut[0] ?? 0n;

    const inspOut = new BigUint64Array(1);
    if (Number(combase.symbols.RoActivateInstance(hClass, ptr(inspOut))) < 0) {
      return false;
    }
    xmlInsp = inspOut[0] ?? 0n;
    if (xmlInsp === 0n) return false;

    const iidBytes = guidToBytesLe(IID_IXML_DOCUMENT_IO);
    const ioOut = new BigUint64Array(1);
    const qiLib = linkSymbols({
      qi: {
        args: [FFIType.u64, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
        ptr: read.u64(read.u64(xmlInsp, 0), 0),
      },
    });
    try {
      if (Number(qiLib.symbols.qi(xmlInsp, ptr(iidBytes), ptr(ioOut))) < 0) {
        return false;
      }
    } finally {
      qiLib.close();
    }
    xmlIo = ioOut[0] ?? 0n;
    if (xmlIo === 0n) return false;

    const xmlBuf = encodeUtf16LeNullTerminatedClean(xml);
    const xmlStrOut = new BigUint64Array(1);
    if (
      Number(
        combase.symbols.WindowsCreateString(
          ptr(xmlBuf),
          xmlBuf.byteLength / 2 - 1,
          ptr(xmlStrOut),
        ),
      ) < 0
    ) {
      return false;
    }
    hXml = xmlStrOut[0] ?? 0n;

    const loadLib = linkSymbols({
      loadXml: {
        args: [FFIType.u64, FFIType.u64],
        returns: FFIType.i32,
        ptr: read.u64(read.u64(xmlIo, 0), 6 * 8),
      },
    });
    try {
      return Number(loadLib.symbols.loadXml(xmlIo, hXml)) === 0;
    } finally {
      loadLib.close();
    }
  } finally {
    try {
      releaseCom(xmlIo);
    } catch {
      void 0;
    }
    try {
      releaseCom(xmlInsp);
    } catch {
      void 0;
    }
    if (hXml !== 0n) {
      try {
        combase.symbols.WindowsDeleteString(hXml);
      } catch {
        void 0;
      }
    }
    if (hClass !== 0n) {
      try {
        combase.symbols.WindowsDeleteString(hClass);
      } catch {
        void 0;
      }
    }
    if (roInitialized) {
      try {
        combase.symbols.RoUninitialize();
      } catch {
        void 0;
      }
    }
    try {
      combase.close();
    } catch {
      void 0;
    }
  }
}

describe("Windows 原生 WinRT Toast 负载构造、GUID 编码与门控", () => {
  test("WinRT 接口 GUID 小端字节序列与 AUMID 校验严格准确", () => {
    expect(Array.from(guidToBytesLe(IID_IXML_DOCUMENT))).toEqual([
      0x06, 0xa5, 0xf3, 0xf7, 0x87, 0x1e, 0xd6, 0x42,
      0xbc, 0xfb, 0xb8, 0xc8, 0x09, 0xfa, 0x54, 0x94,
    ]);
    expect(Array.from(guidToBytesLe(`{${IID_IXML_DOCUMENT_IO}}`))).toEqual([
      0x4e, 0xe7, 0xd0, 0x6c, 0x65, 0xee, 0x89, 0x44,
      0x9e, 0xbf, 0xca, 0x43, 0xe8, 0x7b, 0xa6, 0x37,
    ]);
    expect(Array.from(guidToBytesLe(IID_ITOAST_NOTIFICATION_FACTORY))).toEqual([
      0x20, 0x4b, 0x12, 0x04, 0xc6, 0x82, 0x29, 0x42,
      0xb1, 0x09, 0xfd, 0x9e, 0xd4, 0x66, 0x2b, 0x53,
    ]);
    expect(Array.from(guidToBytesLe(IID_ITOAST_NOTIFICATION_MANAGER_STATICS))).toEqual([
      0x3f, 0x10, 0xac, 0x50, 0x35, 0xd2, 0x98, 0x45,
      0xbb, 0xef, 0x98, 0xfe, 0x4d, 0x1a, 0x3a, 0xd4,
    ]);
    expect(() => guidToBytesLe("invalid-guid")).toThrow(RangeError);

    expect(isValidToastAumid(AMADEUS_TOAST_AUMID)).toBe(true);
    expect(isValidToastAumid("Amadeus\\Injection")).toBe(false);
    expect(isValidToastAumid("Amadeus/Injection")).toBe(false);
    expect(isValidToastAumid("")).toBe(false);

    const iconPath = resolveDefaultAmadeusIconPath();
    expect(iconPath.endsWith(path.join("assets", "icons", "amadeus-icon-256.png"))).toBe(true);
    expect(existsSync(iconPath)).toBe(true);
    expect(AMADEUS_TOAST_ICON_BG_COLOR).toBe("00000000");
    expect(/^[0-9A-Fa-f]{8}$/.test(AMADEUS_TOAST_ICON_BG_COLOR)).toBe(true);
  });

  test("控制字符清洗、UTF-16 代理对安全截断与 NULL 终止宽字符串编码无越界无孤立代理项", () => {
    const dirty = `定时\x1b]52;c;evil\x07\x1bPtmux\x1b\\\x1b[31m提醒\x00\ufffe\uffff\uD83D正常\uDE00\n第二行\r\t\x7f`;
    expect(sanitizeWindowsToastText(dirty, { multiline: false })).toBe("定时提醒正常 第二行");
    expect(sanitizeWindowsToastText(dirty, { multiline: true })).toBe("定时提醒正常\n第二行");
    expect(sanitizeWindowsToastText("\u009b31mred\u009b0m", { multiline: false })).toBe("red");
    expect(
      sanitizeWindowsToastText("before\x1b]0;hidden\u009cafter", { multiline: false }),
    ).toBe("beforeafter");
    expect(sanitizeWindowsToastText("\x1bXsecret_sos\x1b\\keep", { multiline: false })).toBe(
      "keep",
    );
    expect(
      sanitizeWindowsToastText("pre\x1bXhead\x07\r\nLEAK_PAYLOAD\x1b\\post", {
        multiline: false,
      }),
    ).toBe("prepost");
    expect(
      sanitizeWindowsToastText("pre\u0098hidden\x07\n\rLEAK_C1\u009cpost", { multiline: false }),
    ).toBe("prepost");
    expect(sanitizeWindowsToastText("text\x1b(Bafter", { multiline: false })).toBe("textafter");

    const withEmoji = "ab🔔cd";
    expect(truncateUtf16CodeUnits(withEmoji, 5)).toBe("ab🔔…");
    expect(truncateUtf16CodeUnits(withEmoji, 4)).toBe("ab…");
    expect(truncateUtf16CodeUnits(withEmoji, 3)).toBe("ab…");
    expect(truncateUtf16CodeUnits(withEmoji, 1)).toBe("…");
    expect(hasLoneSurrogate(truncateUtf16CodeUnits(withEmoji, 4))).toBe(false);

    const utf16Bytes = encodeUtf16LeNullTerminatedClean("A\0\uD83DB🔔\uDE00");
    expect(utf16Bytes.byteLength).toBe((4 + 1) * 2);
    const view = new DataView(utf16Bytes.buffer);
    expect(view.getUint16(utf16Bytes.byteLength - 2, true)).toBe(0);
    const decoded = new TextDecoder("utf-16le").decode(
      utf16Bytes.subarray(0, utf16Bytes.byteLength - 2),
    );
    expect(decoded).toBe("AB🔔");
    expect(hasLoneSurrogate(decoded)).toBe(false);
  });

  test("ToastGeneric XML 严格转义防注入并通过本机内存 WinRT XmlDocument 解析", () => {
    expect(escapeToastXmlText(`a&b<c>d"e'f`)).toBe("a&amp;b&lt;c&gt;d&quot;e&apos;f");

    const titleOnly = normalizeWindowsToastContent({ title: "21:00 提醒" });
    expect(titleOnly).toEqual({ title: "Amadeus", body: "21:00 提醒" });

    const emptyAll = normalizeWindowsToastContent({ title: "\x00\x07", body: "\x1b[31m" });
    expect(emptyAll).toEqual({ title: "Amadeus", body: "Amadeus 提醒" });

    const longNormalized = normalizeWindowsToastContent({
      title: `提醒🔔${"长".repeat(200)}`,
      body: `正文🚀${"字".repeat(700)}`,
    });
    expect(longNormalized.title.length).toBeLessThanOrEqual(WINRT_TOAST_MAX_TITLE_UNITS);
    expect(longNormalized.body.length).toBeLessThanOrEqual(WINRT_TOAST_MAX_BODY_UNITS);
    expect(hasLoneSurrogate(longNormalized.title)).toBe(false);
    expect(hasLoneSurrogate(longNormalized.body)).toBe(false);

    const hostileXml = buildWindowsToastXml({
      title: `</text></binding></visual><actions><action content="pwn"/></actions><text>"'&`,
      body: `第一行 <script>\x1b]9;inject\x07\uD83D\uffff\n第二行 'quoted' & "double" 🔔`,
    });
    expect(hostileXml).not.toContain("<actions>");
    expect(hostileXml).not.toContain("<script>");
    expect(hostileXml).toContain("&lt;/text&gt;&lt;/binding&gt;");
    expect(hostileXml).toContain("&quot;&apos;&amp;");
    expect(hostileXml).toContain('<audio src="ms-winsoundevent:Notification.Default" loop="false"/>');
    expect(verifyXmlParsesInMemoryOnWindows(hostileXml)).toBe(true);

    const silentXml = buildWindowsToastXml({
      title: "静音提醒",
      body: "无需声音",
      silent: true,
    });
    expect(silentXml).toContain('<audio silent="true"/>');
    expect(verifyXmlParsesInMemoryOnWindows(silentXml)).toBe(true);
  });

  test("门控、诊断格式化、自定义 Worker 生命周期与测试环境硬性静默", async () => {
    expect(mapNotificationSettingCode(0)).toBe("enabled");
    expect(mapNotificationSettingCode(1)).toBe("disabled_for_application");
    expect(mapNotificationSettingCode(2)).toBe("disabled_for_user");
    expect(mapNotificationSettingCode(3)).toBe("disabled_by_group_policy");
    expect(mapNotificationSettingCode(4)).toBe("disabled_by_manifest");
    expect(mapNotificationSettingCode(99)).toBe("unknown");
    expect(formatHresultHex(-2147024891)).toBe("0x80070005");

    const written: string[] = [];
    const ttyStdout = {
      isTTY: true as const,
      write: (chunk: string | Uint8Array) => {
        written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      },
    };
    const nonTtyStdout = {
      isTTY: false as const,
      write: () => true,
    };

    expect(
      isBunTestCommandLine('"C:\\Program Files\\bun\\bun.exe" test tests/tui/win-toast.spec.ts'),
    ).toBe(true);
    expect(isBunTestCommandLine("bun --smol test")).toBe(true);
    expect(isBunTestCommandLine("bun --cwd C:\\repo test")).toBe(true);
    expect(isBunTestCommandLine("bun -u http://example.com test")).toBe(true);
    expect(isBunTestCommandLine("bun -- test")).toBe(true);
    expect(isBunTestCommandLine("bun -- tests/tui/win-toast.spec.ts")).toBe(true);
    expect(isBunTestCommandLine("bun -- run tui")).toBe(false);
    expect(isBunTestCommandLine("bun -c bunfig.toml -r ./preload.ts test tests/tui")).toBe(true);
    expect(isBunTestCommandLine("bun --cwd test run tui")).toBe(false);
    expect(isBunTestCommandLine("bun -e \"console.log('test')\"")).toBe(false);
    expect(isBunTestCommandLine('"C:\\tests\\amadeus\\bun.exe" run scripts/tui.ts')).toBe(false);
    expect(isBunTestCommandLine("bun scripts/tui.ts --data-dir C:\\test")).toBe(false);
    expect(
      detectBunTestRunner({
        bunMain: "C:\\tests\\amadeus\\scripts\\tui.ts",
        argv: ["C:\\bun\\bun.exe", "scripts/tui.ts"],
      }),
    ).toBe(false);
    expect(
      detectBunTestRunner({
        bunMain: "C:\\repo\\tests\\tui\\win-toast.spec.ts",
        argv: ["C:\\bun\\bun.exe", "tests/tui/win-toast.spec.ts"],
      }),
    ).toBe(true);

    expect(
      evaluateWindowsDesktopToastGate(ttyStdout, {}, "win32", { isTestRunner: false }),
    ).toEqual({ allowed: true });
    expect(
      evaluateWindowsDesktopToastGate(
        ttyStdout,
        { AMADEUS_TUI_NOTIFICATIONS: "0" },
        "win32",
        { isTestRunner: false },
      ),
    ).toEqual({ allowed: false, reason: "disabled_by_env" });
    expect(
      evaluateWindowsDesktopToastGate(
        ttyStdout,
        { NODE_ENV: "test" },
        "win32",
        { isTestRunner: false },
      ),
    ).toEqual({
      allowed: false,
      reason: "suppressed_in_test_env",
    });
    expect(
      evaluateWindowsDesktopToastGate(
        ttyStdout,
        { BUN_ENV: "test" },
        "win32",
        { isTestRunner: false },
      ),
    ).toEqual({
      allowed: false,
      reason: "suppressed_in_test_env",
    });
    expect(
      evaluateWindowsDesktopToastGate(ttyStdout, { NODE_ENV: "production" }, "win32"),
    ).toEqual({
      allowed: false,
      reason: "suppressed_in_test_env",
    });
    expect(
      evaluateWindowsDesktopToastGate(nonTtyStdout, {}, "win32", { isTestRunner: false }),
    ).toEqual({
      allowed: false,
      reason: "not_tty",
    });
    expect(
      evaluateWindowsDesktopToastGate(ttyStdout, {}, "linux", { isTestRunner: false }),
    ).toEqual({
      allowed: false,
      reason: "unsupported_platform",
    });
    expect(shouldSendWindowsDesktopToast(ttyStdout, {}, "win32", { isTestRunner: false })).toBe(
      true,
    );
    expect(shouldSendWindowsDesktopToast(ttyStdout, { NODE_ENV: "production" }, "win32")).toBe(
      false,
    );

    const suppressedRes = await sendWindowsDesktopToast(
      { title: "bun test 默认静默" },
      { platform: "win32", env: { NODE_ENV: "production" } },
    );
    expect(suppressedRes).toEqual({ ok: false, reason: "suppressed_in_test_env" });

    if (process.platform === "win32") {
      const realWorkerUrl = new URL(
        "../../src/tui/platform/win-toast-worker.ts",
        import.meta.url,
      ).href;
      const directWorkerOutcome = await new Promise<WindowsToastWorkerResponse>((resolve) => {
        const w = new Worker(realWorkerUrl);
        w.onmessage = (ev: MessageEvent<WindowsToastWorkerResponse>) => {
          w.terminate();
          resolve(ev.data);
        };
        w.postMessage({
          id: 99,
          aumid: AMADEUS_TOAST_AUMID,
          displayName: "Amadeus",
          xml: buildWindowsToastXml({ title: "direct worker probe" }),
        });
      });
      expect(directWorkerOutcome).toEqual({
        id: 99,
        ok: false,
        reason: "suppressed_in_test_env",
      });
    }

    written.length = 0;
    const defaultTestPlatform = createWindowsTuiPlatform(ttyStdout, {
      platform: "win32",
      env: { NODE_ENV: "production" },
    });
    await defaultTestPlatform.notifyTerminalAttention?.({ title: "bun test 完全静默" });
    expect(written).toHaveLength(0);
    const defaultTestDiag = await defaultTestPlatform.testDesktopNotification!({
      title: "bun test 诊断静默",
    });
    expect(defaultTestDiag.ok).toBe(false);
    expect(defaultTestDiag.terminalBellSent).toBe(false);
    expect(defaultTestDiag.reason).toBe("suppressed_in_test_env");
    expect(written).toHaveLength(0);
    defaultTestPlatform.dispose?.();

    const toastCalls: { title: string; body?: string }[] = [];
    const winPlatform = createWindowsTuiPlatform(ttyStdout, {
      env: {},
      platform: "win32",
      isTestRunner: false,
      sendDesktopToast: async (params) => {
        toastCalls.push({ title: params.title, ...(params.body ? { body: params.body } : {}) });
        return {
          ok: true,
          aumid: AMADEUS_TOAST_AUMID,
          notificationSetting: "enabled",
        };
      },
    });
    await winPlatform.notifyTerminalAttention?.({ title: "21:00 提醒", body: "21:00 到了。" });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("\x1b]9;21:00 提醒 - 21:00 到了。\x07");
    expect(toastCalls).toEqual([{ title: "21:00 提醒", body: "21:00 到了。" }]);

    const diagOk = await winPlatform.testDesktopNotification!({
      title: "Amadeus 通知测试",
      body: "诊断正文",
    });
    expect(diagOk.ok).toBe(true);
    expect(diagOk.terminalBellSent).toBe(true);
    expect(diagOk.summary).toBe("已发送测试桌面通知");
    expect(diagOk.detail).toContain(AMADEUS_TOAST_AUMID);

    written.length = 0;
    const voidSenderPlatform = createWindowsTuiPlatform(ttyStdout, {
      env: {},
      platform: "win32",
      isTestRunner: false,
      sendDesktopToast: () => {
        void 0;
      },
    });
    const diagVoid = await voidSenderPlatform.testDesktopNotification!({ title: "无回执测试" });
    expect(diagVoid.ok).toBe(false);
    expect(diagVoid.terminalBellSent).toBe(false);
    expect(diagVoid.reason).toBe("missing_toast_outcome");
    expect(diagVoid.summary).toBe("未获得桌面通知投递回执");
    expect(written).toHaveLength(0);

    const envBlockedPlatform = createWindowsTuiPlatform(ttyStdout, {
      env: { AMADEUS_TUI_NOTIFICATIONS: "0" },
      platform: "win32",
      isTestRunner: false,
      sendDesktopToast: async () => ({ ok: true }),
    });
    const diagEnvBlocked = await envBlockedPlatform.testDesktopNotification!({ title: "测试" });
    expect(diagEnvBlocked.ok).toBe(false);
    expect(diagEnvBlocked.terminalBellSent).toBe(false);
    expect(diagEnvBlocked.reason).toBe("disabled_by_env");
    expect(diagEnvBlocked.detail).toContain("AMADEUS_TUI_NOTIFICATIONS=0");

    const settingBlockedPlatform = createWindowsTuiPlatform(ttyStdout, {
      env: {},
      platform: "win32",
      isTestRunner: false,
      sendDesktopToast: async () => ({
        ok: false,
        notificationSetting: "disabled_for_application",
        notificationSettingCode: 1,
        reason: "notification_setting_disabled:disabled_for_application",
      }),
    });
    const diagSettingBlocked = await settingBlockedPlatform.testDesktopNotification!({
      title: "测试",
    });
    expect(diagSettingBlocked.ok).toBe(false);
    expect(diagSettingBlocked.summary).toContain("disabled_for_application");
    expect(diagSettingBlocked.detail).toContain("code=1");

    const hresultFailed = formatWindowsToastDiagnostic({
      ok: false,
      step: "show_toast",
      hresult: -2147024891,
      reason: "show_toast:0x80070005",
    });
    expect(hresultFailed.ok).toBe(false);
    expect(hresultFailed.summary).toContain("0x80070005");
    expect(hresultFailed.detail).toContain("show_toast");

    written.length = 0;
    const firstRunAsyncPlatform = createWindowsTuiPlatform(ttyStdout, {
      env: {},
      platform: "win32",
      isTestRunner: false,
      sendDesktopToast: async () => ({
        ok: true,
        aumid: AMADEUS_TOAST_AUMID,
        aumidRegistered: true,
        notificationSetting: "unknown",
        settingCheckHresult: HRESULT_ERROR_NOT_FOUND,
        settingCheckHresultHex: "0x80070490",
        hresult: 0,
        hresultHex: "0x00000000",
      }),
    });
    const diagFirstRunAsync = await firstRunAsyncPlatform.testDesktopNotification!({
      title: "首次建档测试",
    });
    expect(diagFirstRunAsync.ok).toBe(true);
    expect(diagFirstRunAsync.terminalBellSent).toBe(true);
    expect(diagFirstRunAsync.summary).toBe("已发送测试桌面通知");
    expect(diagFirstRunAsync.detail).toContain("系统通知权限: 未确认");
    expect(diagFirstRunAsync.detail).toContain("预检 0x80070490");
    expect(diagFirstRunAsync.detail).not.toContain("首次");
    expect(written).toHaveLength(1);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-win-toast-worker-mock-"));
    try {
      const mockWorkerPath = path.join(tmpDir, "mock-worker.ts");
      await writeFile(
        mockWorkerPath,
        [
          "declare const self: Worker;",
          "self.onmessage = (event) => {",
          "  const req = event.data;",
          '  if (req.xml.includes("STUCK_THEN_ERROR")) {',
          "    setTimeout(() => {",
          '      throw new Error("late_stale_worker_crash");',
          "    }, 560);",
          "    return;",
          "  }",
          '  if (req.xml.includes("DELAYED_SUCCESS")) {',
          "    setTimeout(() => {",
          '      self.postMessage({ id: req.id, ok: true, aumid: req.aumid, notificationSetting: "enabled" });',
          "    }, 120);",
          "    return;",
          "  }",
          '  if (req.xml.includes("SLOW_REQUEST")) {',
          "    setTimeout(() => {",
          '      self.postMessage({ id: req.id, ok: true, aumid: req.aumid, notificationSetting: "enabled" });',
          "    }, 200);",
          "    return;",
          "  }",
          '  self.postMessage({ id: req.id, ok: true, aumid: req.aumid, notificationSetting: "enabled" });',
          "};",
        ].join("\n"),
        "utf8",
      );

      const mockHref = pathToFileURL(mockWorkerPath).href;

      const dispatcher = createWindowsToastDispatcher({
        platform: "win32",
        env: {},
        allowInTestEnv: true,
        maxConcurrent: 1,
        workerUrl: mockHref,
      });

      const firstSlow = dispatcher.notify({ title: "SLOW_REQUEST", body: "1" });
      const secondFast = dispatcher.notify({ title: "FAST_REQUEST", body: "2" });
      const [r1, r2] = await Promise.all([firstSlow, secondFast]);
      expect(r1.ok).toBe(false);
      expect(r1.reason).toBe("evicted_by_concurrency_limit");
      expect(r2.ok).toBe(true);
      expect(r2.aumid).toBe(AMADEUS_TOAST_AUMID);
      expect(dispatcher.activeCount()).toBe(0);

      const timedOutReq = await dispatcher.notify({
        title: "STUCK_THEN_ERROR",
        timeoutMs: 500,
      });
      expect(timedOutReq).toEqual({
        ok: false,
        step: "worker_wait",
        reason: "timeout",
      });

      const recoveryReq = await dispatcher.notify({ title: "DELAYED_SUCCESS" });
      expect(recoveryReq.ok).toBe(true);
      expect(recoveryReq.aumid).toBe(AMADEUS_TOAST_AUMID);

      dispatcher.dispose();
      const afterDispose = await dispatcher.notify({ title: "after" });
      expect(afterDispose).toEqual({ ok: false, reason: "disposed" });

      const oneShotRunnerPath = path.join(tmpDir, "oneshot-exit-check.ts");
      const winToastModuleHref = new URL(
        "../../src/tui/platform/win-toast.ts",
        import.meta.url,
      ).href;
      await writeFile(
        oneShotRunnerPath,
        [
          `import { sendWindowsDesktopToast } from ${JSON.stringify(winToastModuleHref)};`,
          "const res = await sendWindowsDesktopToast(",
          '  { title: "FAST_REQUEST" },',
          `  { platform: "win32", env: {}, allowInTestEnv: true, keepAlive: true, workerUrl: ${JSON.stringify(mockHref)} },`,
          ");",
          "if (!res.ok) process.exit(2);",
        ].join("\n"),
        "utf8",
      );
      const proc = Bun.spawn([process.execPath, "run", oneShotRunnerPath], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const exitCode = await Promise.race([
        proc.exited,
        new Promise<number>((resolve) => setTimeout(() => resolve(999), 3000)),
      ]);
      if (exitCode === 999) {
        proc.kill();
      }
      expect(exitCode).toBe(0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("全新无打包 AUMID 首次投递 get_Setting 返回 0x80070490 时不阻断 Show 且准确复核诊断", () => {
    expect(formatHresultHex(HRESULT_ERROR_NOT_FOUND)).toBe("0x80070490");
    expect(isDisabledNotificationSetting("enabled")).toBe(false);
    expect(isDisabledNotificationSetting("unknown")).toBe(false);
    expect(isDisabledNotificationSetting("disabled_for_application")).toBe(true);
    expect(isDisabledNotificationSetting("disabled_for_user")).toBe(true);
    expect(isDisabledNotificationSetting("disabled_by_group_policy")).toBe(true);
    expect(isDisabledNotificationSetting("disabled_by_manifest")).toBe(true);

    const precheckNotFound = evaluateToastSettingPrecheck({
      hr: HRESULT_ERROR_NOT_FOUND,
      value: 0,
    });
    expect(precheckNotFound).toEqual({
      shouldBlock: false,
      notificationSetting: "unknown",
      settingCheckHresult: HRESULT_ERROR_NOT_FOUND,
      settingCheckHresultHex: "0x80070490",
    });

    const precheckEnabled = evaluateToastSettingPrecheck({ hr: 0, value: 0 });
    expect(precheckEnabled).toEqual({
      shouldBlock: false,
      notificationSetting: "enabled",
      notificationSettingCode: 0,
    });

    const precheckUnknownCode = evaluateToastSettingPrecheck({ hr: 0, value: 99 });
    expect(precheckUnknownCode).toEqual({
      shouldBlock: false,
      notificationSetting: "unknown",
      notificationSettingCode: 99,
    });

    for (const [code, expectedStatus] of [
      [1, "disabled_for_application"],
      [2, "disabled_for_user"],
      [3, "disabled_by_group_policy"],
      [4, "disabled_by_manifest"],
    ] as const) {
      expect(evaluateToastSettingPrecheck({ hr: 0, value: code })).toEqual({
        shouldBlock: true,
        notificationSetting: expectedStatus,
        notificationSettingCode: code,
        step: "check_notification_setting",
        reason: `notification_setting_disabled:${expectedStatus}`,
      });
    }

    if (
      precheckNotFound.shouldBlock ||
      precheckEnabled.shouldBlock ||
      precheckUnknownCode.shouldBlock
    ) {
      throw new Error("Expected non-blocking precheck decisions");
    }

    expect(
      probePostShowToastSetting(precheckEnabled, 0, () => {
        throw new Error("should_not_run_when_already_enabled");
      }),
    ).toBeUndefined();
    expect(
      probePostShowToastSetting(precheckNotFound, -2147024891, () => {
        throw new Error("should_not_run_when_show_failed");
      }),
    ).toBeUndefined();

    const thrownProbe = probePostShowToastSetting(precheckNotFound, 0, () => {
      throw new Error("recheck_vtable_boom\x1b[31m\nnext");
    });
    expect(thrownProbe).toEqual({
      kind: "exception",
      errorMessage: "recheck_vtable_boom\x1b[31m\nnext",
    });

    const showOkDespiteRecheckThrow = resolveToastOutcomeAfterShow({
      aumid: AMADEUS_TOAST_AUMID,
      precheck: precheckNotFound,
      hrShow: 0,
      ...(thrownProbe?.kind === "exception"
        ? { postShowSettingCheckError: thrownProbe.errorMessage }
        : {}),
    });
    expect(showOkDespiteRecheckThrow).toEqual({
      ok: true,
      aumid: AMADEUS_TOAST_AUMID,
      aumidRegistered: true,
      notificationSetting: "unknown",
      settingCheckHresult: HRESULT_ERROR_NOT_FOUND,
      settingCheckHresultHex: "0x80070490",
      postShowSettingCheckError: "recheck_vtable_boom\x1b[31m\nnext",
      hresult: 0,
      hresultHex: "0x00000000",
    });
    const diagRecheckThrown = formatWindowsToastDiagnostic(showOkDespiteRecheckThrow);
    expect(diagRecheckThrown.ok).toBe(true);
    expect(diagRecheckThrown.summary).toBe("已发送测试桌面通知");
    expect(diagRecheckThrown.detail).toContain("预检 0x80070490 / 复核异常 recheck_vtable_boom next");
    expect(diagRecheckThrown.detail).not.toContain("\x1b");
    expect(diagRecheckThrown.detail).not.toContain("首次");

    const firstShowImmediateSettingOk = resolveToastOutcomeAfterShow({
      aumid: AMADEUS_TOAST_AUMID,
      precheck: precheckNotFound,
      hrShow: 0,
      postShowSetting: { hr: 0, value: 0 },
    });
    expect(firstShowImmediateSettingOk).toEqual({
      ok: true,
      aumid: AMADEUS_TOAST_AUMID,
      aumidRegistered: true,
      notificationSetting: "enabled",
      notificationSettingCode: 0,
      settingCheckHresult: HRESULT_ERROR_NOT_FOUND,
      settingCheckHresultHex: "0x80070490",
      hresult: 0,
      hresultHex: "0x00000000",
    });
    const diagImmediate = formatWindowsToastDiagnostic(firstShowImmediateSettingOk);
    expect(diagImmediate.ok).toBe(true);
    expect(diagImmediate.summary).toBe("已发送测试桌面通知");
    expect(diagImmediate.detail).toContain(AMADEUS_TOAST_AUMID);
    expect(diagImmediate.detail).toContain("系统通知权限: enabled；预检 0x80070490，投递后复核已确认");
    expect(diagImmediate.detail).not.toContain("首次");

    const firstShowDistinctRecheckError = resolveToastOutcomeAfterShow({
      aumid: AMADEUS_TOAST_AUMID,
      precheck: precheckNotFound,
      hrShow: 0,
      postShowSetting: { hr: -2147024891, value: -1 },
    });
    expect(firstShowDistinctRecheckError).toEqual({
      ok: true,
      aumid: AMADEUS_TOAST_AUMID,
      aumidRegistered: true,
      notificationSetting: "unknown",
      settingCheckHresult: HRESULT_ERROR_NOT_FOUND,
      settingCheckHresultHex: "0x80070490",
      postShowSettingCheckHresult: -2147024891,
      postShowSettingCheckHresultHex: "0x80070005",
      hresult: 0,
      hresultHex: "0x00000000",
    });
    const diagDistinct = formatWindowsToastDiagnostic(firstShowDistinctRecheckError);
    expect(diagDistinct.ok).toBe(true);
    expect(diagDistinct.summary).toBe("已发送测试桌面通知");
    expect(diagDistinct.detail).toContain("系统通知权限: 未确认 [unknown，预检 0x80070490 / 复核 0x80070005]");
    expect(diagDistinct.detail).not.toContain("首次");

    const precheckAccessDenied = evaluateToastSettingPrecheck({
      hr: -2147024891,
      value: 0,
    });
    if (precheckAccessDenied.shouldBlock) {
      throw new Error("Expected non-blocking precheck for access denied");
    }
    const nonNotFoundShowOk = resolveToastOutcomeAfterShow({
      aumid: AMADEUS_TOAST_AUMID,
      precheck: precheckAccessDenied,
      hrShow: 0,
      postShowSetting: { hr: -2147024891, value: -1 },
    });
    const diagNonNotFound = formatWindowsToastDiagnostic(nonNotFoundShowOk);
    expect(diagNonNotFound.ok).toBe(true);
    expect(diagNonNotFound.detail).toContain("预检 0x80070005 / 复核 0x80070005");
    expect(diagNonNotFound.detail).not.toContain("首次");

    const unknownEnumShowOk = resolveToastOutcomeAfterShow({
      aumid: AMADEUS_TOAST_AUMID,
      precheck: precheckUnknownCode,
      hrShow: 0,
      postShowSetting: { hr: 0, value: 99 },
    });
    const diagUnknownEnum = formatWindowsToastDiagnostic(unknownEnumShowOk);
    expect(diagUnknownEnum.ok).toBe(true);
    expect(diagUnknownEnum.detail).toContain("系统通知权限: 未确认 [unknown，状态码 code=99]");
    expect(diagUnknownEnum.detail).not.toContain("首次");

    const postShowDiscoveredDisabled = resolveToastOutcomeAfterShow({
      aumid: AMADEUS_TOAST_AUMID,
      precheck: precheckNotFound,
      hrShow: 0,
      postShowSetting: { hr: 0, value: 4 },
    });
    expect(postShowDiscoveredDisabled.ok).toBe(false);
    expect(postShowDiscoveredDisabled.notificationSetting).toBe("disabled_by_manifest");
    expect(postShowDiscoveredDisabled.step).toBe("check_notification_setting");
    const diagManifestDisabled = formatWindowsToastDiagnostic(postShowDiscoveredDisabled);
    expect(diagManifestDisabled.ok).toBe(false);
    expect(diagManifestDisabled.summary).toContain("disabled_by_manifest");
    expect(diagManifestDisabled.detail).toContain("code=4");

    const firstShowFailed = resolveToastOutcomeAfterShow({
      aumid: AMADEUS_TOAST_AUMID,
      precheck: precheckNotFound,
      hrShow: -2147024891,
    });
    expect(firstShowFailed).toEqual({
      ok: false,
      aumid: AMADEUS_TOAST_AUMID,
      aumidRegistered: true,
      notificationSetting: "unknown",
      settingCheckHresult: HRESULT_ERROR_NOT_FOUND,
      settingCheckHresultHex: "0x80070490",
      step: "show_toast",
      hresult: -2147024891,
      hresultHex: "0x80070005",
      reason: "show_toast:0x80070005",
    });
    const diagShowFailed = formatWindowsToastDiagnostic(firstShowFailed);
    expect(diagShowFailed.ok).toBe(false);
    expect(diagShowFailed.summary).toBe("桌面通知投递失败（0x80070005）");
    expect(diagShowFailed.detail).toContain("步骤 show_toast");
    expect(diagShowFailed.detail).toContain("0x80070005");
    expect(diagShowFailed.detail).toContain("预检 get_setting: 0x80070490");

    const regularShowOk = resolveToastOutcomeAfterShow({
      aumid: AMADEUS_TOAST_AUMID,
      precheck: precheckEnabled,
      hrShow: 0,
    });
    expect(regularShowOk).toEqual({
      ok: true,
      aumid: AMADEUS_TOAST_AUMID,
      aumidRegistered: true,
      notificationSetting: "enabled",
      notificationSettingCode: 0,
      hresult: 0,
      hresultHex: "0x00000000",
    });
    const diagRegularOk = formatWindowsToastDiagnostic(regularShowOk);
    expect(diagRegularOk.ok).toBe(true);
    expect(diagRegularOk.detail).toBe(
      `已通过 Windows 原生 WinRT 通道投递测试通知（AUMID: ${AMADEUS_TOAST_AUMID}，系统通知权限: enabled）。`,
    );
  });
});
