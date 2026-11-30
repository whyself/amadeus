import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const AMADEUS_TOAST_AUMID = "Amadeus.PersonalAgent";
export const AMADEUS_TOAST_DISPLAY_NAME = "Amadeus";
export const AMADEUS_TOAST_ICON_BG_COLOR = "00000000";
export const AMADEUS_TOAST_REGISTRY_SUBKEY_PREFIX = "Software\\Classes\\AppUserModelId\\";

export const WINRT_TOAST_MAX_TITLE_UNITS = 128;
export const WINRT_TOAST_MAX_BODY_UNITS = 512;
export const DEFAULT_TOAST_WORKER_TIMEOUT_MS = 5000;
export const DEFAULT_TOAST_MAX_CONCURRENT = 4;
export const HRESULT_ERROR_NOT_FOUND = -2147023728;

export const IID_IXML_DOCUMENT = "f7f3a506-1e87-42d6-bcfb-b8c809fa5494";
export const IID_IXML_DOCUMENT_IO = "6cd0e74e-ee65-4489-9ebf-ca43e87ba637";
export const IID_ITOAST_NOTIFICATION_FACTORY = "04124b20-82c6-4229-b109-fd9ed4662b53";
export const IID_ITOAST_NOTIFICATION_MANAGER_STATICS = "50ac103f-d235-4598-bbef-98fe4d1a3ad4";

const SAFE_AUMID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const GUID_HEX_RE = /^[0-9a-fA-F]{32}$/;
const TEST_SCRIPT_BASENAME_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const BUN_EXECUTABLE_BASENAME_RE = /^bun(?:\.exe)?$/i;
const BUN_INLINE_EVAL_FLAGS = new Set<string>(["-e", "--eval", "-p", "--print"]);
const BUN_GLOBAL_VALUE_FLAGS = new Set<string>([
  "--elide-lines",
  "-F",
  "--filter",
  "--shell",
  "--watch-kill-signal",
  "-r",
  "--preload",
  "--require",
  "--import",
  "--cpu-prof-name",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--heap-prof-name",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--install",
  "--port",
  "-u",
  "--origin",
  "--conditions",
  "--fetch-preconnect",
  "--max-http-header-size",
  "--dns-result-order",
  "--redirect-warnings",
  "--disable-warning",
  "--title",
  "--unhandled-rejections",
  "--console-depth",
  "--user-agent",
  "--cron-title",
  "--cron-period",
  "--main-fields",
  "--extension-order",
  "--tsconfig-override",
  "-d",
  "--define",
  "--drop",
  "--feature",
  "-l",
  "--loader",
  "--jsx-factory",
  "--jsx-fragment",
  "--jsx-import-source",
  "--jsx-runtime",
  "--env-file",
  "--cwd",
  "-c",
  "--config",
]);

export type WindowsNotificationSettingStatus =
  | "enabled"
  | "disabled_for_application"
  | "disabled_for_user"
  | "disabled_by_group_policy"
  | "disabled_by_manifest"
  | "unknown";

export type DisabledWindowsNotificationSettingStatus =
  | "disabled_for_application"
  | "disabled_for_user"
  | "disabled_by_group_policy"
  | "disabled_by_manifest";

export interface WindowsToastSettingCallResult {
  readonly hr: number;
  readonly value: number;
}

export interface WindowsToastSettingPrecheckAllowed {
  readonly shouldBlock: false;
  readonly notificationSetting: "enabled" | "unknown";
  readonly notificationSettingCode?: number;
  readonly settingCheckHresult?: number;
  readonly settingCheckHresultHex?: string;
}

export interface WindowsToastSettingPrecheckBlocked {
  readonly shouldBlock: true;
  readonly notificationSetting: DisabledWindowsNotificationSettingStatus;
  readonly notificationSettingCode: number;
  readonly step: "check_notification_setting";
  readonly reason: string;
}

export type WindowsToastSettingPrecheckDecision =
  | WindowsToastSettingPrecheckAllowed
  | WindowsToastSettingPrecheckBlocked;

export type PostShowToastSettingProbeResult =
  | {
      readonly kind: "result";
      readonly result: WindowsToastSettingCallResult;
    }
  | {
      readonly kind: "exception";
      readonly errorMessage: string;
    };

export type WindowsToastGateBlockReason =
  | "unsupported_platform"
  | "not_tty"
  | "disabled_by_env"
  | "suppressed_in_test_env";

export interface WindowsToastGateDecision {
  readonly allowed: boolean;
  readonly reason?: WindowsToastGateBlockReason;
}

export interface WindowsToastParams {
  readonly title: string;
  readonly body?: string;
  readonly silent?: boolean;
  readonly timeoutMs?: number;
}

export interface NormalizedWindowsToastContent {
  readonly title: string;
  readonly body: string;
}

export interface WindowsToastWorkerRequest {
  readonly id: number;
  readonly aumid: string;
  readonly displayName: string;
  readonly iconPath?: string;
  readonly iconBackgroundColor?: string;
  readonly xml: string;
}

