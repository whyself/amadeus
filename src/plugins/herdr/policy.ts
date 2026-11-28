import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AttachmentFileOpener } from "../../host/attachments.ts";
import { evaluatePathAccess, stripAllowedRootsPolicy } from "../../runtime/path-policy.ts";
import type { PathPolicyConfig } from "../../runtime/types.ts";
import { MAX_PUT_FILE_BYTES } from "./types.ts";
import type {
  HerdrPolicyConfig,
  HerdrProgramEntry,
  HerdrProgramSummary,
  HerdrTemplateInfo,
  HerdrTerminalInfo,
} from "./types.ts";

export const FORBIDDEN_SHELL_EXECUTABLES = new Set<string>([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "nu",
  "nushell",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "wsl",
  "wsl.exe",
]);

export const DEFAULT_ALLOWED_AGENT_EXECUTABLES = new Set<string>([
  "claude",
  "codex",
  "agy",
  "antigravity",
  "opencode",
  "aider",
  "gemini",
  "pi",
  "cursor-agent",
  "amp",
  "goose",
]);

const DEFAULT_OUTBOUND_SENSITIVE_SEGMENTS = new Set<string>([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
]);

const DEFAULT_OUTBOUND_SENSITIVE_FILENAMES = new Set<string>([
  ".env",
  ".npmrc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials.json",
  "secrets.json",
  "tokens.json",
]);

const DEFAULT_ALLOWED_EXTRA_FLAGS = new Set<string>([
  "--model",
  "-m",
  "--approval-mode",
  "--sandbox",
  "--full-auto",
  "--no-daemon",
  "--dangerously-skip-permissions",
  "--permission-mode",
  "--resume",
  "--continue",
  "-c",
  "--add-dir",
  "--profile",
  "-p",
]);

export function normalizeExecutableId(rawCommand: string): string {
  const trimmed = rawCommand.trim();
  const base = trimmed.split(/[/\\]/).pop() ?? "";
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

export function isForbiddenShellCommand(rawCommand: string): boolean {
  const rawBase = (rawCommand.trim().split(/[/\\]/).pop() ?? "").toLowerCase();
  const norm = normalizeExecutableId(rawCommand);
  return FORBIDDEN_SHELL_EXECUTABLES.has(rawBase) || FORBIDDEN_SHELL_EXECUTABLES.has(norm);
}

export function getAllowedAgentSet(policy?: HerdrPolicyConfig): ReadonlySet<string> {
  if (policy?.allowedAgents && policy.allowedAgents.length > 0) {
    return new Set(policy.allowedAgents.map((a) => normalizeExecutableId(a)));
  }
  return DEFAULT_ALLOWED_AGENT_EXECUTABLES;
}

export function isAllowedAgentExecutable(rawCommand: string, policy?: HerdrPolicyConfig): boolean {
  if (isForbiddenShellCommand(rawCommand)) return false;
  const norm = normalizeExecutableId(rawCommand);
  if (norm.length === 0) return false;
  return getAllowedAgentSet(policy).has(norm);
}

const RUNTIME_HOST_EXECUTABLES = new Set<string>([
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "py",
  "ruby",
  "java",
  "uv",
  "npx",
  "bunx",
]);

function normalizeScriptOrExecutableId(rawToken: string): string {
  const trimmed = rawToken.trim();
  const base = trimmed.split(/[/\\]/).pop() ?? "";
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1|js|mjs|cjs|ts)$/i, "");
}

function hasAllowedAgentInForegroundArgv(
  argv: readonly string[] | undefined,
  policy?: HerdrPolicyConfig,
): boolean {
  if (!argv || argv.length === 0) return false;
  const allowed = getAllowedAgentSet(policy);
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token || token.startsWith("-")) continue;
    const norm = normalizeScriptOrExecutableId(token);
    if (norm.length > 0 && !FORBIDDEN_SHELL_EXECUTABLES.has(norm) && allowed.has(norm)) {
      return true;
    }
  }
  return false;
}

