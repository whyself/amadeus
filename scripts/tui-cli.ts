import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import packageJson from "../package.json";

export const AMADEUS_VERSION: string = packageJson.version;

export type TuiCliAction = "run" | "version" | "help" | "self_check";

export interface ConfigurePortableOpenTuiOptions {
  readonly moduleUrl?: string;
  readonly execPath?: string;
  readonly action: TuiCliAction;
  readonly env?: Record<string, string | undefined>;
  readonly fileExists?: (filePath: string) => boolean;
}

export interface ConfigurePortableOpenTuiResult {
  readonly applied: boolean;
  readonly dllPath: string | null;
}

export function isBundledExecutableUrl(moduleUrl: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(moduleUrl);
  } catch {
    decoded = moduleUrl;
  }
  return (
    /^file:\/\/\/B:\/~BUN\/root\//i.test(decoded) ||
    /^file:\/\/\/\$bunfs\/root\//.test(decoded)
  );
}

export function resolvePortableOpenTuiDllPath(execPath: string = process.execPath): string {
  return path.join(path.dirname(execPath), "lib", "opentui.dll");
}

export function parseTuiCliAction(argv: readonly string[] = process.argv.slice(2)): TuiCliAction {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]?.trim();
    if (!arg) continue;
    if (arg === "--") break;
    if (arg === "--version" || arg === "-v") {
      return "version";
    }
    if (arg === "--help" || arg === "-h") {
      return "help";
    }
    if (arg === "--self-check") {
      return "self_check";
    }
    if (
      (arg === "--data-dir" || arg === "--models-config") &&
      argv[i + 1] &&
      !argv[i + 1]?.startsWith("-")
    ) {
      i += 1;
    }
  }
  return "run";
}

export function formatTuiHelpText(version: string = AMADEUS_VERSION): string {
  return [
    `Amadeus v${version} — Windows 原生单会话个人 AI 助手`,
    "",
    "用法:",
    "  amadeus [options]",
    "",
    "选项:",
    "  -h, --help                 显示此帮助信息并退出",
    "  -v, --version              显示版本号并退出",
    "      --data-dir <path>      指定运行数据目录（默认 ~/.amadeus）",
    "      --models-config <path> 指定模型配置文件路径（默认 ~/.amadeus/models.yaml）",
  ].join("\n");
}

export function configurePortableOpenTuiLibPath(
  options: ConfigurePortableOpenTuiOptions,
): ConfigurePortableOpenTuiResult {
  const moduleUrl = options.moduleUrl ?? import.meta.url;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const fileExists = options.fileExists ?? existsSync;

  if (options.action === "version" || options.action === "help") {
    return { applied: false, dllPath: null };
  }

  if (!isBundledExecutableUrl(moduleUrl)) {
    return { applied: false, dllPath: env["OPENTUI_LIB_PATH"]?.trim() || null };
  }

  const portableDllPath = resolvePortableOpenTuiDllPath(execPath);
  const hasPortableDll = fileExists(portableDllPath);

  if (options.action === "self_check") {
    if (!hasPortableDll) {
      throw new Error(`Missing bundled OpenTUI native library: "${portableDllPath}".`);
    }
    env["OPENTUI_LIB_PATH"] = portableDllPath;
    return { applied: true, dllPath: portableDllPath };
  }

  if (hasPortableDll && !env["OPENTUI_LIB_PATH"]?.trim()) {
    env["OPENTUI_LIB_PATH"] = portableDllPath;
    return { applied: true, dllPath: portableDllPath };
  }

  return { applied: false, dllPath: env["OPENTUI_LIB_PATH"]?.trim() || null };
}