export interface WindowsToastOutcome {
  readonly ok: boolean;
  readonly aumid?: string;
  readonly aumidRegistered?: boolean;
  readonly notificationSetting?: WindowsNotificationSettingStatus;
  readonly notificationSettingCode?: number;
  readonly settingCheckHresult?: number;
  readonly settingCheckHresultHex?: string;
  readonly postShowSettingCheckHresult?: number;
  readonly postShowSettingCheckHresultHex?: string;
  readonly postShowSettingCheckError?: string;
  readonly hresult?: number;
  readonly hresultHex?: string;
  readonly step?: string;
  readonly reason?: string;
}

export interface WindowsToastWorkerResponse extends WindowsToastOutcome {
  readonly id: number;
}

export interface WindowsToastDiagnosticText {
  readonly ok: boolean;
  readonly summary: string;
  readonly detail: string;
}

export interface WindowsToastDispatcher {
  notify(params: WindowsToastParams): Promise<WindowsToastOutcome>;
  activeCount(): number;
  dispose(): void;
}

export interface CreateWindowsToastDispatcherOptions {
  readonly defaultTimeoutMs?: number;
  readonly maxConcurrent?: number;
  readonly keepAlive?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowInTestEnv?: boolean;
  readonly isTestRunner?: boolean;
  readonly aumid?: string;
  readonly displayName?: string;
  readonly iconPath?: string | null;
  readonly workerUrl?: string;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function stripTerminalEscapeSequences(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 0x9b) {
      i += 1;
      while (i < raw.length) {
        const c = raw.charCodeAt(i);
        i += 1;
        if (c >= 0x40 && c <= 0x7e) break;
      }
      continue;
    }
    if (code === 0x9d) {
      i += 1;
      while (i < raw.length) {
        const c = raw.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (code === 0x90 || code === 0x98 || code === 0x9f || code === 0x9e) {
      i += 1;
      while (i < raw.length) {
        const c = raw.charCodeAt(i);
        if (c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (code === 0x1b) {
      const next = raw.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === 0x5d) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          if (c === 0x07 || c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next === 0x50 || next === 0x58 || next === 0x5f || next === 0x5e) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          if (c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next >= 0x20 && next <= 0x2f) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          if (c >= 0x20 && c <= 0x2f) {
            i += 1;
            continue;
          }
          if (c >= 0x30 && c <= 0x7e) {
            i += 1;
          }
          break;
        }
        continue;
      }
      i += next >= 0x30 && next <= 0x7e ? 2 : 1;
      continue;
    }
    out += raw[i] ?? "";
    i += 1;
  }
  return out;
}

export function sanitizeWindowsToastText(
  raw: string,
  options?: { readonly multiline?: boolean },
): string {
  const multiline = options?.multiline === true;
  const cleaned = stripTerminalEscapeSequences(raw);
  let out = "";
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (isHighSurrogate(code)) {
      const next = i + 1 < cleaned.length ? cleaned.charCodeAt(i + 1) : 0;
      if (isLowSurrogate(next)) {
        out += cleaned[i] ?? "";
        out += cleaned[i + 1] ?? "";
        i += 1;
      }
      continue;
    }
    if (isLowSurrogate(code)) {
      continue;
    }
    if (code === 0x0a) {
      out += multiline ? "\n" : " ";
      continue;
    }
    if (code === 0x0d || code === 0x09) {
      out += " ";
      continue;
    }
    if (
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      continue;
    }
    out += cleaned[i] ?? "";
  }
  if (!multiline) {
    return out.replace(/\s+/g, " ").trim();
  }
  return out
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function truncateUtf16CodeUnits(text: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0 || text.length === 0) return "";

  let validUnits = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (isLowSurrogate(next)) {
        validUnits += text[i] ?? "";
        validUnits += text[i + 1] ?? "";
        i += 1;
      }
      continue;
    }
    if (isLowSurrogate(code)) {
      continue;
    }
    validUnits += text[i] ?? "";
  }

  if (validUnits.length <= maxCodeUnits) {
    return validUnits;
  }
  if (maxCodeUnits === 1) {
    return "…";
  }

  const prefixLimit = maxCodeUnits - 1;
  let out = "";
  let i = 0;
  while (i < validUnits.length) {
    const code = validUnits.charCodeAt(i);
    const step = isHighSurrogate(code) ? 2 : 1;
    if (out.length + step > prefixLimit) {
      break;
    }
    out += validUnits.slice(i, i + step);
    i += step;
  }
  return `${out}…`;
}

export function escapeToastXmlText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (ch === "&") {
      out += "&amp;";
    } else if (ch === "<") {
      out += "&lt;";
    } else if (ch === ">") {
      out += "&gt;";
    } else if (ch === '"') {
      out += "&quot;";
    } else if (ch === "'") {
      out += "&apos;";
    } else {
      out += ch;
    }
  }
  return out;
}

