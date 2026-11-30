import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PathPolicyConfig, PermissionDecision } from "./types.ts";

const SENSITIVE_BASENAMES = new Set([
  ".env",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials",
  "credentials.json",
  "mcp-auth.json",
  "login data",
  "cookies",
  "web data",
  "local state",
]);

const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".kdbx"]);

const SENSITIVE_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".amadeus-secrets"]);

const AMADEUS_MIND_MANAGED_CHILDREN = new Set(["memory.md", "soul.md", "topics", "runtime"]);

const AMADEUS_MIND_DENY_GUIDANCE =
  " Use the dedicated mind_* tools (such as mind_read_topic, mind_search_topics, mind_write, mind_search_history) instead of generic file tools.";

function getBuiltinProtectedWritePaths(): readonly string[] {
  const roots = new Set<string>();
  const home = os.homedir();
  if (home && home.trim().length > 0) {
    roots.add(path.join(home, ".config", "herdr-app"));
    roots.add(path.join(home, "AppData", "Roaming", "herdr-app"));
    roots.add(path.join(home, "AppData", "Local", "herdr-core"));
  }
  const appData = process.env["APPDATA"];
  if (appData && appData.trim().length > 0) {
    roots.add(path.join(appData.trim(), "herdr-app"));
  }
  const localAppData = process.env["LOCALAPPDATA"];
  if (localAppData && localAppData.trim().length > 0) {
    roots.add(path.join(localAppData.trim(), "herdr-core"));
  }
  const xdgConfigHome = process.env["XDG_CONFIG_HOME"];
  if (xdgConfigHome && xdgConfigHome.trim().length > 0) {
    roots.add(path.join(xdgConfigHome.trim(), "herdr-app"));
  }
  return [...roots];
}

function isAmadeusMindManagedPath(filePath: string): boolean {
  const segments = filePath.replaceAll("\\", "/").toLowerCase().split("/").filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i] === ".amadeus" && AMADEUS_MIND_MANAGED_CHILDREN.has(segments[i + 1] ?? "")) {
      return true;
    }
  }
  return false;
}

function formatMindGuidanceSuffix(candidates: readonly string[], configuredPath: string): string {
  if (isAmadeusMindManagedPath(configuredPath) || candidates.some(isAmadeusMindManagedPath)) {
    return AMADEUS_MIND_DENY_GUIDANCE;
  }
  return "";
}

function getSystemProtectedRoots(): readonly string[] {
  const roots = new Set([
    "c:\\windows",
    "c:\\program files",
    "c:\\program files (x86)",
    "c:\\programdata",
  ]);
  for (const key of ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
    const value = process.env[key];
    if (value && value.trim().length > 0) {
      roots.add(value.trim());
    }
  }
  return [...roots];
}

function stripWindowsExtendedPrefix(filePath: string): string {
  if (process.platform !== "win32") return filePath;
  const uncMatch = /^(?:\\\\|\/\/)[?.](?:\\|\/)unc(?:\\|\/)(.+)$/i.exec(filePath);
  if (uncMatch) {
    return `\\\\${uncMatch[1]}`;
  }
  const driveMatch = /^(?:\\\\|\/\/)[?.](?:\\|\/)([a-z]:(?:\\|\/|$).*)$/i.exec(filePath);
  if (driveMatch) {
    return driveMatch[1] ?? filePath;
  }
  return filePath;
}

