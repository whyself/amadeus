import crypto from "node:crypto";
import { appendFile, lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateScheduleSpec } from "./cron.ts";
import { validateTriggerSpec } from "./matcher.ts";
import {
  DEFAULT_MAX_ACTIVE_RULES,
  DEFAULT_MAX_RULE_PROMPT_CHARS,
  DEFAULT_MIN_SCHEDULE_INTERVAL_MS,
  DEFAULT_SCHEDULER_LOCK_POLL_MS,
  DEFAULT_SCHEDULER_LOCK_TIMEOUT_MS,
} from "./types.ts";
import type {
  SchedulerRule,
  SchedulerRuleStoreFile,
  SchedulerRunRecord,
} from "./types.ts";

export function resolveDefaultSchedulerDataDir(homeDir = os.homedir()): string {
  const override = process.env["AMADEUS_DATA_DIR"]?.trim();
  const baseDir = override && override.length > 0 ? path.resolve(override) : path.join(homeDir, ".amadeus");
  return path.join(baseDir, "scheduler");
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function assertNoSymlinkAncestors(targetDir: string): Promise<void> {
  const resolved = path.resolve(targetDir);
  const parsed = path.parse(resolved);
  const tail = resolved.slice(parsed.root.length);
  const segments = tail.split(path.sep).filter((seg) => seg.length > 0 && seg !== ".");
  let current = parsed.root;
  for (const seg of segments) {
    current = path.join(current, seg);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Scheduler dataDir "${targetDir}" resolves through a symlink.`);
      }
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "ENOENT") {
        throw error;
      }
      break;
    }
  }
}

async function assertNoSymlinkPath(targetPath: string, rootDir: string): Promise<void> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Scheduler path "${targetPath}" escapes dataDir "${resolvedRoot}".`);
  }
  let current = resolvedRoot;
  try {
    const rootStat = await lstat(current);
    if (rootStat.isSymbolicLink()) {
      throw new Error(`Scheduler dataDir "${current}" must not be a symlink.`);
    }
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "ENOENT") {
      throw error;
    }
  }
  const segments = rel.split(path.sep).filter((seg) => seg.length > 0 && seg !== ".");
  for (const seg of segments) {
    current = path.join(current, seg);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Scheduler path "${current}" must not be a symlink.`);
      }
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "ENOENT") {
        throw error;
      }
      break;
    }
  }
}

const STALE_LOCK_AGE_MS = 30_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoException(error) && error.code === "EPERM";
  }
}

async function tryCleanStaleLockFile(lockPath: string, allowAgeRecovery: boolean): Promise<boolean> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      await unlink(lockPath).catch(() => {});
      return true;
    }
    const pid = typeof parsed["pid"] === "number" ? parsed["pid"] : -1;
    if (pid > 0 && !isPidAlive(pid)) {
      await unlink(lockPath).catch(() => {});
      return true;
    }
    if (allowAgeRecovery && typeof parsed["acquiredAt"] === "string") {
      const acquiredMs = Date.parse(parsed["acquiredAt"]);
      if (!Number.isNaN(acquiredMs) && Date.now() - acquiredMs > STALE_LOCK_AGE_MS) {
        await unlink(lockPath).catch(() => {});
        return true;
      }
    }
    return false;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return true;
    }
    return false;
  }
}

export class SchedulerRunnerLease {
  private readonly leasePath: string;
  private readonly ownerId = `${process.pid}:${crypto.randomUUID()}`;
  private held = false;

  constructor(private readonly dataDir: string) {
    this.leasePath = path.join(path.resolve(dataDir), "runner.lock");
  }

  async acquire(): Promise<boolean> {
    if (this.held) return true;
    await assertNoSymlinkPath(this.leasePath, this.dataDir);
    await mkdir(this.dataDir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(this.leasePath, "wx");
        try {
          await handle.writeFile(
            JSON.stringify({
              version: 1,
              pid: process.pid,
              ownerId: this.ownerId,
              acquiredAt: new Date().toISOString(),
            }),
            "utf8",
          );
        } finally {
          await handle.close();
        }
        this.held = true;
        return true;
      } catch (error) {
        if (!isErrnoException(error) || error.code !== "EEXIST") {
          throw error;
        }
        const cleaned = await tryCleanStaleLockFile(this.leasePath, false);
        if (!cleaned) {
          return false;
        }
      }
    }
    return false;
  }

  async release(): Promise<void> {
    if (!this.held) return;
    this.held = false;
    try {
      const raw = await readFile(this.leasePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (isPlainRecord(parsed) && parsed["ownerId"] === this.ownerId) {
        await unlink(this.leasePath);
      }
    } catch {
    }
  }
}

export class SchedulerFileLock {
  private readonly lockPath: string;
  private readonly ownerId = `${process.pid}:${crypto.randomUUID()}`;

  constructor(
    private readonly dataDir: string,
    private readonly timeoutMs = DEFAULT_SCHEDULER_LOCK_TIMEOUT_MS,
    private readonly pollMs = DEFAULT_SCHEDULER_LOCK_POLL_MS,
  ) {
    this.lockPath = path.join(path.resolve(dataDir), "scheduler.lock");
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await assertNoSymlinkPath(this.lockPath, this.dataDir);
    await mkdir(this.dataDir, { recursive: true });
    const deadline = Date.now() + this.timeoutMs;
    while (true) {
      try {
        const handle = await open(this.lockPath, "wx");
        try {
          await handle.writeFile(
            JSON.stringify({
              version: 1,
              pid: process.pid,
              ownerId: this.ownerId,
              acquiredAt: new Date().toISOString(),
            }),
            "utf8",
          );
        } finally {
          await handle.close();
        }
        break;
      } catch (error) {
        if (!isErrnoException(error) || error.code !== "EEXIST") {
          throw error;
        }
        const cleaned = await tryCleanStaleLockFile(this.lockPath, true);
        if (cleaned) {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring scheduler lock "${this.lockPath}".`);
        }
        await new Promise((resolve) => setTimeout(resolve, this.pollMs));
      }
    }

    try {
      return await fn();
    } finally {
      try {
        const raw = await readFile(this.lockPath, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (isPlainRecord(parsed) && parsed["ownerId"] === this.ownerId) {
          await unlink(this.lockPath);
        }
      } catch {
      }
    }
  }
}