export function isLiveControlledAgentTerminal(
  terminal: HerdrTerminalInfo,
  policy?: HerdrPolicyConfig,
): boolean {
  if (terminal.state !== "live") return false;
  const fgProgram = terminal.foreground?.program?.trim();
  if (fgProgram && fgProgram.length > 0) {
    if (isForbiddenShellCommand(fgProgram)) {
      return false;
    }
    if (isAllowedAgentExecutable(fgProgram, policy)) {
      return true;
    }
    if (RUNTIME_HOST_EXECUTABLES.has(normalizeExecutableId(fgProgram))) {
      return hasAllowedAgentInForegroundArgv(terminal.foreground?.argv, policy);
    }
    return false;
  }
  const firstArg = terminal.argv[0];
  if (firstArg && isForbiddenShellCommand(firstArg)) {
    return false;
  }
  if (terminal.agent && isAllowedAgentExecutable(terminal.agent, policy)) {
    return !firstArg || isAllowedAgentExecutable(firstArg, policy);
  }
  if (firstArg && isAllowedAgentExecutable(firstArg, policy)) {
    return true;
  }
  return false;
}

export function resolveDefaultProgramsJsonPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".config", "herdr-app", "programs.json");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function loadHerdrProgramsConfig(
  programsJsonPath = resolveDefaultProgramsJsonPath(),
): Promise<readonly HerdrProgramEntry[]> {
  let raw: string;
  try {
    raw = await readFile(programsJsonPath, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return [];
  }
  if (!isPlainRecord(parsed)) return [];
  const programs = isPlainRecord(parsed["programs"]) ? parsed["programs"] : parsed;
  const entries: HerdrProgramEntry[] = [];
  for (const [id, spec] of Object.entries(programs)) {
    if (!isPlainRecord(spec)) continue;
    const run = spec["run"];
    if (!Array.isArray(run) || run.length === 0) continue;
    const argv = run.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    if (argv.length === 0) continue;
    const displayName = typeof spec["name"] === "string" ? spec["name"].trim() : undefined;
    entries.push({
      id,
      ...(displayName ? { displayName } : {}),
      run: argv,
      executable: normalizeExecutableId(argv[0]!),
    });
  }
  return entries;
}

export function validateExtraArgsForAgent(
  executableNorm: string,
  extraArgs: readonly string[],
  policy?: HerdrPolicyConfig,
): void {
  const customFlags = policy?.allowedExtraFlagsByAgent?.[executableNorm];
  const allowedFlags = customFlags ? new Set(customFlags) : DEFAULT_ALLOWED_EXTRA_FLAGS;

  let expectingValue = false;
  for (const arg of extraArgs) {
    if (arg.includes("\0") || arg.includes("\n") || arg.includes("\r")) {
      throw new Error("Extra argument contains forbidden control characters.");
    }
    if (expectingValue) {
      expectingValue = false;
      continue;
    }
    if (arg.startsWith("-")) {
      const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (!allowedFlags.has(flagName)) {
        throw new Error(
          `Flag "${flagName}" is not in the allowed extra argument list for agent "${executableNorm}".`,
        );
      }
      if (
        !arg.includes("=") &&
        flagName !== "--full-auto" &&
        flagName !== "--no-daemon" &&
        flagName !== "--dangerously-skip-permissions" &&
        flagName !== "--continue" &&
        flagName !== "-c"
      ) {
        expectingValue = true;
      }
      continue;
    }
    throw new Error(
      `Positional extra argument "${arg}" is not allowed; pass tasks via the dedicated "task" field.`,
    );
  }
}

export interface ResolvedSpawnPlan {
  readonly source: "template" | "agent";
  readonly argv: readonly string[];
  readonly executableNorm: string;
  readonly templateName?: string;
  readonly templateDigest?: string;
  readonly machine: string;
  readonly usesCoreTemplateFirstMessage: boolean;
}

export function computeTemplateDigest(template: HerdrTemplateInfo): string {
  return crypto
    .createHash("sha256")
    .update(`${template.name}\0${template.command ?? ""}\0${template.description ?? ""}`)
    .digest("hex");
}

export function resolveSpawnPlan(params: {
  readonly source: "template" | "agent";
  readonly target: string;
  readonly extraArgs?: readonly string[];
  readonly machine?: string;
  readonly templates: readonly HerdrTemplateInfo[];
  readonly programs: readonly HerdrProgramEntry[];
  readonly policy?: HerdrPolicyConfig;
}): ResolvedSpawnPlan {
  const machine = params.machine?.trim() || "local";
  const target = params.target.trim();
  if (target.length === 0) {
    throw new Error("Spawn target must be a non-empty template name, program id, or agent executable.");
  }

  if (params.source === "template") {
    if (machine !== "local") {
      throw new Error(
        `source="template" is restricted to pre-authorized local templates; remote machine "${machine}" must use source="agent".`,
      );
    }
    const tpl = params.templates.find((t) => t.name === target);
    if (!tpl) {
      throw new Error(`Local herdr-core template "${target}" was not found.`);
    }
    const extra = params.extraArgs ?? [];
    if (extra.length > 0) {
      throw new Error('extraArgs are not allowed when launching via source="template".');
    }
    return {
      source: "template",
      argv: [tpl.name],
      executableNorm: normalizeExecutableId(tpl.name),
      templateName: tpl.name,
      templateDigest: tpl.digest ?? computeTemplateDigest(tpl),
      machine,
      usesCoreTemplateFirstMessage: true,
    };
  }

  if (target.includes("/") || target.includes("\\") || target.includes("..")) {
    throw new Error(
      `Direct executable path "${target}" is forbidden for source="agent"; specify a trusted programs.json id or allowlisted agent name.`,
    );
  }

  const program = params.programs.find(
    (p) => p.id.toLowerCase() === target.toLowerCase() || p.executable === normalizeExecutableId(target),
  );
  const baseArgv = program ? [...program.run] : [target];
  const exeRaw = baseArgv[0]!;
  if (!isAllowedAgentExecutable(exeRaw, params.policy)) {
    throw new Error(
      `Executable "${exeRaw}" is not permitted by Herdr allowed coding agent policy (generic shells are forbidden).`,
    );
  }
  const exeNorm = normalizeExecutableId(exeRaw);

  if (machine === "local" && !exeRaw.includes("/") && !exeRaw.includes("\\")) {
    const conflictingTemplate = params.templates.find((t) => t.name === exeRaw);
    if (conflictingTemplate) {
      throw new Error(
        `Local template "${conflictingTemplate.name}" conflicts with bare agent command "${exeRaw}". Use source="template" explicitly or configure an explicit executable path.`,
      );
    }
  }

  const extra = params.extraArgs ?? [];
  if (extra.length > 0) {
    validateExtraArgsForAgent(exeNorm, extra, params.policy);
  }

  const finalArgv = [...baseArgv, ...extra];
  if (exeNorm === "codex" && !finalArgv.includes("--no-daemon")) {
    finalArgv.splice(1, 0, "--no-daemon");
  }

  return {
    source: "agent",
    argv: finalArgv,
    executableNorm: exeNorm,
    machine,
    usesCoreTemplateFirstMessage: false,
  };
}

export function isOutboundSensitivePath(filePath: string, extraDenyPaths?: readonly string[]): boolean {
  const normalized = path.resolve(filePath);
  const lower = normalized.toLowerCase();
  const base = path.basename(normalized).toLowerCase();
  if (DEFAULT_OUTBOUND_SENSITIVE_FILENAMES.has(base) || base.startsWith(".env.")) {
    return true;
  }
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx")) {
    return true;
  }
  const segments = normalized.split(/[/\\]/).map((s) => s.toLowerCase());
  for (const seg of segments) {
    if (DEFAULT_OUTBOUND_SENSITIVE_SEGMENTS.has(seg)) {
      return true;
    }
  }
  if (extraDenyPaths) {
    for (const deny of extraDenyPaths) {
      const resolvedDeny = path.resolve(deny).toLowerCase();
      if (lower === resolvedDeny || lower.startsWith(`${resolvedDeny}${path.sep}`)) {
        return true;
      }
    }
  }
  return false;
}

