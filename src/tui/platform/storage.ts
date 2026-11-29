import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PermissionMode } from "../../runtime/types.ts";
import { DEFAULT_TUI_THEME_ID, isTuiThemeId, TUI_LAYOUT } from "../design/tokens.ts";
import type {
  TuiClock,
  TuiHistoryStore,
  TuiPreferences,
  TuiPreferencesPatch,
  TuiPreferencesStore,
} from "../ports/types.ts";

function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "default" || value === "full_access";
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(tmp, filePath);
}

function parsePreferencesRecord(parsed: unknown): TuiPreferences {
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const hasValidTheme = typeof rec["themeId"] === "string" && isTuiThemeId(rec["themeId"]);
    const themeId = hasValidTheme
      ? (rec["themeId"] as TuiPreferences["themeId"])
      : DEFAULT_TUI_THEME_ID;
    const desktopNotifications =
      typeof rec["desktopNotifications"] === "boolean" ? rec["desktopNotifications"] : undefined;
    const lastModelProfileId =
      typeof rec["lastModelProfileId"] === "string" && rec["lastModelProfileId"].trim().length > 0
        ? rec["lastModelProfileId"].trim()
        : undefined;
    const lastReasoningEffort =
      typeof rec["lastReasoningEffort"] === "string" && rec["lastReasoningEffort"].trim().length > 0
        ? rec["lastReasoningEffort"].trim()
        : undefined;
    const permissionMode = isPermissionMode(rec["permissionMode"])
      ? rec["permissionMode"]
      : undefined;
    return {
      themeId,
      hasSavedTheme: hasValidTheme,
      ...(desktopNotifications !== undefined ? { desktopNotifications } : {}),
      ...(lastModelProfileId !== undefined ? { lastModelProfileId } : {}),
      ...(lastReasoningEffort !== undefined ? { lastReasoningEffort } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
    };
  }
  return { themeId: DEFAULT_TUI_THEME_ID, hasSavedTheme: false };
}

function serializePreferences(prefs: TuiPreferences): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (prefs.hasSavedTheme !== false) {
    payload["themeId"] = prefs.themeId;
  }
  if (prefs.desktopNotifications !== undefined) {
    payload["desktopNotifications"] = prefs.desktopNotifications;
  }
  if (prefs.lastModelProfileId !== undefined) {
    payload["lastModelProfileId"] = prefs.lastModelProfileId;
  }
  if (prefs.lastReasoningEffort !== undefined) {
    payload["lastReasoningEffort"] = prefs.lastReasoningEffort;
  }
  if (prefs.permissionMode !== undefined) {
    payload["permissionMode"] = prefs.permissionMode;
  }
  return payload;
}

function mergePreferences(base: TuiPreferences, patch: TuiPreferencesPatch): TuiPreferences {
  const themeId = patch.themeId ?? base.themeId;
  const hasSavedTheme =
    patch.hasSavedTheme !== undefined
      ? patch.hasSavedTheme
      : patch.themeId !== undefined
        ? true
        : base.hasSavedTheme;
  const desktopNotifications = patch.desktopNotifications ?? base.desktopNotifications;
  const lastModelProfileId =
    patch.lastModelProfileId === null
      ? undefined
      : (patch.lastModelProfileId ?? base.lastModelProfileId);
  const lastReasoningEffort =
    patch.lastReasoningEffort === null
      ? undefined
      : (patch.lastReasoningEffort ?? base.lastReasoningEffort);
  const permissionMode = patch.permissionMode ?? base.permissionMode;
  return {
    themeId,
    ...(hasSavedTheme !== undefined ? { hasSavedTheme } : {}),
    ...(desktopNotifications !== undefined ? { desktopNotifications } : {}),
    ...(lastModelProfileId !== undefined ? { lastModelProfileId } : {}),
    ...(lastReasoningEffort !== undefined ? { lastReasoningEffort } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
  };
}

export function createFilePreferencesStore(tuiDataDir: string): TuiPreferencesStore {
  const prefsPath = path.join(tuiDataDir, "preferences.json");
  let writeQueue: Promise<void> = Promise.resolve();
  let cached: TuiPreferences | null = null;

  const readFromDisk = async (): Promise<TuiPreferences> => {
    try {
      const raw = await readFile(prefsPath, "utf8");
      return parsePreferencesRecord(JSON.parse(raw));
    } catch {
      return { themeId: DEFAULT_TUI_THEME_ID, hasSavedTheme: false };
    }
  };

  const enqueue = <T>(op: () => Promise<T>): Promise<T> => {
    const next = writeQueue.then(op, op);
    writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    async load(): Promise<TuiPreferences> {
      const loaded = await readFromDisk();
      cached = loaded;
      return loaded;
    },
    save(prefs: TuiPreferences): Promise<void> {
      return enqueue(async () => {
        cached = prefs;
        await writeJsonAtomic(prefsPath, serializePreferences(prefs));
      });
    },
    update(patch: TuiPreferencesPatch): Promise<TuiPreferences> {
      return enqueue(async () => {
        const current = cached ?? (await readFromDisk());
        const merged = mergePreferences(current, patch);
        cached = merged;
        await writeJsonAtomic(prefsPath, serializePreferences(merged));
        return merged;
      });
    },
    async flush(): Promise<void> {
      await writeQueue;
    },
  };
}

export function createFileHistoryStore(tuiDataDir: string): TuiHistoryStore {
  const historyPath = path.join(tuiDataDir, "history.json");
  return {
    async load(): Promise<readonly string[]> {
      try {
        const raw = await readFile(historyPath, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .slice(-TUI_LAYOUT.maxInputHistory);
        }
      } catch {
        void 0;
      }
      return [];
    },
    async save(entries: readonly string[]): Promise<void> {
      const trimmed = entries.slice(-TUI_LAYOUT.maxInputHistory);
      await writeJsonAtomic(historyPath, trimmed);
    },
  };
}

export function createSystemTuiClock(): TuiClock {
  return {
    now: () => Date.now(),
    setInterval: (fn, ms) => {
      const handle = setInterval(fn, ms);
      return () => clearInterval(handle);
    },
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      return () => clearTimeout(handle);
    },
  };
}