export function validateStoredRule(
  rule: SchedulerRule,
  minIntervalMs = DEFAULT_MIN_SCHEDULE_INTERVAL_MS,
): void {
  if (typeof rule.id !== "string" || rule.id.trim().length === 0) {
    throw new Error("Rule id must be non-empty.");
  }
  if (!Number.isInteger(rule.revision) || rule.revision < 1) {
    throw new Error(`Rule "${rule.id}" revision must be a positive integer.`);
  }
  if (typeof rule.name !== "string" || rule.name.trim().length === 0) {
    throw new Error(`Rule "${rule.id}" name must be non-empty.`);
  }
  if (typeof rule.prompt !== "string" || rule.prompt.trim().length === 0) {
    throw new Error(`Rule "${rule.id}" prompt must be non-empty.`);
  }
  if (rule.prompt.length > DEFAULT_MAX_RULE_PROMPT_CHARS) {
    throw new Error(`Rule "${rule.id}" prompt exceeds ${DEFAULT_MAX_RULE_PROMPT_CHARS} chars.`);
  }
  if (rule.action !== "wake_agent" && rule.action !== "notify_only") {
    throw new Error(`Rule "${rule.id}" has invalid action "${String(rule.action)}".`);
  }
  if (
    rule.deliveryMode !== "coalesce_or_wake" &&
    rule.deliveryMode !== "piggyback_only" &&
    rule.deliveryMode !== "wake_alone"
  ) {
    throw new Error(`Rule "${rule.id}" has invalid deliveryMode "${String(rule.deliveryMode)}".`);
  }
  if (rule.maxRuns !== undefined && (!Number.isInteger(rule.maxRuns) || rule.maxRuns < 1)) {
    throw new Error(`Rule "${rule.id}" maxRuns must be a positive integer.`);
  }
  if (rule.expiresAt !== undefined && Number.isNaN(Date.parse(rule.expiresAt))) {
    throw new Error(`Rule "${rule.id}" has invalid expiresAt "${rule.expiresAt}".`);
  }
  if (rule.kind === "schedule") {
    validateScheduleSpec(rule.schedule, minIntervalMs);
  } else if (rule.kind === "event_trigger") {
    validateTriggerSpec(rule.trigger);
  } else {
    throw new Error(`Unsupported rule kind.`);
  }
}