export interface VerifiedPutFileSnapshot {
  readonly finalPath: string;
  readonly filename: string;
  readonly bytes: Buffer;
  readonly size: number;
  readonly sha256: string;
}

export async function readVerifiedPutFileSnapshot(params: {
  readonly filePath: string;
  readonly fileOpener: AttachmentFileOpener;
  readonly pathPolicy?: PathPolicyConfig;
  readonly policy?: HerdrPolicyConfig;
  readonly allowOutsideWorkspace?: boolean;
  readonly signal?: AbortSignal;
}): Promise<VerifiedPutFileSnapshot> {
  const maxBytes = Math.min(params.policy?.maxPutBytes ?? MAX_PUT_FILE_BYTES, MAX_PUT_FILE_BYTES);
  const resolvedInput = path.resolve(params.filePath);
  const effectivePathPolicy: PathPolicyConfig = params.allowOutsideWorkspace
    ? stripAllowedRootsPolicy(params.pathPolicy)
    : (params.pathPolicy ?? {});

  if (isOutboundSensitivePath(resolvedInput, params.policy?.extraOutboundDenyPaths)) {
    throw new Error(`Refusing to send sensitive local path "${resolvedInput}" to an external agent.`);
  }
  const preDecision = evaluatePathAccess(resolvedInput, "read", effectivePathPolicy);
  if (preDecision.decision !== "allow") {
    throw new Error(`Path "${resolvedInput}" blocked by PathPolicy: ${preDecision.reason}`);
  }

  const handle = await params.fileOpener.open(resolvedInput, {
    maxBytes,
    pathPolicy: effectivePathPolicy,
    ...(params.signal ? { signal: params.signal } : {}),
  });

  try {
    if (!handle.isFile || handle.isDirectory) {
      throw new Error(`Target "${resolvedInput}" is not a regular disk file.`);
    }
    const finalPath = handle.finalPath ? path.resolve(handle.finalPath) : resolvedInput;
    if (isOutboundSensitivePath(finalPath, params.policy?.extraOutboundDenyPaths)) {
      throw new Error(
        `Resolved handle target "${finalPath}" is a sensitive local file and cannot be sent.`,
      );
    }
    if (!params.fileOpener.verifiesPathPolicy) {
      const postDecision = evaluatePathAccess(finalPath, "read", effectivePathPolicy);
      if (postDecision.decision !== "allow") {
        throw new Error(`Resolved path "${finalPath}" blocked by PathPolicy: ${postDecision.reason}`);
      }
    }
    if (handle.size > maxBytes) {
      throw new Error(`File "${finalPath}" (${handle.size} bytes) exceeds 8 MiB protocol limit.`);
    }
    const bytes = await handle.readWithLimit(maxBytes);
    if (bytes.length > maxBytes) {
      throw new Error(`File "${finalPath}" grew past 8 MiB limit during read.`);
    }
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    return {
      finalPath,
      filename: path.basename(finalPath),
      bytes,
      size: bytes.length,
      sha256,
    };
  } finally {
    await handle.close();
  }
}