export function encodeUtf16LeNullTerminatedClean(raw: string): Uint8Array {
  const units: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0) continue;
    if (isHighSurrogate(code)) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (isLowSurrogate(next)) {
        units.push(code, next);
        i += 1;
      }
      continue;
    }
    if (isLowSurrogate(code)) {
      continue;
    }
    units.push(code);
  }
  const bytes = new Uint8Array((units.length + 1) * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < units.length; i += 1) {
    view.setUint16(i * 2, units[i] ?? 0, true);
  }
  view.setUint16(units.length * 2, 0, true);
  return bytes;
}

export function guidToBytesLe(guid: string): Uint8Array {
  const clean = guid.replace(/[{}-]/g, "");
  if (!GUID_HEX_RE.test(clean)) {
    throw new RangeError(`Invalid GUID string: "${guid}"`);
  }
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setUint32(0, Number.parseInt(clean.slice(0, 8), 16) >>> 0, true);
  view.setUint16(4, Number.parseInt(clean.slice(8, 12), 16) & 0xffff, true);
  view.setUint16(6, Number.parseInt(clean.slice(12, 16), 16) & 0xffff, true);
  for (let i = 0; i < 8; i += 1) {
    out[8 + i] = Number.parseInt(clean.slice(16 + i * 2, 18 + i * 2), 16) & 0xff;
  }
  return out;
}

export function isValidToastAumid(aumid: string): boolean {
  return SAFE_AUMID_RE.test(aumid);
}

export function resolveBundledRootUrl(moduleUrl: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(moduleUrl);
  } catch {
    decoded = moduleUrl;
  }
  const winMatch = /^(file:\/\/\/B:\/~BUN\/root\/)/i.exec(decoded);
  if (winMatch?.[1]) {
    return winMatch[1];
  }
  const unixMatch = /^(file:\/\/\/\$bunfs\/root\/)/.exec(decoded);
  if (unixMatch?.[1]) {
    return unixMatch[1];
  }
  return null;
}

export function resolvePlatformWorkerUrl(
  relativeSourceSpec: string,
  bundledEntryPath: string,
  moduleUrl: string = import.meta.url,
): string {
  const bundledRoot = resolveBundledRootUrl(moduleUrl);
  if (bundledRoot !== null) {
    return new URL(bundledEntryPath, bundledRoot).href;
  }
  return new URL(relativeSourceSpec, moduleUrl).href;
}

export function resolveWinToastWorkerUrl(moduleUrl: string = import.meta.url): string {
  return resolvePlatformWorkerUrl(
    "./win-toast-worker.ts",
    "src/tui/platform/win-toast-worker.js",
    moduleUrl,
  );
}

export function resolveDefaultAmadeusIconPath(
  moduleUrl: string = import.meta.url,
  execPath: string = process.execPath,
): string {
  if (resolveBundledRootUrl(moduleUrl) !== null) {
    return path.join(path.dirname(execPath), "assets", "icons", "amadeus-icon-256.png");
  }
  const sourcePath = fileURLToPath(
    new URL("../../../assets/icons/amadeus-icon-256.png", moduleUrl),
  );
  if (existsSync(sourcePath)) {
    return sourcePath;
  }
  const portablePath = path.join(
    path.dirname(execPath),
    "assets",
    "icons",
    "amadeus-icon-256.png",
  );
  if (existsSync(portablePath)) {
    return portablePath;
  }
  return sourcePath;
}

export function normalizeWindowsToastContent(
  params: Pick<WindowsToastParams, "title" | "body">,
): NormalizedWindowsToastContent {
  const cleanTitle = sanitizeWindowsToastText(params.title, { multiline: false });
  const cleanBody = params.body
    ? sanitizeWindowsToastText(params.body, { multiline: true })
    : "";

  const resolvedTitle = cleanBody.length > 0 ? cleanTitle || AMADEUS_TOAST_DISPLAY_NAME : AMADEUS_TOAST_DISPLAY_NAME;
  const resolvedBody = cleanBody.length > 0 ? cleanBody : cleanTitle || "Amadeus 提醒";

  return {
    title: truncateUtf16CodeUnits(resolvedTitle, WINRT_TOAST_MAX_TITLE_UNITS),
    body: truncateUtf16CodeUnits(resolvedBody, WINRT_TOAST_MAX_BODY_UNITS),
  };
}

export function buildWindowsToastXml(params: {
  readonly title: string;
  readonly body?: string;
  readonly silent?: boolean;
}): string {
  const normalized = normalizeWindowsToastContent(params);
  const escapedTitle = escapeToastXmlText(normalized.title);
  const escapedBody = escapeToastXmlText(normalized.body);
  const audioNode =
    params.silent === true
      ? '<audio silent="true"/>'
      : '<audio src="ms-winsoundevent:Notification.Default" loop="false"/>';
  return `<toast><visual><binding template="ToastGeneric"><text>${escapedTitle}</text><text>${escapedBody}</text></binding></visual>${audioNode}</toast>`;
}