function parseRunRecord(parsed: Record<string, unknown>): SchedulerRunRecord | null {
  if (
    typeof parsed["ts"] !== "string" ||
    typeof parsed["deliveryId"] !== "string" ||
    typeof parsed["ruleId"] !== "string" ||
    typeof parsed["ruleName"] !== "string" ||
    (parsed["kind"] !== "schedule" && parsed["kind"] !== "event_trigger") ||
    (parsed["action"] !== "wake_agent" && parsed["action"] !== "notify_only") ||
    typeof parsed["manual"] !== "boolean" ||
    typeof parsed["status"] !== "string"
  ) {
    return null;
  }
  const status = parsed["status"] as SchedulerRunRecord["status"];
  return {
    ts: parsed["ts"],
    deliveryId: parsed["deliveryId"],
    ruleId: parsed["ruleId"],
    ruleName: parsed["ruleName"],
    kind: parsed["kind"],
    action: parsed["action"],
    manual: parsed["manual"],
    status,
    ...(typeof parsed["turnId"] === "string" ? { turnId: parsed["turnId"] } : {}),
    ...(typeof parsed["groupKey"] === "string" ? { groupKey: parsed["groupKey"] } : {}),
    ...(typeof parsed["reason"] === "string" ? { reason: parsed["reason"] } : {}),
  };
}

export class SchedulerStore {
  private readonly rulesPath: string;
  private readonly runsPath: string;
  private readonly lock: SchedulerFileLock;
  private serialQueue: Promise<void> = Promise.resolve();

  constructor(
    readonly dataDir: string,
    private readonly options?: {
      readonly sessionId?: string;
      readonly maxActiveRules?: number;
      readonly minScheduleIntervalMs?: number;
      readonly lockTimeoutMs?: number;
    },
  ) {
    this.rulesPath = path.join(path.resolve(dataDir), "rules.json");
    this.runsPath = path.join(path.resolve(dataDir), "runs.jsonl");
    this.lock = new SchedulerFileLock(dataDir, options?.lockTimeoutMs);
  }

  private enqueueSerial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialQueue.then(fn, fn);
    this.serialQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  flush(): Promise<void> {
    return this.serialQueue;
  }

  async ensureLayout(): Promise<void> {
    await assertNoSymlinkAncestors(this.dataDir);
    await mkdir(this.dataDir, { recursive: true });
    await assertNoSymlinkAncestors(this.dataDir);
  }

