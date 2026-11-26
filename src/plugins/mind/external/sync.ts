import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MindHistoryIndex } from "../history-index.ts";
import {
  discoverAgyCandidates,
  getDefaultAgyWatchTargets,
  parseAgyCandidate,
} from "./agy.ts";
import {
  discoverClaudeCodeCandidates,
  getDefaultClaudeCodeRoots,
  parseClaudeCodeCandidate,
} from "./claude-code.ts";
import {
  discoverCodexCandidates,
  getDefaultCodexRoots,
  parseCodexCandidate,
} from "./codex.ts";
import {
  formatExternalSessionDocument,
  isPathWithinRoot,
  toSafeExternalSessionKey,
  verifySafePathWithinRoot,
} from "./sanitize.ts";
import {
  DEFAULT_EXTERNAL_DEBOUNCE_MS,
  DEFAULT_EXTERNAL_MAX_FILE_BYTES,
  DEFAULT_EXTERNAL_MAX_LINE_CHARS,
  DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS,
  DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS,
  DEFAULT_EXTERNAL_MAX_SUMMARIES_DB_BYTES,
  encodeExternalBuiltinDocId,
  EXTERNAL_AGENT_IDS,
  EXTERNAL_PARSER_VERSION,
  resolveExternalSourceConfigs,
} from "./types.ts";
import type {
  ExternalAgentId,
  ExternalCandidateFile,
  ExternalDiscoverResult,
  ExternalSessionsConfig,
  ExternalSyncOutcome,
  ExternalSyncStateRow,
  NormalizedExternalSession,
  ResolvedExternalSourceConfig,
} from "./types.ts";

export interface ExternalSessionsSynchronizerOptions {
  readonly historyIndex: MindHistoryIndex;
  readonly config?: ExternalSessionsConfig;
  readonly isMasterEnabled: () => boolean;
  readonly now?: () => Date;
  readonly onError?: (source: string, error: unknown) => void;
}

type EvaluatedCandidate =
  | {
      readonly kind: "unchanged";
      readonly sessionId: string;
      readonly updatedAtMs: number;
      readonly candidate: ExternalCandidateFile;
      readonly existing: ExternalSyncStateRow;
    }
  | {
      readonly kind: "parsed";
      readonly sessionId: string;
      readonly updatedAtMs: number;
      readonly candidate: ExternalCandidateFile;
      readonly session: NormalizedExternalSession;
    };

function emptyOutcome(): ExternalSyncOutcome {
  return {
    scannedFiles: 0,
    indexedSessions: 0,
    skippedUnchanged: 0,
    removedSessions: 0,
    failedFiles: 0,
  };
}

function mergeOutcomes(a: ExternalSyncOutcome, b: ExternalSyncOutcome): ExternalSyncOutcome {
  return {
    scannedFiles: a.scannedFiles + b.scannedFiles,
    indexedSessions: a.indexedSessions + b.indexedSessions,
    skippedUnchanged: a.skippedUnchanged + b.skippedUnchanged,
    removedSessions: a.removedSessions + b.removedSessions,
    failedFiles: a.failedFiles + b.failedFiles,
  };
}

function compareEvaluated(a: EvaluatedCandidate, b: EvaluatedCandidate): number {
  if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
  if (a.candidate.mtimeMs !== b.candidate.mtimeMs) return b.candidate.mtimeMs - a.candidate.mtimeMs;
  if (a.candidate.rootPriority !== b.candidate.rootPriority) {
    return a.candidate.rootPriority - b.candidate.rootPriority;
  }
  return a.candidate.filePath < b.candidate.filePath
    ? -1
    : a.candidate.filePath > b.candidate.filePath
      ? 1
      : 0;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof DOMException
      ? error.name === "AbortError"
      : error instanceof Error && error.name === "AbortError"
  );
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isRowInsideCompleteExistingRoots(
  candidatePath: string,
  completeExistingRoots: readonly string[],
): boolean {
  for (const root of completeExistingRoots) {
    if (isPathWithinRoot(root, candidatePath)) {
      return true;
    }
  }
  return false;
}