export function mapNotificationSettingCode(code: number): WindowsNotificationSettingStatus {
  switch (code) {
    case 0:
      return "enabled";
    case 1:
      return "disabled_for_application";
    case 2:
      return "disabled_for_user";
    case 3:
      return "disabled_by_group_policy";
    case 4:
      return "disabled_by_manifest";
    default:
      return "unknown";
  }
}

export function isDisabledNotificationSetting(
  status: WindowsNotificationSettingStatus,
): status is DisabledWindowsNotificationSettingStatus {
  return (
    status === "disabled_for_application" ||
    status === "disabled_for_user" ||
    status === "disabled_by_group_policy" ||
    status === "disabled_by_manifest"
  );
}

export function formatHresultHex(hr: number): string {
  const unsigned = (Math.trunc(hr) >>> 0).toString(16).padStart(8, "0");
  return `0x${unsigned}`;
}

export function evaluateToastSettingPrecheck(
  settingRes: WindowsToastSettingCallResult,
): WindowsToastSettingPrecheckDecision {
  if (settingRes.hr < 0) {
    return {
      shouldBlock: false,
      notificationSetting: "unknown",
      settingCheckHresult: settingRes.hr,
      settingCheckHresultHex: formatHresultHex(settingRes.hr),
    };
  }
  const mapped = mapNotificationSettingCode(settingRes.value);
  if (isDisabledNotificationSetting(mapped)) {
    return {
      shouldBlock: true,
      notificationSetting: mapped,
      notificationSettingCode: settingRes.value,
      step: "check_notification_setting",
      reason: `notification_setting_disabled:${mapped}`,
    };
  }
  return {
    shouldBlock: false,
    notificationSetting: mapped,
    notificationSettingCode: settingRes.value,
  };
}