  async loadRules(): Promise<SchedulerRule[]> {
    await this.ensureLayout();
    await assertNoSymlinkPath(this.rulesPath, this.dataDir);
    let raw: string;
    try {
      raw = await readFile(this.rulesPath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return [];
      }
      throw error;
    }
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!isPlainRecord(parsed) || parsed["version"] !== 1 || !Array.isArray(parsed["rules"])) {
      throw new Error(`Invalid scheduler rules file "${this.rulesPath}".`);
    }
    if (
      this.options?.sessionId &&
      typeof parsed["sessionId"] === "string" &&
      parsed["sessionId"].length > 0 &&
      parsed["sessionId"] !== this.options.sessionId
    ) {
      throw new Error(
        `Scheduler rules file "${this.rulesPath}" belongs to session "${parsed["sessionId"]}", expected "${this.options.sessionId}".`,
      );
    }
    const minIntervalMs = this.options?.minScheduleIntervalMs ?? DEFAULT_MIN_SCHEDULE_INTERVAL_MS;
    const maxActive = this.options?.maxActiveRules ?? DEFAULT_MAX_ACTIVE_RULES;
    const rules = parsed["rules"] as SchedulerRule[];
    const seenIds = new Set<string>();
    let activeCount = 0;
    for (const rule of rules) {
      validateStoredRule(rule, minIntervalMs);
      if (seenIds.has(rule.id)) {
        throw new Error(`Duplicate scheduler rule id "${rule.id}" in "${this.rulesPath}".`);
      }
      seenIds.add(rule.id);
      if (rule.enabled && rule.status === "active") {
        activeCount++;
      }
    }
    if (activeCount > maxActive) {
      throw new Error(`Active scheduler rules (${activeCount}) exceed limit (${maxActive}).`);
    }
    return rules.map((r) => structuredClone(r));
  }

  async saveRules(rules: readonly SchedulerRule[]): Promise<void> {
    const minIntervalMs = this.options?.minScheduleIntervalMs ?? DEFAULT_MIN_SCHEDULE_INTERVAL_MS;
    const maxActive = this.options?.maxActiveRules ?? DEFAULT_MAX_ACTIVE_RULES;
    let activeCount = 0;
    for (const rule of rules) {
      validateStoredRule(rule, minIntervalMs);
      if (rule.enabled && rule.status === "active") {
        activeCount++;
      }
    }
    if (activeCount > maxActive) {
      throw new Error(`Active scheduler rules (${activeCount}) exceed limit (${maxActive}).`);
    }
    await this.enqueueSerial(() =>
      this.lock.withLock(async () => {
        await this.ensureLayout();
        await assertNoSymlinkPath(this.rulesPath, this.dataDir);
        const payload: SchedulerRuleStoreFile = {
          version: 1,
          ...(this.options?.sessionId ? { sessionId: this.options.sessionId } : {}),
          rules,
        };
        const tmpPath = path.join(this.dataDir, `rules.${crypto.randomUUID()}.tmp`);
        await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
        let renamed = false;
        let lastRenameError: unknown;
        for (let attempt = 0; attempt < 6; attempt++) {
          try {
            await rename(tmpPath, this.rulesPath);
            renamed = true;
            break;
          } catch (error) {
            lastRenameError = error;
            if (
              !isErrnoException(error) ||
              (error.code !== "EPERM" && error.code !== "EBUSY" && error.code !== "EACCES")
            ) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
          }
        }
        if (!renamed) {
          await unlink(tmpPath).catch(() => {});
          throw lastRenameError;
        }
      }),
    );
  }

  async mutateRules<T>(
    mutator: (current: SchedulerRule[]) => Promise<{ readonly rules: SchedulerRule[]; readonly result: T }> | { readonly rules: SchedulerRule[]; readonly result: T },
  ): Promise<T> {
    return this.enqueueSerial(() =>
      this.lock.withLock(async () => {
        const current = await this.loadRules();
        const { rules, result } = await mutator(current);
        const minIntervalMs = this.options?.minScheduleIntervalMs ?? DEFAULT_MIN_SCHEDULE_INTERVAL_MS;
        const maxActive = this.options?.maxActiveRules ?? DEFAULT_MAX_ACTIVE_RULES;
        let activeCount = 0;
        for (const rule of rules) {
          validateStoredRule(rule, minIntervalMs);
          if (rule.enabled && rule.status === "active") {
            activeCount++;
          }
        }
        if (activeCount > maxActive) {
          throw new Error(`Active scheduler rules (${activeCount}) exceed limit (${maxActive}).`);
        }
        await assertNoSymlinkPath(this.rulesPath, this.dataDir);
        const payload: SchedulerRuleStoreFile = {
          version: 1,
          ...(this.options?.sessionId ? { sessionId: this.options.sessionId } : {}),
          rules,
        };
        const tmpPath = path.join(this.dataDir, `rules.${crypto.randomUUID()}.tmp`);
        await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
        let renamed = false;
        let lastRenameError: unknown;
        for (let attempt = 0; attempt < 6; attempt++) {
          try {
            await rename(tmpPath, this.rulesPath);
            renamed = true;
            break;
          } catch (error) {
            lastRenameError = error;
            if (
              !isErrnoException(error) ||
              (error.code !== "EPERM" && error.code !== "EBUSY" && error.code !== "EACCES")
            ) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
          }
        }
        if (!renamed) {
          await unlink(tmpPath).catch(() => {});
          throw lastRenameError;
        }
        return result;
      }),
    );
  }

  async appendRunRecord(record: SchedulerRunRecord): Promise<void> {
    await this.enqueueSerial(async () => {
      await this.ensureLayout();
      await assertNoSymlinkPath(this.runsPath, this.dataDir);
      await appendFile(this.runsPath, `${JSON.stringify(record)}\n`, "utf8");
    });
  }

  async readRunHistory(options?: {
    readonly ruleId?: string;
    readonly limit?: number;
  }): Promise<SchedulerRunRecord[]> {
    await this.ensureLayout();
    await assertNoSymlinkPath(this.runsPath, this.dataDir);
    let raw: string;
    try {
      raw = await readFile(this.runsPath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return [];
      }
      throw error;
    }
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)));
    const records: SchedulerRunRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (!isPlainRecord(parsed)) continue;
        if (typeof parsed["deliveryId"] !== "string" || typeof parsed["ruleId"] !== "string") {
          continue;
        }
        if (options?.ruleId && parsed["ruleId"] !== options.ruleId) {
          continue;
        }
        const rec = parseRunRecord(parsed);
        if (rec) {
          records.push(rec);
        }
      } catch {
      }
    }
    return records.slice(-limit);
  }
}