export function stripAnsiAndControlChars(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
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
          if (c === 0x07) {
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
      i += 1;
      continue;
    }
    if (code === 0x9b) {
      i += 1;
      while (i < raw.length) {
        const c = raw.charCodeAt(i);
        i += 1;
        if (c >= 0x40 && c <= 0x7e) break;
      }
      continue;
    }
    if (code === 0x0d) {
      if (raw.charCodeAt(i + 1) === 0x0a) {
        out += "\n";
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f)
    ) {
      i += 1;
      continue;
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

const MAX_PROGRAM_ARG_SUMMARY_LEN = 80;
const MAX_PROGRAM_COMMAND_SUMMARY_LEN = 120;
const MAX_PROGRAM_SUMMARY_ARGS = 16;

const SENSITIVE_ARG_NAME_RE =
  /^(?:k|key|apikey|secret|token|password|passwd|pwd|auth|credential|credentials|cookie|bearer|private)$/i;
const SENSITIVE_ARG_SEGMENT_RE =
  /(?:^|[-_])(key|apikey|secret|token|password|passwd|pwd|auth|credential|credentials|cookie|bearer|private)(?:$|[-_])|api[-_]?key/i;
const SENSITIVE_VALUE_TOKEN_RE =
  /^(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|bearer\s+\S+)/i;
const URL_CREDENTIALS_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+@)(.*)$/i;

function sanitizeInlineProgramToken(raw: string): string {
  return stripAnsiAndControlChars(raw).replace(/[\r\n\t]+/g, " ").trim();
}

function truncateProgramToken(raw: string, maxLen: number): string {
  if (raw.length <= maxLen) return raw;
  return `${raw.slice(0, Math.max(1, maxLen - 3))}...`;
}

function redactUrlCredentials(raw: string): string {
  const match = URL_CREDENTIALS_RE.exec(raw);
  if (!match) return raw;
  return `${match[1]}[REDACTED]@${match[3]}`;
}

function isSensitiveArgName(rawName: string): boolean {
  const normalized = rawName.replace(/^-+/, "");
  if (normalized.length === 0) return false;
  return SENSITIVE_ARG_NAME_RE.test(normalized) || SENSITIVE_ARG_SEGMENT_RE.test(normalized);
}

export function sanitizeProgramArgsForSummary(rawArgs: readonly string[]): readonly string[] {
  const cleanedArgs = rawArgs
    .map((raw) => sanitizeInlineProgramToken(raw))
    .filter((arg) => arg.length > 0);
  const summarized: string[] = [];
  let redactNext = false;
  for (let i = 0; i < cleanedArgs.length; i++) {
    if (summarized.length >= MAX_PROGRAM_SUMMARY_ARGS) {
      const remaining = cleanedArgs.length - i;
      summarized.push(`... (+${remaining} more)`);
      break;
    }
    const cleaned = cleanedArgs[i]!;
    if (redactNext) {
      redactNext = false;
      summarized.push("[REDACTED]");
      continue;
    }
    if (URL_CREDENTIALS_RE.test(cleaned)) {
      summarized.push(
        truncateProgramToken(redactUrlCredentials(cleaned), MAX_PROGRAM_ARG_SUMMARY_LEN),
      );
      continue;
    }
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx > 0) {
      const left = cleaned.slice(0, eqIdx);
      const right = cleaned.slice(eqIdx + 1);
      if (isSensitiveArgName(left) || SENSITIVE_VALUE_TOKEN_RE.test(right)) {
        summarized.push(`${truncateProgramToken(left, 40)}=[REDACTED]`);
      } else if (URL_CREDENTIALS_RE.test(right)) {
        summarized.push(
          truncateProgramToken(
            `${left}=${redactUrlCredentials(right)}`,
            MAX_PROGRAM_ARG_SUMMARY_LEN,
          ),
        );
      } else {
        summarized.push(
          truncateProgramToken(redactUrlCredentials(cleaned), MAX_PROGRAM_ARG_SUMMARY_LEN),
        );
      }
      continue;
    }
    if (cleaned.startsWith("-") && isSensitiveArgName(cleaned)) {
      redactNext = true;
      summarized.push(truncateProgramToken(cleaned, MAX_PROGRAM_ARG_SUMMARY_LEN));
      continue;
    }
    if (SENSITIVE_VALUE_TOKEN_RE.test(cleaned)) {
      summarized.push("[REDACTED]");
      continue;
    }
    summarized.push(
      truncateProgramToken(redactUrlCredentials(cleaned), MAX_PROGRAM_ARG_SUMMARY_LEN),
    );
  }
  return summarized;
}