export function probePostShowToastSetting(
  precheck: WindowsToastSettingPrecheckAllowed,
  hrShow: number,
  readSetting: () => WindowsToastSettingCallResult,
): PostShowToastSettingProbeResult | undefined {
  if (hrShow < 0 || precheck.notificationSetting === "enabled") {
    return undefined;
  }
  try {
    return {
      kind: "result",
      result: readSetting(),
    };
  } catch (error) {
    return {
      kind: "exception",
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

export function resolveToastOutcomeAfterShow(params: {
  readonly aumid: string;
  readonly precheck: WindowsToastSettingPrecheckAllowed;
  readonly hrShow: number;
  readonly postShowSetting?: WindowsToastSettingCallResult;
  readonly postShowSettingCheckError?: string;
}): WindowsToastOutcome {
  const showHex = formatHresultHex(params.hrShow);
  if (params.hrShow < 0) {
    return {
      ok: false,
      aumid: params.aumid,
      aumidRegistered: true,
      notificationSetting: params.precheck.notificationSetting,
      ...(params.precheck.notificationSettingCode !== undefined
        ? { notificationSettingCode: params.precheck.notificationSettingCode }
        : {}),
      ...(params.precheck.settingCheckHresult !== undefined
        ? { settingCheckHresult: params.precheck.settingCheckHresult }
        : {}),
      ...(params.precheck.settingCheckHresultHex !== undefined
        ? { settingCheckHresultHex: params.precheck.settingCheckHresultHex }
        : {}),
      step: "show_toast",
      hresult: params.hrShow,
      hresultHex: showHex,
      reason: `show_toast:${showHex}`,
    };
  }

  if (params.postShowSettingCheckError !== undefined) {
    return {
      ok: true,
      aumid: params.aumid,
      aumidRegistered: true,
      notificationSetting: "unknown",
      ...(params.precheck.notificationSettingCode !== undefined
        ? { notificationSettingCode: params.precheck.notificationSettingCode }
        : {}),
      ...(params.precheck.settingCheckHresult !== undefined
        ? { settingCheckHresult: params.precheck.settingCheckHresult }
        : {}),
      ...(params.precheck.settingCheckHresultHex !== undefined
        ? { settingCheckHresultHex: params.precheck.settingCheckHresultHex }
        : {}),
      postShowSettingCheckError: params.postShowSettingCheckError,
      hresult: params.hrShow,
      hresultHex: showHex,
    };
  }

  if (params.postShowSetting !== undefined) {
    if (params.postShowSetting.hr >= 0) {
      const postMapped = mapNotificationSettingCode(params.postShowSetting.value);
      if (isDisabledNotificationSetting(postMapped)) {
        return {
          ok: false,
          aumid: params.aumid,
          aumidRegistered: true,
          notificationSetting: postMapped,
          notificationSettingCode: params.postShowSetting.value,
          ...(params.precheck.settingCheckHresult !== undefined
            ? { settingCheckHresult: params.precheck.settingCheckHresult }
            : {}),
          ...(params.precheck.settingCheckHresultHex !== undefined
            ? { settingCheckHresultHex: params.precheck.settingCheckHresultHex }
            : {}),
          step: "check_notification_setting",
          reason: `notification_setting_disabled:${postMapped}`,
        };
      }
      return {
        ok: true,
        aumid: params.aumid,
        aumidRegistered: true,
        notificationSetting: postMapped,
        notificationSettingCode: params.postShowSetting.value,
        ...(params.precheck.settingCheckHresult !== undefined
          ? { settingCheckHresult: params.precheck.settingCheckHresult }
          : {}),
        ...(params.precheck.settingCheckHresultHex !== undefined
          ? { settingCheckHresultHex: params.precheck.settingCheckHresultHex }
          : {}),
        hresult: params.hrShow,
        hresultHex: showHex,
      };
    }
    return {
      ok: true,
      aumid: params.aumid,
      aumidRegistered: true,
      notificationSetting: "unknown",
      ...(params.precheck.notificationSettingCode !== undefined
        ? { notificationSettingCode: params.precheck.notificationSettingCode }
        : {}),
      ...(params.precheck.settingCheckHresult !== undefined
        ? { settingCheckHresult: params.precheck.settingCheckHresult }
        : {}),
      ...(params.precheck.settingCheckHresultHex !== undefined
        ? { settingCheckHresultHex: params.precheck.settingCheckHresultHex }
        : {}),
      postShowSettingCheckHresult: params.postShowSetting.hr,
      postShowSettingCheckHresultHex: formatHresultHex(params.postShowSetting.hr),
      hresult: params.hrShow,
      hresultHex: showHex,
    };
  }

  return {
    ok: true,
    aumid: params.aumid,
    aumidRegistered: true,
    notificationSetting: params.precheck.notificationSetting,
    ...(params.precheck.notificationSettingCode !== undefined
      ? { notificationSettingCode: params.precheck.notificationSettingCode }
      : {}),
    ...(params.precheck.settingCheckHresult !== undefined
      ? { settingCheckHresult: params.precheck.settingCheckHresult }
      : {}),
    ...(params.precheck.settingCheckHresultHex !== undefined
      ? { settingCheckHresultHex: params.precheck.settingCheckHresultHex }
      : {}),
    hresult: params.hrShow,
    hresultHex: showHex,
  };
}

function extractBasename(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^"+|"+$/g, "");
  const parts = trimmed.split(/[/\\]/);
  return parts[parts.length - 1] ?? "";
}

export function tokenizeCommandLine(rawCmdLine: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  let tokenStarted = false;
  for (let i = 0; i < rawCmdLine.length; i += 1) {
    const ch = rawCmdLine[i] ?? "";
    if (ch === '"') {
      inQuotes = !inQuotes;
      tokenStarted = true;
      continue;
    }
    if (!inQuotes && (ch === " " || ch === "\t" || ch === "\r" || ch === "\n")) {
      if (tokenStarted) {
        tokens.push(current);
        current = "";
        tokenStarted = false;
      }
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (tokenStarted) {
    tokens.push(current);
  }
  return tokens;
}

export function isBunTestArgvTokens(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const exeBase = extractBasename(tokens[0] ?? "");
  if (!BUN_EXECUTABLE_BASENAME_RE.test(exeBase)) {
    return false;
  }
  let afterDoubleDash = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = (tokens[i] ?? "").trim();
    if (token.length === 0) continue;
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith("-")) {
      const eqIdx = token.indexOf("=");
      const flagName = eqIdx === -1 ? token : token.slice(0, eqIdx);
      if (BUN_INLINE_EVAL_FLAGS.has(flagName)) {
        return false;
      }
      if (eqIdx === -1 && BUN_GLOBAL_VALUE_FLAGS.has(flagName)) {
        i += 1;
      }
      continue;
    }
    const lower = token.toLowerCase();
    if (lower === "test" || lower === "wiptest") {
      return true;
    }
    return TEST_SCRIPT_BASENAME_RE.test(extractBasename(token));
  }
  return false;
}

export function isBunTestCommandLine(rawCmdLine: string): boolean {
  return isBunTestArgvTokens(tokenizeCommandLine(rawCmdLine));
}

export function detectBunTestRunner(probe?: {
  readonly bunMain?: string;
  readonly argv?: readonly string[];
}): boolean {
  const mainPath =
    probe !== undefined ? probe.bunMain : typeof Bun !== "undefined" ? Bun.main : undefined;
  if (mainPath && TEST_SCRIPT_BASENAME_RE.test(extractBasename(mainPath))) {
    return true;
  }
  const argv = probe?.argv ?? process.argv;
  return isBunTestArgvTokens(argv);
}

export function isAutomatedTestEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly isTestRunner?: boolean },
): boolean {
  if (env["NODE_ENV"] === "test" || env["BUN_ENV"] === "test") {
    return true;
  }
  return options?.isTestRunner ?? detectBunTestRunner();
}

