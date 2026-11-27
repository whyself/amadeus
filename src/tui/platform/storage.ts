import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_TUI_THEME_ID, isTuiThemeId, TUI_LAYOUT } from "../design/tokens.ts";
import type {
  TuiClock,
  TuiHistoryStore,
  TuiPreferences,
  TuiPreferencesStore,
} from "../ports/types.ts";

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(tmp, filePath);
}

export function createFilePreferencesStore(tuiDataDir: string): TuiPreferencesStore {
  const prefsPath = path.join(tuiDataDir, "preferences.json");
  return {
    async load(): Promise<TuiPreferences> {
      try {
        const raw = await readFile(prefsPath, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if (typeof rec["themeId"] === "string" && isTuiThemeId(rec["themeId"])) {
            return { themeId: rec["themeId"] };
          }
        }
      } catch {
        void 0;
      }
      return { themeId: DEFAULT_TUI_THEME_ID };
    },
    async save(prefs: TuiPreferences): Promise<void> {
      await writeJsonAtomic(prefsPath, prefs);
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