export function summarizeProgramEntry(entry: HerdrProgramEntry): HerdrProgramSummary {
  const rawCommand = entry.run[0] ?? entry.executable;
  const cleanCommand = truncateProgramToken(
    redactUrlCredentials(sanitizeInlineProgramToken(rawCommand)),
    MAX_PROGRAM_COMMAND_SUMMARY_LEN,
  );
  const cleanName = entry.displayName
    ? truncateProgramToken(sanitizeInlineProgramToken(entry.displayName), MAX_PROGRAM_ARG_SUMMARY_LEN)
    : undefined;
  return {
    id: entry.id,
    ...(cleanName ? { name: cleanName } : {}),
    command: cleanCommand,
    executable: entry.executable,
    args: sanitizeProgramArgsForSummary(entry.run.slice(1)),
  };
}

const STATUS_BAR_FORBIDDEN_EN_RE =
  /\b(?:allow|deny|yes|no|trust|approve|reject|confirm|accept|decline|cancel|permit|forbid|block|run|execute|exec|command|cmd|shell|bash|powershell|pwsh|sudo|rm|del|delete|remove|write|edit|patch|install|push|pull|commit|chmod|chown|curl|wget|git|npm|bun|yarn|pnpm|pip|docker|kubectl|ssh|scp|http|https)\b/i;