export function evaluateWindowsDesktopToastGate(
  stdout: Pick<NodeJS.WriteStream, "isTTY" | "write"> | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  options?: { readonly isTestRunner?: boolean },
): WindowsToastGateDecision {
  if (platform !== "win32") {
    return { allowed: false, reason: "unsupported_platform" };
  }
  if (!stdout || stdout.isTTY !== true) {
    return { allowed: false, reason: "not_tty" };
  }
  if (env["AMADEUS_TUI_NOTIFICATIONS"] === "0") {
    return { allowed: false, reason: "disabled_by_env" };
  }
  if (isAutomatedTestEnvironment(env, options)) {
    return { allowed: false, reason: "suppressed_in_test_env" };
  }
  return { allowed: true };
}

export function shouldSendWindowsDesktopToast(
  stdout: Pick<NodeJS.WriteStream, "isTTY" | "write"> | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  options?: { readonly isTestRunner?: boolean },
): boolean {
  return evaluateWindowsDesktopToastGate(stdout, env, platform, options).allowed;
}

export function formatWindowsToastDiagnostic(
  outcome: WindowsToastOutcome,
): WindowsToastDiagnosticText {
  const precheckHex =
    outcome.settingCheckHresultHex ??
    (outcome.settingCheckHresult !== undefined
      ? formatHresultHex(outcome.settingCheckHresult)
      : null);
  const recheckHex =
    outcome.postShowSettingCheckHresultHex ??
    (outcome.postShowSettingCheckHresult !== undefined
      ? formatHresultHex(outcome.postShowSettingCheckHresult)
      : null);
  const recheckErr = outcome.postShowSettingCheckError
    ? sanitizeWindowsToastText(outcome.postShowSettingCheckError, { multiline: false })
    : null;

  if (outcome.ok) {
    const aumid = outcome.aumid ?? AMADEUS_TOAST_AUMID;
    const setting = outcome.notificationSetting ?? "enabled";
    if (setting === "unknown") {
      const checkParts: string[] = [];
      if (precheckHex) {
        checkParts.push(`预检 ${precheckHex}`);
      } else if (outcome.notificationSettingCode !== undefined) {
        checkParts.push(`状态码 code=${outcome.notificationSettingCode}`);
      }
      if (recheckHex) {
        checkParts.push(`复核 ${recheckHex}`);
      } else if (recheckErr) {
        checkParts.push(`复核异常 ${recheckErr}`);
      }
      const checkDetail = checkParts.length > 0 ? `，${checkParts.join(" / ")}` : "";
      return {
        ok: true,
        summary: "已发送测试桌面通知",
        detail: `已通过 Windows 原生 WinRT 通道投递测试通知（AUMID: ${aumid}，系统通知权限: 未确认 [unknown${checkDetail}]）。`,
      };
    }
    const recheckNote = precheckHex ? `；预检 ${precheckHex}，投递后复核已确认` : "";
    return {
      ok: true,
      summary: "已发送测试桌面通知",
      detail: `已通过 Windows 原生 WinRT 通道投递测试通知（AUMID: ${aumid}，系统通知权限: ${setting}${recheckNote}）。`,
    };
  }

  const reason = outcome.reason ?? "unknown_failure";
  if (reason === "disabled_by_env") {
    return {
      ok: false,
      summary: "桌面通知已被环境变量禁用",
      detail: "当前检测到环境变量 AMADEUS_TUI_NOTIFICATIONS=0，终端响铃与 Windows 桌面通知均已被抑制。",
    };
  }
  if (reason === "not_tty") {
    return {
      ok: false,
      summary: "当前非交互式终端，未发送桌面通知",
      detail: "stdout.isTTY 不为 true，桌面通知仅在真实交互式终端会话中启用。",
    };
  }
  if (reason === "unsupported_platform") {
    return {
      ok: false,
      summary: "当前平台不支持 Windows 原生桌面通知",
      detail: "Windows 原生 WinRT 桌面通知仅在 win32 平台可用，当前环境仅保留终端控制序列通道。",
    };
  }
  if (reason === "suppressed_in_test_env") {
    return {
      ok: false,
      summary: "测试环境已抑制真实桌面通知",
      detail: "检测到 NODE_ENV=test 或 BUN_ENV=test，已跳过注册表写入与系统弹窗。",
    };
  }

  if (outcome.notificationSetting && isDisabledNotificationSetting(outcome.notificationSetting)) {
    const codeSuffix =
      outcome.notificationSettingCode !== undefined
        ? ` (code=${outcome.notificationSettingCode})`
        : "";
    const settingHint =
      outcome.notificationSetting === "disabled_for_application"
        ? "Windows 系统设置中已关闭 Amadeus 应用的通知开关（设置 → 系统 → 通知 → Amadeus）。"
        : outcome.notificationSetting === "disabled_for_user"
          ? "Windows 系统设置中已全局关闭当前用户的通知权限（设置 → 系统 → 通知）。"
          : outcome.notificationSetting === "disabled_by_group_policy"
            ? "当前系统组策略禁用了桌面通知（disabled_by_group_policy）。"
            : "当前应用清单禁用了桌面通知（disabled_by_manifest）。";
    return {
      ok: false,
      summary: `桌面通知被系统设置禁用（${outcome.notificationSetting}）`,
      detail: `${settingHint} 状态枚举: ${outcome.notificationSetting}${codeSuffix}。`,
    };
  }

  const stepPart = outcome.step ? `步骤 ${outcome.step}` : "投递过程";
  const hrPart =
    outcome.hresultHex ??
    (outcome.hresult !== undefined ? formatHresultHex(outcome.hresult) : null);
  const extraParts: string[] = [];
  if (precheckHex) {
    extraParts.push(`预检 get_setting: ${precheckHex}`);
  }
  if (recheckHex) {
    extraParts.push(`复核 get_setting: ${recheckHex}`);
  }
  const precheckSuffix = extraParts.length > 0 ? `；${extraParts.join("，")}` : "";
  return {
    ok: false,
    summary: hrPart
      ? `桌面通知投递失败（${hrPart}）`
      : `桌面通知投递失败（${reason}）`,
    detail: hrPart
      ? `WinRT 桌面通知在${stepPart}返回错误码 ${hrPart}（原因: ${reason}${precheckSuffix}）。`
      : `WinRT 桌面通知在${stepPart}未完成（原因: ${reason}${precheckSuffix}）。`,
  };
}