export class ExternalSessionsSynchronizer {
  private readonly sourceConfigs: ReadonlyMap<ExternalAgentId, ResolvedExternalSourceConfig>;
  private readonly homeDir: string;
  private readonly debounceMs: number;
  private readonly maxFileBytes: number;
  private readonly maxLineChars: number;
  private readonly maxSingleMessageChars: number;
  private readonly maxSessionBodyChars: number;
  private readonly maxSummariesDbBytes: number;
  private readonly watchEnabled: boolean;
  private readonly now: () => Date;

  private generation = 0;
  private controller: AbortController | null = null;
  private watchers = new Map<string, FSWatcher>();
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingFullSync = false;
  private pendingFileAgents = new Map<string, ExternalAgentId>();
  private inFlight: Promise<ExternalSyncOutcome> | null = null;

  constructor(private readonly options: ExternalSessionsSynchronizerOptions) {
    const cfg = options.config;
    this.sourceConfigs = resolveExternalSourceConfigs(cfg);
    this.homeDir = cfg?.homeDir ? path.resolve(cfg.homeDir) : os.homedir();
    this.debounceMs = Math.max(20, cfg?.debounceMs ?? DEFAULT_EXTERNAL_DEBOUNCE_MS);
    this.maxFileBytes = cfg?.maxFileBytes ?? DEFAULT_EXTERNAL_MAX_FILE_BYTES;
    this.maxLineChars = cfg?.maxLineChars ?? DEFAULT_EXTERNAL_MAX_LINE_CHARS;
    this.maxSingleMessageChars =
      cfg?.maxSingleMessageChars ?? DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS;
    this.maxSessionBodyChars =
      cfg?.maxSessionBodyChars ?? DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS;
    this.maxSummariesDbBytes =
      cfg?.maxSummariesDbBytes ?? DEFAULT_EXTERNAL_MAX_SUMMARIES_DB_BYTES;
    this.watchEnabled = cfg?.watchEnabled ?? true;
    this.now = options.now ?? (() => new Date());
  }

  getEnabledAgents(): ExternalAgentId[] {
    if (!this.options.isMasterEnabled()) {
      return [];
    }
    const enabled: ExternalAgentId[] = [];
    for (const agent of EXTERNAL_AGENT_IDS) {
      if (this.sourceConfigs.get(agent)?.enabled) {
        enabled.push(agent);
      }
    }
    return enabled;
  }

  isAgentEnabled(agent: ExternalAgentId): boolean {
    return this.options.isMasterEnabled() && (this.sourceConfigs.get(agent)?.enabled ?? false);
  }

  async start(): Promise<void> {
    if (!this.options.isMasterEnabled()) {
      return;
    }
    this.generation++;
    const gen = this.generation;
    this.controller?.abort();
    this.controller = new AbortController();
    this.closeAllWatchers();
    this.clearAllDebounceTimers();

    if (this.watchEnabled) {
      await this.attachWatchers(gen);
    }
    if (gen !== this.generation || !this.options.isMasterEnabled()) {
      return;
    }
    this.pendingFullSync = true;
    void this.kickSingleFlight(gen).catch((err) => {
      if (!isAbortError(err)) {
        this.options.onError?.("mind:external:initial", err);
      }
    });
  }

  async stop(): Promise<void> {
    this.generation++;
    this.controller?.abort();
    this.controller = null;
    this.closeAllWatchers();
    this.clearAllDebounceTimers();
    this.pendingFullSync = false;
    this.pendingFileAgents.clear();
    const current = this.inFlight;
    if (current) {
      try {
        await current;
      } catch {
        void 0;
      }
    }
  }

  async syncAllNow(callerSignal?: AbortSignal): Promise<ExternalSyncOutcome> {
    if (!this.options.isMasterEnabled()) {
      return emptyOutcome();
    }
    if (!this.controller || this.controller.signal.aborted) {
      this.generation++;
      const nextGen = this.generation;
      this.controller = new AbortController();
      if (this.watchEnabled && this.watchers.size === 0) {
        await this.attachWatchers(nextGen);
      }
    }
    const gen = this.generation;
    this.pendingFullSync = true;
    return this.kickSingleFlight(gen, callerSignal);
  }