const STATUS_BAR_FORBIDDEN_ZH_RE =
  /(?:允许|拒绝|同意|确认|信任|执行|运行|命令|删除|修改|写入|提交|安装|是否|批准|授权|跳过|继续)/;
const STATUS_BAR_OPTION_OR_PROMPT_RE =
  /(?:^|\s)\d+[.)]\s|\[(?:y\/n|n\/y|yes\/no|y|n)\]|\b(?:y\/n|n\/y)\b|[?？`"'$;<>~]|&&|\|\||[A-Za-z]:\\|\\|(?:^|\s)\.{1,2}\/|(?:^|\s)\/[A-Za-z0-9._-]/i;
const STATUS_BAR_DURATION_COLON_RE = /\b\d{1,2}:\d{2}(?::\d{2})?\b/;
const STATUS_BAR_DURATION_UNIT_RE =
  /(?:^|[\s·•|│([,:]|[\u4e00-\u9fff])(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s(?=$|[\s·•|│)\],]|[\u4e00-\u9fff])/i;
const STATUS_BAR_TPS_RE =
  /\bTPS\s*:?\s*\d+(?:\.\d+)?(?:\s*(?:t\/s|tok\/s|toks\/s|tokens\/s))?|(?:^|[\s·•|│([,:]|[\u4e00-\u9fff])\d+(?:\.\d+)?\s*(?:t\/s|tok\/s|toks\/s|tokens\/s)(?=$|[\s·•|│)\],]|[\u4e00-\u9fff])/i;
const STATUS_BAR_TOKENS_RE =
  /\b\d[\d,]*(?:\.\d+)?[kKmM]?(?:\s*\/\s*\d[\d,]*(?:\.\d+)?[kKmM]?)?\s*(?:tokens?|toks?)\b|\b(?:tokens?|toks?)\s*:?\s*\d[\d,]*(?:\.\d+)?[kKmM]?\b|[↑↓]\s*\d[\d,]*(?:\.\d+)?[kKmM]?\b/i;
const STATUS_BAR_PERCENT_RE = /(?:^|[\s·•|│([,:]|[\u4e00-\u9fff])\d{1,3}(?:\.\d+)?%/;
const STATUS_BAR_CONTEXT_HINT_RE =
  /[·•|│⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⏱⏳↑↓]|\b(?:tps|tok\/s|toks\/s|tokens?\/s|tokens?|toks?|ctx|context|quota|thinking|working|elapsed|spent|cost|usage|used|left|esc|ctrl\+|model)\b|(?:思考中|运行中|处理中|生成中|配额|上下文|耗时|剩余|已用)/i;

function isDynamicStatusBarLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.length > 160) return false;
  if (
    STATUS_BAR_FORBIDDEN_EN_RE.test(trimmed) ||
    STATUS_BAR_FORBIDDEN_ZH_RE.test(trimmed) ||
    STATUS_BAR_OPTION_OR_PROMPT_RE.test(trimmed)
  ) {
    return false;
  }
  const hasDynamicMetric =
    STATUS_BAR_DURATION_COLON_RE.test(trimmed) ||
    STATUS_BAR_DURATION_UNIT_RE.test(trimmed) ||
    STATUS_BAR_TPS_RE.test(trimmed) ||
    STATUS_BAR_TOKENS_RE.test(trimmed) ||
    STATUS_BAR_PERCENT_RE.test(trimmed);
  if (!hasDynamicMetric) return false;
  return STATUS_BAR_CONTEXT_HINT_RE.test(trimmed);
}

function normalizeDynamicStatusBarLine(line: string): string {
  return line
    .replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, "<SPIN>")
    .replace(
      /\bTPS\s*:?\s*\d+(?:\.\d+)?(?:\s*(?:t\/s|tok\/s|toks\/s|tokens\/s))?/gi,
      "TPS <TPS>",
    )
    .replace(
      /(^|[\s·•|│([,:]|[\u4e00-\u9fff])\d+(?:\.\d+)?\s*(?:t\/s|tok\/s|toks\/s|tokens\/s)(?=$|[\s·•|│)\],]|[\u4e00-\u9fff])/gi,
      "$1<TPS>",
    )
    .replace(
      /\b\d[\d,]*(?:\.\d+)?[kKmM]?\s*\/\s*\d[\d,]*(?:\.\d+)?[kKmM]?(?=\s*(?:tokens?|toks?|ctx|context|\(|$|[·•|│]))/gi,
      "<TOKENS>",
    )
    .replace(/\b\d[\d,]*(?:\.\d+)?[kKmM]?\s*(tokens?|toks?)\b/gi, "<TOKENS> $1")
    .replace(/\b(tokens?|toks?)\s*:?\s*\d[\d,]*(?:\.\d+)?[kKmM]?\b/gi, "$1 <TOKENS>")
    .replace(/([↑↓])\s*\d[\d,]*(?:\.\d+)?[kKmM]?\b/g, "$1 <TOKENS>")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "<TIME>")
    .replace(
      /(^|[\s·•|│([,:]|[\u4e00-\u9fff])(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s(?=$|[\s·•|│)\],]|[\u4e00-\u9fff])/gi,
      "$1<TIME>",
    )
    .replace(/(^|[\s·•|│([,:]|[\u4e00-\u9fff])\d{1,3}(?:\.\d+)?%/g, "$1<PCT>");
}

function normalizeScreenForFingerprint(cleanedScreen: string): string {
  const trimmed = cleanedScreen.trim();
  if (trimmed.length === 0) return "";
  const lines = trimmed.split("\n");
  if (lines.length < 3) return trimmed;
  const startIdx = lines.length - 2;
  let changed = false;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (isDynamicStatusBarLine(line)) {
      const normalized = normalizeDynamicStatusBarLine(line);
      if (normalized !== line) {
        lines[i] = normalized;
        changed = true;
      }
    }
  }
  return changed ? lines.join("\n") : trimmed;
}

export function computeScreenFingerprint(cleanedScreen: string): string {
  return crypto
    .createHash("sha256")
    .update(normalizeScreenForFingerprint(cleanedScreen))
    .digest("hex")
    .slice(0, 24);
}

export function wrapUntrustedHerdrOutput(content: string, meta: { readonly address: string; readonly view: string }): string {
  const escaped = content.replaceAll("</untrusted_content>", "<\\/untrusted_content>");
  return `<untrusted_content source="herdr" address="${meta.address}" view="${meta.view}">\n${escaped}\n</untrusted_content>`;
}
