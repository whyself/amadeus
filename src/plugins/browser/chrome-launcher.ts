import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS = 15_000;

function candidateBrowserPaths(platform: NodeJS.Platform): readonly string[] {
  if (platform === "win32") {
    const programFiles = process.env["PROGRAMFILES"] ?? "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)";
    const localAppData =
      process.env["LOCALAPPDATA"] ?? path.join(os.homedir(), "AppData", "Local");
    return [
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
    ];
  }
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ];
}

export function detectBrowserExecutablePath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    const resolved = path.resolve(explicitPath.trim());
    if (!existsSync(resolved)) {
      throw new Error(`Configured browser executable does not exist: "${resolved}".`);
    }
    return resolved;
  }

  for (const candidate of candidateBrowserPaths(process.platform)) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "No Chrome or Edge executable found. Install Google Chrome/Microsoft Edge or configure browser executablePath.",
  );
}

export function buildPersistentLaunchArgs(params: {
  readonly enableUnsafeExtensionDebugging: boolean;
}): readonly string[] {
  const args: string[] = [
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-popup-blocking",
  ];
  if (params.enableUnsafeExtensionDebugging) {
    args.push("--enable-unsafe-extension-debugging");
  }
  return args;
}