  private isStillCurrent(gen: number): boolean {
    return (
      gen === this.generation &&
      this.options.isMasterEnabled() &&
      this.options.historyIndex.isOpen &&
      !(this.controller?.signal.aborted ?? true)
    );
  }

  private closeAllWatchers(): void {
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        void 0;
      }
    }
    this.watchers.clear();
  }

  private clearAllDebounceTimers(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
  }

  private getWatchTargetsForAgent(agent: ExternalAgentId): readonly string[] {
    const cfg = this.sourceConfigs.get(agent);
    if (!cfg || !cfg.enabled) {
      return [];
    }
    if (cfg.customRoots && cfg.customRoots.length > 0) {
      if (agent === "agy") {
        const targets = new Set<string>();
        for (const root of cfg.customRoots) {
          targets.add(root);
          targets.add(path.dirname(root));
        }
        return [...targets];
      }
      return cfg.customRoots;
    }
    if (agent === "claude-code") {
      return getDefaultClaudeCodeRoots(this.homeDir);
    }
    if (agent === "codex") {
      return getDefaultCodexRoots(this.homeDir);
    }
    return getDefaultAgyWatchTargets(this.homeDir);
  }

  private async attachWatchers(gen: number): Promise<void> {
    for (const agent of EXTERNAL_AGENT_IDS) {
      if (gen !== this.generation) return;
      if (!this.isAgentEnabled(agent)) continue;
      const targets = this.getWatchTargetsForAgent(agent);
      for (const target of targets) {
        if (gen !== this.generation) return;
        const resolved = path.resolve(target);
        const key = `${agent}:${normalizePathKey(resolved)}`;
        if (this.watchers.has(key)) continue;
        const st = await verifySafePathWithinRoot(resolved, resolved);
        if (gen !== this.generation) return;
        if (!st || !st.isDirectory()) {
          continue;
        }
        if (this.watchers.has(key)) continue;
        try {
          const watcher = watch(resolved, { recursive: true }, (eventType, filename) => {
            this.handleWatchEvent(gen, agent, resolved, eventType, filename);
          });
          if (gen !== this.generation) {
            try {
              watcher.close();
            } catch {
              void 0;
            }
            return;
          }
          watcher.on("error", () => {
            try {
              watcher.close();
            } catch {
              void 0;
            }
            if (this.watchers.get(key) === watcher) {
              this.watchers.delete(key);
            }
            if (this.isStillCurrent(gen)) {
              this.scheduleFullSyncDebounced(gen);
            }
          });
          this.watchers.set(key, watcher);
        } catch {
          void 0;
        }
      }
    }
  }

  private handleWatchEvent(
    gen: number,
    agent: ExternalAgentId,
    watchRoot: string,
    eventType: string,
    rawFilename: string | Buffer | null,
  ): void {
    if (!this.isStillCurrent(gen)) {
      return;
    }
    if (!rawFilename) {
      this.scheduleFullSyncDebounced(gen);
      return;
    }
    const relName = typeof rawFilename === "string" ? rawFilename : rawFilename.toString("utf8");
    const fullPath = path.resolve(watchRoot, relName);
    if (!isPathWithinRoot(watchRoot, fullPath)) {
      return;
    }

    const lower = relName.replaceAll("\\", "/").toLowerCase();
    if (
      agent === "agy" &&
      (lower.endsWith("conversation_summaries.db") ||
        lower.endsWith("conversation_summaries.db-wal"))
    ) {
      this.scheduleFullSyncDebounced(gen);
      return;
    }

    if (eventType === "rename") {
      this.scheduleFullSyncDebounced(gen);
      return;
    }

    if (agent === "claude-code") {
      if (!lower.endsWith(".jsonl") || lower.includes("/subagents/")) {
        return;
      }
    } else if (agent === "codex") {
      if (!lower.endsWith(".jsonl")) {
        return;
      }
    } else if (agent === "agy") {
      if (!lower.endsWith("/.system_generated/logs/transcript.jsonl")) {
        return;
      }
    }

    this.scheduleFileSyncDebounced(gen, agent, fullPath);
  }

  private scheduleFullSyncDebounced(gen: number): void {
    const key = "__full__";
    const existing = this.debounceTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      if (!this.isStillCurrent(gen)) return;
      this.pendingFullSync = true;
      void this.kickSingleFlight(gen).catch((err) => {
        if (!isAbortError(err)) {
          this.options.onError?.("mind:external:watch_full", err);
        }
      });
    }, this.debounceMs);
    this.debounceTimers.set(key, timer);
  }

  private scheduleFileSyncDebounced(
    gen: number,
    agent: ExternalAgentId,
    filePath: string,
  ): void {
    const key = `file:${normalizePathKey(filePath)}`;
    const existing = this.debounceTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      if (!this.isStillCurrent(gen)) return;
      this.pendingFileAgents.set(path.resolve(filePath), agent);
      void this.kickSingleFlight(gen).catch((err) => {
        if (!isAbortError(err)) {
          this.options.onError?.("mind:external:watch_file", err);
        }
      });
    }, this.debounceMs);
    this.debounceTimers.set(key, timer);
  }

  private kickSingleFlight(
    gen: number,
    callerSignal?: AbortSignal,
  ): Promise<ExternalSyncOutcome> {
    if (this.inFlight) {
      const prevRun = this.inFlight;
      const resumeCurrent = async (prevOutcome?: ExternalSyncOutcome): Promise<ExternalSyncOutcome> => {
        const base = prevOutcome ?? emptyOutcome();
        if (!this.isStillCurrent(gen)) {
          return base;
        }
        if (!this.pendingFullSync && this.pendingFileAgents.size === 0) {
          return base;
        }
        const next = await this.kickSingleFlight(gen, callerSignal);
        return mergeOutcomes(base, next);
      };
      return prevRun.then(
        (prevOutcome) => resumeCurrent(prevOutcome),
        () => resumeCurrent(),
      );
    }

    const run = this.drainPendingLoop(gen, callerSignal).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    });
    this.inFlight = run;
    return run;
  }

  private async drainPendingLoop(
    gen: number,
    callerSignal?: AbortSignal,
  ): Promise<ExternalSyncOutcome> {
    let total = emptyOutcome();
    const baseSignal = this.controller?.signal;
    const signal =
      baseSignal && callerSignal
        ? AbortSignal.any([baseSignal, callerSignal])
        : (callerSignal ?? baseSignal);

    while (this.isStillCurrent(gen)) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (this.pendingFullSync) {
        this.pendingFullSync = false;
        this.pendingFileAgents.clear();
        if (this.watchEnabled) {
          await this.attachWatchers(gen);
        }
        const outcome = await this.executeFullReconcile(gen, signal);
        total = mergeOutcomes(total, outcome);
        continue;
      }

      if (this.pendingFileAgents.size === 0) {
        break;
      }

      const batch = [...this.pendingFileAgents.entries()];
      this.pendingFileAgents.clear();
      const agentsTouched = new Set<ExternalAgentId>(batch.map(([, agent]) => agent));
      const changedPathKeys = new Set<string>(batch.map(([fp]) => normalizePathKey(fp)));

      for (const agent of agentsTouched) {
        if (!this.isStillCurrent(gen)) break;
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const outcome = await this.reconcileAgent(gen, agent, changedPathKeys, signal);
        total = mergeOutcomes(total, outcome);
      }
    }

    return total;
  }

  private async discoverForAgent(
    agent: ExternalAgentId,
    signal?: AbortSignal,
  ): Promise<ExternalDiscoverResult> {
    const cfg = this.sourceConfigs.get(agent);
    if (!cfg || !cfg.enabled) {
      return { complete: false, completeExistingRoots: [], candidates: [] };
    }
    if (agent === "claude-code") {
      const roots = cfg.customRoots ?? getDefaultClaudeCodeRoots(this.homeDir);
      return discoverClaudeCodeCandidates(roots, signal);
    }
    if (agent === "codex") {
      const roots = cfg.customRoots ?? getDefaultCodexRoots(this.homeDir);
      return discoverCodexCandidates(roots, signal);
    }
    return discoverAgyCandidates({
      ...(cfg.customRoots ? { customRoots: cfg.customRoots } : {}),
      homeDir: this.homeDir,
      maxSummariesDbBytes: this.maxSummariesDbBytes,
      ...(signal ? { signal } : {}),
    });
  }

  private async parseCandidate(
    candidate: ExternalCandidateFile,
    signal?: AbortSignal,
  ) {
    const parseOptions = {
      maxFileBytes: this.maxFileBytes,
      maxLineChars: this.maxLineChars,
      maxSingleMessageChars: this.maxSingleMessageChars,
      maxSessionBodyChars: this.maxSessionBodyChars,
      ...(signal ? { signal } : {}),
    };
    if (candidate.agent === "claude-code") {
      return parseClaudeCodeCandidate(candidate, parseOptions);
    }
    if (candidate.agent === "codex") {
      return parseCodexCandidate(candidate, parseOptions);
    }
    return parseAgyCandidate(candidate, parseOptions);
  }

  private async executeFullReconcile(
    gen: number,
    signal?: AbortSignal,
  ): Promise<ExternalSyncOutcome> {
    let total = emptyOutcome();

    for (const agent of EXTERNAL_AGENT_IDS) {
      if (!this.isStillCurrent(gen) || !this.isAgentEnabled(agent)) {
        continue;
      }
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const outcome = await this.reconcileAgent(gen, agent, null, signal);
      total = mergeOutcomes(total, outcome);
    }

    return total;
  }

  private async reconcileAgent(
    gen: number,
    agent: ExternalAgentId,
    onlyPathKeys: ReadonlySet<string> | null,
    signal?: AbortSignal,
  ): Promise<ExternalSyncOutcome> {
    const { complete, completeExistingRoots, candidates } = await this.discoverForAgent(
      agent,
      signal,
    );
    if (!this.isStillCurrent(gen)) {
      return emptyOutcome();
    }

    const existingRows = this.options.historyIndex.listExternalSyncStates(agent);
    const stateBySession = new Map<string, ExternalSyncStateRow>();
    const stateByPathKey = new Map<string, ExternalSyncStateRow>();
    for (const row of existingRows) {
      stateBySession.set(row.sessionId, row);
      stateByPathKey.set(normalizePathKey(row.candidatePath), row);
    }

    const candidatesToEvaluate: ExternalCandidateFile[] = [];
    if (onlyPathKeys === null) {
      candidatesToEvaluate.push(...candidates);
    } else {
      const touchedHints = new Set<string>();
      for (const c of candidates) {
        const key = normalizePathKey(c.filePath);
        if (onlyPathKeys.has(key)) {
          if (c.hintedSessionId) touchedHints.add(c.hintedSessionId);
          const known = stateByPathKey.get(key);
          if (known) touchedHints.add(known.sessionId);
        }
      }
      for (const c of candidates) {
        const key = normalizePathKey(c.filePath);
        const known = stateByPathKey.get(key);
        if (
          onlyPathKeys.has(key) ||
          (c.hintedSessionId && touchedHints.has(c.hintedSessionId)) ||
          (known && touchedHints.has(known.sessionId))
        ) {
          candidatesToEvaluate.push(c);
        }
      }
    }

    let scannedFiles = 0;
    let indexedSessions = 0;
    let skippedUnchanged = 0;
    let removedSessions = 0;
    let failedFiles = 0;

    const evaluatedBySession = new Map<string, EvaluatedCandidate[]>();
    const subagentSessionIds = new Set<string>();
    const protectedSessionIds = new Set<string>();
    const evaluatedPathKeys = new Set<string>();

    const addEvaluated = (item: EvaluatedCandidate): void => {
      const list = evaluatedBySession.get(item.sessionId);
      if (list) {
        list.push(item);
      } else {
        evaluatedBySession.set(item.sessionId, [item]);
      }
    };

    const evaluateOne = async (candidate: ExternalCandidateFile): Promise<void> => {
      const pathKey = normalizePathKey(candidate.filePath);
      if (evaluatedPathKeys.has(pathKey)) {
        return;
      }
      evaluatedPathKeys.add(pathKey);
      scannedFiles++;

      const existingByPath = stateByPathKey.get(pathKey);
      const safeHintKey = candidate.hintedSessionId
        ? toSafeExternalSessionKey(candidate.hintedSessionId)
        : undefined;
      const existingByHint = safeHintKey ? stateBySession.get(safeHintKey) : undefined;
      const existingMatch = existingByPath ?? existingByHint;

      if (candidate.isSubagent) {
        const subId = existingMatch?.sessionId ?? safeHintKey;
        if (subId) {
          subagentSessionIds.add(subId);
        }
        return;
      }

      if (candidate.summaryAvailable === false && existingMatch) {
        protectedSessionIds.add(existingMatch.sessionId);
        addEvaluated({
          kind: "unchanged",
          sessionId: existingMatch.sessionId,
          updatedAtMs: existingMatch.validFromMs ?? existingMatch.fileMtimeMs,
          candidate,
          existing: existingMatch,
        });
        return;
      }

      const metaSig = candidate.metaSignature ?? "";
      if (
        existingByPath &&
        existingByPath.fileMtimeMs === candidate.mtimeMs &&
        existingByPath.fileSize === candidate.size &&
        existingByPath.parserVersion === EXTERNAL_PARSER_VERSION &&
        existingByPath.metaSignature === metaSig
      ) {
        addEvaluated({
          kind: "unchanged",
          sessionId: existingByPath.sessionId,
          updatedAtMs: existingByPath.validFromMs ?? existingByPath.fileMtimeMs,
          candidate,
          existing: existingByPath,
        });
        return;
      }

      try {
        const parsed = await this.parseCandidate(candidate, signal);
        if (!this.isStillCurrent(gen)) {
          return;
        }
        if (parsed.skippedAsSubagent) {
          const subId = parsed.subagentSessionId
            ? toSafeExternalSessionKey(parsed.subagentSessionId)
            : (existingMatch?.sessionId ?? safeHintKey);
          if (subId) {
            subagentSessionIds.add(subId);
          }
          return;
        }
        if (!parsed.session) {
          if (existingMatch) {
            protectedSessionIds.add(existingMatch.sessionId);
          }
          return;
        }

        const session = parsed.session;
        if (parsed.hadMalformedLine && existingByPath) {
          protectedSessionIds.add(existingByPath.sessionId);
          return;
        }
        const safeSessionKey = toSafeExternalSessionKey(session.sessionId);
        const existingActual = stateBySession.get(safeSessionKey);

        if (
          parsed.hadMalformedLine &&
          existingActual &&
          normalizePathKey(existingActual.candidatePath) === pathKey &&
          existingActual.validFromMs !== undefined &&
          session.updatedAtMs < existingActual.validFromMs
        ) {
          protectedSessionIds.add(safeSessionKey);
          return;
        }

        if (
          existingActual &&
          normalizePathKey(existingActual.candidatePath) === pathKey &&
          existingActual.fileMtimeMs === candidate.mtimeMs &&
          existingActual.fileSize === candidate.size &&
          existingActual.parserVersion === EXTERNAL_PARSER_VERSION &&
          existingActual.metaSignature === session.metaSignature
        ) {
          addEvaluated({
            kind: "unchanged",
            sessionId: safeSessionKey,
            updatedAtMs: existingActual.validFromMs ?? session.updatedAtMs,
            candidate,
            existing: existingActual,
          });
          return;
        }

        addEvaluated({
          kind: "parsed",
          sessionId: safeSessionKey,
          updatedAtMs: session.updatedAtMs,
          candidate,
          session,
        });

        if (onlyPathKeys !== null && existingActual) {
          const existingPathKey = normalizePathKey(existingActual.candidatePath);
          if (!evaluatedPathKeys.has(existingPathKey)) {
            const companion = candidates.find(
              (c) => normalizePathKey(c.filePath) === existingPathKey,
            );
            if (companion) {
              await evaluateOne(companion);
            }
          }
        }
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        failedFiles++;
        if (existingMatch) {
          protectedSessionIds.add(existingMatch.sessionId);
        }
        this.options.onError?.(`mind:external:${agent}`, error);
      }
    };

    for (const candidate of candidatesToEvaluate) {
      if (!this.isStillCurrent(gen)) break;
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      await evaluateOne(candidate);
    }

    const seenSessionIds = new Set<string>();
    for (const [sessionId, group] of evaluatedBySession) {
      if (!this.isStillCurrent(gen)) break;
      if (subagentSessionIds.has(sessionId) || protectedSessionIds.has(sessionId)) {
        continue;
      }
      seenSessionIds.add(sessionId);
      group.sort(compareEvaluated);
      const winner = group[0];
      if (!winner) continue;

      if (winner.kind === "unchanged") {
        skippedUnchanged++;
        continue;
      }

      const existingForSession = stateBySession.get(sessionId);
      if (
        existingForSession &&
        existingForSession.validFromMs !== undefined &&
        winner.updatedAtMs < existingForSession.validFromMs &&
        candidates.some(
          (c) => normalizePathKey(c.filePath) === normalizePathKey(existingForSession.candidatePath),
        )
      ) {
        continue;
      }

      const doc = formatExternalSessionDocument(winner.session, {
        maxSingleMessageChars: this.maxSingleMessageChars,
        maxSessionBodyChars: this.maxSessionBodyChars,
      });
      if (!doc) {
        protectedSessionIds.add(sessionId);
        continue;
      }

      const stateRow: ExternalSyncStateRow = {
        agent,
        sessionId,
        docId: doc.docId,
        candidatePath: winner.candidate.filePath,
        parserVersion: EXTERNAL_PARSER_VERSION,
        fileMtimeMs: winner.candidate.mtimeMs,
        fileSize: winner.candidate.size,
        metaSignature: winner.session.metaSignature,
        syncedAtMs: this.now().getTime(),
      };

      if (!this.isStillCurrent(gen)) break;
      this.options.historyIndex.upsertExternalSession(doc, stateRow);
      indexedSessions++;
    }

    for (const subId of subagentSessionIds) {
      if (!this.isStillCurrent(gen)) break;
      if (seenSessionIds.has(subId) || protectedSessionIds.has(subId)) {
        continue;
      }
      const existing = stateBySession.get(subId);
      if (existing) {
        const deleted = this.options.historyIndex.removeExternalSession(
          agent,
          existing.sessionId,
          existing.docId,
        );
        if (deleted) {
          removedSessions++;
        }
      }
    }

    if (
      onlyPathKeys === null &&
      complete &&
      this.isStillCurrent(gen) &&
      !(signal?.aborted ?? false)
    ) {
      for (const row of existingRows) {
        if (
          seenSessionIds.has(row.sessionId) ||
          protectedSessionIds.has(row.sessionId) ||
          subagentSessionIds.has(row.sessionId)
        ) {
          continue;
        }
        if (!isRowInsideCompleteExistingRoots(row.candidatePath, completeExistingRoots)) {
          continue;
        }
        if (!this.isStillCurrent(gen)) break;
        const deleted = this.options.historyIndex.removeExternalSession(
          agent,
          row.sessionId,
          row.docId || encodeExternalBuiltinDocId(agent, row.sessionId),
        );
        if (deleted) {
          removedSessions++;
        }
      }
    }

    return {
      scannedFiles,
      indexedSessions,
      skippedUnchanged,
      removedSessions,
      failedFiles,
    };
  }
}