function normalizeForComparison(filePath: string): string {
  const resolved = path.resolve(stripWindowsExtendedPrefix(filePath));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveRealTarget(filePath: string): string | null {
  const resolved = path.resolve(stripWindowsExtendedPrefix(filePath));
  const trailing: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const realBase = realpathSync.native(cursor);
      const realFull = trailing.length > 0 ? path.join(realBase, ...trailing.reverse()) : realBase;
      return normalizeForComparison(realFull);
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function getCandidatePaths(filePath: string): readonly string[] {
  const lexical = normalizeForComparison(filePath);
  const real = resolveRealTarget(filePath);
  return real && real !== lexical ? [lexical, real] : [lexical];
}

function isWithinOrEqual(parentPath: string, childPath: string): boolean {
  const rel = path.relative(parentPath, childPath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function isInsideRoot(targetNormalized: string, rootRaw: string): boolean {
  const rootCandidates = getCandidatePaths(rootRaw);
  for (const rootNormalized of rootCandidates) {
    if (isWithinOrEqual(rootNormalized, targetNormalized)) {
      return true;
    }
  }
  return false;
}

function overlapsPath(candidates: readonly string[], rootRaw: string): boolean {
  const rootCandidates = getCandidatePaths(rootRaw);
  for (const candidate of candidates) {
    for (const rootNormalized of rootCandidates) {
      if (isWithinOrEqual(rootNormalized, candidate) || isWithinOrEqual(candidate, rootNormalized)) {
        return true;
      }
    }
  }
  return false;
}

function overlapsPathCaseInsensitive(candidates: readonly string[], rootRaw: string): boolean {
  const rootCandidates = getCandidatePaths(rootRaw);
  for (const candidate of candidates) {
    const candidateLower = candidate.toLowerCase();
    for (const rootNormalized of rootCandidates) {
      const rootLower = rootNormalized.toLowerCase();
      if (isWithinOrEqual(rootLower, candidateLower) || isWithinOrEqual(candidateLower, rootLower)) {
        return true;
      }
    }
  }
  return false;
}

function matchesProtectedFilePrefix(
  candidates: readonly string[],
  prefixRaw: string,
  operation: "read" | "write",
): boolean {
  const prefixCandidates = getCandidatePaths(prefixRaw);
  for (const candidate of candidates) {
    for (const prefixNormalized of prefixCandidates) {
      if (candidate === prefixNormalized || candidate.startsWith(`${prefixNormalized}.`)) {
        return true;
      }
      if (operation === "write") {
        const rel = path.relative(candidate, prefixNormalized);
        if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
          return true;
        }
      }
    }
  }
  return false;
}

function isBrowserCredentialPath(normalizedPath: string): boolean {
  const forward = normalizedPath.replaceAll("\\", "/").toLowerCase();
  return (
    forward.includes("/google/chrome/user data") ||
    forward.includes("/microsoft/edge/user data") ||
    forward.includes("/bravesoftware/brave-browser/user data") ||
    forward.includes("/mozilla/firefox/profiles")
  );
}

function checkNormalizedSensitivePath(normalized: string): string | null {
  const lower = normalized.toLowerCase();
  const base = path.basename(lower);

  if (base === ".env" || base.startsWith(".env.")) {
    return `Access to environment secret file "${base}" is denied.`;
  }
  if (base === "mcp-auth.json" || base.startsWith("mcp-auth.json.")) {
    return `Access to MCP credential file "${base}" is denied.`;
  }
  if (base.startsWith("models.yaml")) {
    return `Access to model profile config file "${base}" is denied.`;
  }
  if (SENSITIVE_BASENAMES.has(base)) {
    return `Access to sensitive credential file "${base}" is denied.`;
  }
  const ext = path.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return `Access to key/certificate file "${base}" is denied.`;
  }

  const forward = lower.replaceAll("\\", "/");
  if (forward.includes("/amadeus/secrets/") || forward.endsWith("/amadeus/secrets")) {
    return "Access inside Amadeus secret storage directory is denied.";
  }

  const segments = lower.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(segment)) {
      return `Access inside sensitive directory "${segment}" is denied.`;
    }
  }

  if (isBrowserCredentialPath(normalized)) {
    return "Access to browser credential profile directory is denied.";
  }

  if (process.platform === "win32") {
    for (const root of getSystemProtectedRoots()) {
      if (isInsideRoot(normalized, root)) {
        return `Access inside protected system directory "${root}" is denied.`;
      }
    }
  }

  return null;
}

export function isSensitivePath(filePath: string): string | null {
  for (const candidate of getCandidatePaths(filePath)) {
    const reason = checkNormalizedSensitivePath(candidate);
    if (reason) return reason;
  }
  return null;
}

export function stripAllowedRootsPolicy(config?: PathPolicyConfig): PathPolicyConfig {
  if (!config) return {};
  const { allowedRoots: _ignored, ...rest } = config;
  return rest;
}

export function evaluatePathAccess(
  targetPath: string,
  operation: "read" | "write",
  config: PathPolicyConfig = {},
): PermissionDecision {
  if (targetPath.trim().length === 0) {
    return { decision: "deny", reason: "File path must not be empty." };
  }

  const sensitiveReason = isSensitivePath(targetPath);
  if (sensitiveReason) {
    return { decision: "deny", reason: sensitiveReason };
  }

  const candidates = getCandidatePaths(targetPath);

  if (config.extraDenyPaths) {
    for (const denied of config.extraDenyPaths) {
      const blocked =
        operation === "write"
          ? overlapsPath(candidates, denied)
          : candidates.some((candidate) => isInsideRoot(candidate, denied));
      if (blocked) {
        const hint = formatMindGuidanceSuffix(candidates, denied);
        return {
          decision: "deny",
          reason: `Access to denied path "${denied}" is forbidden.${hint}`,
        };
      }
    }
  }

  if (config.extraDenyFilePrefixes) {
    for (const prefix of config.extraDenyFilePrefixes) {
      if (matchesProtectedFilePrefix(candidates, prefix, operation)) {
        return {
          decision: "deny",
          reason: `Access to denied file family "${prefix}" is forbidden.`,
        };
      }
    }
  }

  if (operation === "write") {
    for (const protectedPath of getBuiltinProtectedWritePaths()) {
      if (overlapsPathCaseInsensitive(candidates, protectedPath)) {
        return {
          decision: "deny",
          reason: `Write access to protected read-only path "${protectedPath}" is forbidden.`,
        };
      }
    }
    if (config.protectedWritePaths) {
      for (const protectedPath of config.protectedWritePaths) {
        if (overlapsPath(candidates, protectedPath)) {
          const hint = formatMindGuidanceSuffix(candidates, protectedPath);
          return {
            decision: "deny",
            reason: `Write access to protected read-only path "${protectedPath}" is forbidden.${hint}`,
          };
        }
      }
    }
  }

  if (config.allowedRoots && config.allowedRoots.length > 0) {
    const allInside = candidates.every((candidate) =>
      config.allowedRoots!.some((root) => isInsideRoot(candidate, root)),
    );
    if (allInside) {
      return { decision: "allow" };
    }
    return {
      decision: "ask",
      reason: `${operation === "write" ? "Write" : "Read"} operation targets "${path.resolve(targetPath)}" outside allowedRoots.`,
    };
  }

  return { decision: "allow" };
}