interface QueuedToastTask {
  readonly request: WindowsToastWorkerRequest;
  readonly timeoutMs: number;
  settled: boolean;
  readonly settle: (outcome: WindowsToastOutcome) => void;
}

interface InFlightToastTask {
  readonly task: QueuedToastTask;
  readonly hardTimer: ReturnType<typeof setTimeout>;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof timer.unref === "function"
  ) {
    timer.unref();
  }
}

function unrefWorker(worker: Worker): void {
  const candidate: { readonly terminate: () => void; readonly unref?: () => void } = worker;
  if (typeof candidate.unref === "function") {
    candidate.unref();
  }
}

export function createWindowsToastDispatcher(
  options?: CreateWindowsToastDispatcherOptions,
): WindowsToastDispatcher {
  const defaultTimeoutMs = Math.max(
    500,
    options?.defaultTimeoutMs ?? DEFAULT_TOAST_WORKER_TIMEOUT_MS,
  );
  const maxConcurrent = Math.max(1, options?.maxConcurrent ?? DEFAULT_TOAST_MAX_CONCURRENT);
  const keepAlive = options?.keepAlive === true;
  const targetPlatform = options?.platform ?? process.platform;
  const getEnv = (): Readonly<Record<string, string | undefined>> => options?.env ?? process.env;
  const allowInTestEnv = options?.allowInTestEnv === true;
  const resolvedAumid = options?.aumid ?? AMADEUS_TOAST_AUMID;
  const resolvedDisplayName = options?.displayName ?? AMADEUS_TOAST_DISPLAY_NAME;
  const resolvedIconPath =
    options?.iconPath === null
      ? undefined
      : (options?.iconPath ?? resolveDefaultAmadeusIconPath());
  const workerHref = options?.workerUrl ?? resolveWinToastWorkerUrl();

  let nextId = 1;
  let disposed = false;
  let sharedWorker: Worker | null = null;
  let inFlight: InFlightToastTask | null = null;
  const pendingQueue: QueuedToastTask[] = [];

  const terminateSharedWorkerNow = (): void => {
    const current = sharedWorker;
    sharedWorker = null;
    if (!current) return;
    current.onmessage = null;
    current.onerror = null;
    try {
      current.terminate();
    } catch {
      void 0;
    }
  };

  const pumpNext = (): void => {
    if (inFlight !== null) return;
    if (disposed || pendingQueue.length === 0) {
      if (disposed) {
        terminateSharedWorkerNow();
      }
      return;
    }

    const nextTask = pendingQueue.shift();
    if (!nextTask) return;

    if (!sharedWorker) {
      try {
        const created = new Worker(workerHref);
        if (!keepAlive) {
          unrefWorker(created);
        }
        created.onmessage = (event: MessageEvent<WindowsToastWorkerResponse>) => {
          if (sharedWorker !== created) return;
          const data = event.data;
          if (!data || !inFlight || data.id !== inFlight.task.request.id) return;
          const finished = inFlight;
          inFlight = null;
          clearTimeout(finished.hardTimer);
          const { id: _ignoredId, ...outcome } = data;
          finished.task.settle(outcome);
          if (disposed && pendingQueue.length === 0) {
            terminateSharedWorkerNow();
            return;
          }
          pumpNext();
        };
        created.onerror = (event: ErrorEvent) => {
          if (sharedWorker !== created) return;
          const detail = event?.message ? `worker_error:${event.message}` : "worker_error";
          const failed = inFlight;
          inFlight = null;
          if (failed) {
            clearTimeout(failed.hardTimer);
            failed.task.settle({ ok: false, step: "worker_runtime", reason: detail });
          }
          terminateSharedWorkerNow();
          pumpNext();
        };
        sharedWorker = created;
      } catch (error) {
        nextTask.settle({
          ok: false,
          step: "worker_spawn",
          reason: error instanceof Error ? error.message : String(error),
        });
        pumpNext();
        return;
      }
    }

    const hardTimer = setTimeout(() => {
      if (!inFlight || inFlight.task !== nextTask) return;
      inFlight = null;
      nextTask.settle({ ok: false, step: "worker_wait", reason: "timeout" });
      terminateSharedWorkerNow();
      pumpNext();
    }, nextTask.timeoutMs);
    if (!keepAlive) {
      unrefTimer(hardTimer);
    }

    inFlight = { task: nextTask, hardTimer };
    try {
      sharedWorker.postMessage(nextTask.request);
    } catch (error) {
      clearTimeout(hardTimer);
      inFlight = null;
      terminateSharedWorkerNow();
      nextTask.settle({
        ok: false,
        step: "worker_post",
        reason: error instanceof Error ? error.message : String(error),
      });
      pumpNext();
    }
  };

  return {
    notify(params: WindowsToastParams): Promise<WindowsToastOutcome> {
      if (disposed) {
        return Promise.resolve({ ok: false, reason: "disposed" });
      }
      if (targetPlatform !== "win32") {
        return Promise.resolve({ ok: false, reason: "unsupported_platform" });
      }
      const env = getEnv();
      if (env["AMADEUS_TUI_NOTIFICATIONS"] === "0") {
        return Promise.resolve({ ok: false, reason: "disabled_by_env" });
      }
      const testRunnerOption =
        options?.isTestRunner !== undefined ? { isTestRunner: options.isTestRunner } : undefined;
      if (!allowInTestEnv && isAutomatedTestEnvironment(env, testRunnerOption)) {
        return Promise.resolve({ ok: false, reason: "suppressed_in_test_env" });
      }
      if (!isValidToastAumid(resolvedAumid)) {
        return Promise.resolve({ ok: false, step: "validate_aumid", reason: "invalid_aumid" });
      }

      const xml = buildWindowsToastXml({
        title: params.title,
        ...(params.body !== undefined ? { body: params.body } : {}),
        ...(params.silent !== undefined ? { silent: params.silent } : {}),
      });
      const timeoutMs = Math.max(500, Math.min(15_000, params.timeoutMs ?? defaultTimeoutMs));
      const requestId = nextId;
      nextId = nextId >= 0x7fffffff ? 1 : nextId + 1;

      const totalActive = (inFlight !== null && !inFlight.task.settled ? 1 : 0) + pendingQueue.length;
      if (totalActive >= maxConcurrent) {
        if (pendingQueue.length > 0) {
          const evicted = pendingQueue.shift();
          evicted?.settle({ ok: false, reason: "evicted_by_concurrency_limit" });
        } else if (inFlight !== null && !inFlight.task.settled) {
          inFlight.task.settle({ ok: false, reason: "evicted_by_concurrency_limit" });
        }
      }

      return new Promise<WindowsToastOutcome>((resolve) => {
        const task: QueuedToastTask = {
          request: {
            id: requestId,
            aumid: resolvedAumid,
            displayName: resolvedDisplayName,
            ...(resolvedIconPath ? { iconPath: resolvedIconPath } : {}),
            iconBackgroundColor: AMADEUS_TOAST_ICON_BG_COLOR,
            xml,
          },
          timeoutMs,
          settled: false,
          settle: (outcome: WindowsToastOutcome) => {
            if (task.settled) return;
            task.settled = true;
            resolve(outcome);
          },
        };
        pendingQueue.push(task);
        pumpNext();
      });
    },
    activeCount(): number {
      const activeInFlight = inFlight !== null && !inFlight.task.settled ? 1 : 0;
      return activeInFlight + pendingQueue.length;
    },
    dispose(): void {
      disposed = true;
      while (pendingQueue.length > 0) {
        const queued = pendingQueue.shift();
        queued?.settle({ ok: false, reason: "disposed" });
      }
      if (inFlight !== null) {
        inFlight.task.settle({ ok: false, reason: "disposed" });
      } else {
        terminateSharedWorkerNow();
      }
    },
  };
}

export async function sendWindowsDesktopToast(
  params: WindowsToastParams,
  options?: CreateWindowsToastDispatcherOptions,
): Promise<WindowsToastOutcome> {
  const dispatcher = createWindowsToastDispatcher(options);
  try {
    return await dispatcher.notify(params);
  } finally {
    dispatcher.dispose();
  }
}
