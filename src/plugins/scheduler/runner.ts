import crypto from "node:crypto";
import type {
  HostEvent,
  HostNotification,
  HostSubscription,
  JsonObject,
  SessionHost,
  TriggerDeliverySettlement,
} from "../../host/types.ts";
import { computeNextCronTime, computeNextScheduleTime, formatCronCalendarKey } from "./cron.ts";
import { matchesEventTrigger, toMatchedEventEnvelope } from "./matcher.ts";
import { SchedulerRunnerLease } from "./store.ts";
import type { SchedulerStore } from "./store.ts";
import {
  DEFAULT_BURST_LIMIT_PER_HOUR,
  DEFAULT_BURST_LIMIT_PER_MINUTE,
  DEFAULT_MISSED_GRACE_MS,
  DEFAULT_TICK_MAX_SLEEP_MS,
} from "./types.ts";
import type {
  EventTriggerRule,
  MatchedEventEnvelope,
  ScheduleRule,
  SchedulerRule,
  SchedulerRunRecord,
} from "./types.ts";

export interface SchedulerRunnerCallbacks {
  readonly notify?: (notification: Omit<HostNotification, "source">) => void;
  readonly emitPluginEvent?: (topic: string, payload?: JsonObject) => void;
  readonly onRulesChanged?: (rules: readonly SchedulerRule[]) => void;
  readonly isPluginActive?: () => boolean;
}

export interface SchedulerRunnerOptions {
  readonly store: SchedulerStore;
  readonly missedGraceMs?: number;
  readonly burstLimitPerMinute?: number;
  readonly burstLimitPerHour?: number;
  readonly tickMaxSleepMs?: number;
  readonly now?: () => Date;
  readonly onError?: (source: string, error: unknown) => void;
  readonly callbacks?: SchedulerRunnerCallbacks;
}

function stripRuleOptional(
  rule: SchedulerRule,
  clear: {
    readonly inFlightDeliveryId?: boolean;
    readonly nextRunAt?: boolean;
    readonly lastError?: boolean;
  },
): SchedulerRule {
  const {
    inFlightDeliveryId,
    nextRunAt,
    lastError,
    ...rest
  } = rule;
  return {
    ...rest,
    ...(!clear.inFlightDeliveryId && inFlightDeliveryId !== undefined ? { inFlightDeliveryId } : {}),
    ...(!clear.nextRunAt && nextRunAt !== undefined ? { nextRunAt } : {}),
    ...(!clear.lastError && lastError !== undefined ? { lastError } : {}),
  } as SchedulerRule;
}

export class SchedulerRunner {
  private readonly store: SchedulerStore;
  private readonly missedGraceMs: number;
  private readonly burstLimitPerMinute: number;
  private readonly burstLimitPerHour: number;
  private readonly tickMaxSleepMs: number;
  private readonly now: () => Date;
  private readonly onError: ((source: string, error: unknown) => void) | undefined;
  private callbacks: SchedulerRunnerCallbacks;

  private host: SessionHost | null = null;
  private subscription: HostSubscription | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private rules: SchedulerRule[] = [];
  private generation = 0;
  private started = false;
  private stopped = false;
  private tickInFlight = false;
  private readonly cooldownByRuleGroup = new Map<string, number>();
  private readonly burstTimestampsByRule = new Map<string, number[]>();
  private readonly inFlightCountByRule = new Map<string, number>();
  private readonly lease: SchedulerRunnerLease;

  constructor(options: SchedulerRunnerOptions) {
    this.store = options.store;
    this.lease = new SchedulerRunnerLease(options.store.dataDir);
    this.missedGraceMs = options.missedGraceMs ?? DEFAULT_MISSED_GRACE_MS;
    this.burstLimitPerMinute = options.burstLimitPerMinute ?? DEFAULT_BURST_LIMIT_PER_MINUTE;
    this.burstLimitPerHour = options.burstLimitPerHour ?? DEFAULT_BURST_LIMIT_PER_HOUR;
    this.tickMaxSleepMs = options.tickMaxSleepMs ?? DEFAULT_TICK_MAX_SLEEP_MS;
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError;
    this.callbacks = options.callbacks ?? {};
  }

  setCallbacks(callbacks: SchedulerRunnerCallbacks): void {
    this.callbacks = callbacks;
  }

  getCachedRules(): readonly SchedulerRule[] {
    return this.rules;
  }

  isAttached(): boolean {
    return this.host !== null && !this.stopped;
  }

  attachHost(host: SessionHost): () => void {
    if (this.host && this.host !== host) {
      this.detach();
    }
    this.stopped = false;
    this.host = host;
    const gen = ++this.generation;
    this.subscription = host.subscribe((event) => {
      if (this.generation !== gen || this.stopped) return;
      this.handleHostEvent(event, gen);
    });
    const hostState = host.getState();
    if (
      hostState.status === "ready" ||
      hostState.status === "running" ||
      hostState.status === "awaiting_approval" ||
      hostState.status === "compacting"
    ) {
      void this.startRunning(gen);
    }
    return () => {
      if (this.generation === gen) {
        this.detach();
      }
    };
  }

  detach(): void {
    const activeHost = this.host;
    this.stopped = true;
    this.started = false;
    this.generation++;
    this.clearTimer();
    this.inFlightCountByRule.clear();
    if (activeHost) {
      activeHost.cancelPendingTriggers(undefined, "SchedulerRunner detached.");
    }
    this.subscription?.unsubscribe();
    this.subscription = null;
    this.host = null;
    void this.lease.release();
  }

  cancelPendingForRule(ruleId: string, reason = "Scheduler rule modified or removed."): number {
    if (!this.host || this.stopped) return 0;
    return this.host.cancelPendingTriggers((meta) => meta.ruleId === ruleId, reason);
  }

  cancelAllPending(reason = "Scheduler plugin deactivated."): number {
    if (!this.host || this.stopped) return 0;
    return this.host.cancelPendingTriggers(undefined, reason);
  }

  private isDeliveryStillValid(ruleId: string, expectedRevision: number, gen: number): boolean {
    if (this.stopped || this.generation !== gen) return false;
    if (this.callbacks.isPluginActive && !this.callbacks.isPluginActive()) return false;
    const current = this.rules.find((r) => r.id === ruleId);
    if (!current) return false;
    return current.revision === expectedRevision && current.enabled && current.status === "active";
  }

  async syncRules(nextRules: readonly SchedulerRule[]): Promise<void> {
    this.rules = nextRules.map((r) => structuredClone(r));
    this.callbacks.onRulesChanged?.(this.rules);
    if (this.started && !this.stopped) {
      this.scheduleNextTick(this.generation);
    }
  }

  async reloadAndReschedule(): Promise<readonly SchedulerRule[]> {
    const loaded = await this.store.loadRules();
    await this.syncRules(loaded);
    return this.rules;
  }

  async triggerNow(ruleId: string): Promise<SchedulerRunRecord> {
    const loaded = await this.store.loadRules();
    const target = loaded.find((r) => r.id === ruleId);
    if (!target) {
      throw new Error(`Scheduler rule "${ruleId}" not found.`);
    }
    if (!this.host || this.stopped) {
      throw new Error("SchedulerRunner is not attached to an active SessionHost.");
    }
    return this.dispatchRule(target, {
      manual: true,
      generation: this.generation,
    });
  }

  private isExecutionAllowed(gen: number): boolean {
    if (this.stopped || this.generation !== gen || !this.host) return false;
    if (this.callbacks.isPluginActive && !this.callbacks.isPluginActive()) return false;
    const status = this.host.getState().status;
    return (
      status === "ready" ||
      status === "running" ||
      status === "awaiting_approval" ||
      status === "compacting"
    );
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private handleHostEvent(event: HostEvent, gen: number): void {
    if (event.type === "state_changed") {
      if (
        event.next === "stopping" ||
        event.next === "disposed" ||
        event.next === "recovery_required"
      ) {
        this.clearTimer();
        this.started = false;
        return;
      }
      if (event.next === "ready" && !this.started) {
        void this.startRunning(gen);
      }
      return;
    }

    if (!this.isExecutionAllowed(gen)) return;

    const envelope = toMatchedEventEnvelope(event);
    if (!envelope) return;

    const declaredEvents = this.host?.listPluginEvents();
    const nowMs = this.now().getTime();

    for (const rule of this.rules) {
      if (rule.kind !== "event_trigger") continue;
      if (!rule.enabled || rule.status !== "active") continue;
      if (rule.expiresAt && Date.parse(rule.expiresAt) <= nowMs) {
        void this.markRuleExpired(rule.id, rule.revision);
        continue;
      }
      const match = matchesEventTrigger(rule.trigger, envelope, declaredEvents);
      if (!match.matched) continue;
      void this.handleEventRuleMatch(rule, envelope, match.groupKey, gen);
    }
  }

  private async startRunning(gen: number): Promise<void> {
    if (this.started || this.stopped || this.generation !== gen || !this.host) return;
    this.started = true;
    try {
      const acquired = await this.lease.acquire();
      if (!acquired) {
        this.started = false;
        this.callbacks.notify?.({
          level: "warning",
          title: "Scheduler runner lease busy",
          body: "Another active SchedulerRunner already holds the exclusive lease for this data directory.",
        });
        return;
      }
      if (this.generation !== gen || this.stopped) {
        await this.lease.release();
        return;
      }
      await this.reconcileOnStart(gen);
      if (this.generation !== gen || this.stopped) return;
      this.scheduleNextTick(gen);
    } catch (error) {
      this.onError?.("scheduler:start", error);
    }
  }

  private async reconcileOnStart(gen: number): Promise<void> {
    if (!this.host || this.generation !== gen) return;
    const committedDeliveryIds = new Set<string>();
    try {
      const history = await this.host.getFullHistory();
      for (const ev of history) {
        if (ev.type === "user_message" && ev.attachedTriggers) {
          for (const sig of ev.attachedTriggers) {
            committedDeliveryIds.add(sig.deliveryId);
          }
        }
      }
    } catch {
    }

    const nowMs = this.now().getTime();
    const toCatchUp: ScheduleRule[] = [];

    const reconciled = await this.store.mutateRules((current) => {
      const updated: SchedulerRule[] = [];
      for (const rule of current) {
        let nextRule: SchedulerRule = rule;

        if (nextRule.inFlightDeliveryId) {
          if (committedDeliveryIds.has(nextRule.inFlightDeliveryId)) {
            const newRunCount = nextRule.runCount + 1;
            const isTerminalOnce =
              (nextRule.kind === "schedule" && nextRule.schedule.type === "once") ||
              (nextRule.kind === "event_trigger" && nextRule.trigger.oneShot) ||
              (nextRule.maxRuns !== undefined && newRunCount >= nextRule.maxRuns);
            nextRule = {
              ...stripRuleOptional(nextRule, { inFlightDeliveryId: true }),
              runCount: newRunCount,
              status: isTerminalOnce ? "completed" : nextRule.status,
              enabled: isTerminalOnce ? false : nextRule.enabled,
              lastRunStatus: "committed",
              updatedAt: this.now().toISOString(),
            };
          } else {
            nextRule = {
              ...stripRuleOptional(nextRule, { inFlightDeliveryId: true }),
              updatedAt: this.now().toISOString(),
            };
          }
        }

        if (nextRule.enabled && nextRule.status === "active" && nextRule.expiresAt) {
          if (Date.parse(nextRule.expiresAt) <= nowMs) {
            nextRule = {
              ...stripRuleOptional(nextRule, { nextRunAt: true }),
              enabled: false,
              status: "expired",
              updatedAt: this.now().toISOString(),
            };
            updated.push(nextRule);
            continue;
          }
        }

        if (nextRule.kind === "schedule" && nextRule.enabled && nextRule.status === "active") {
          const scheduledAtMs =
            nextRule.nextRunAt !== undefined
              ? Date.parse(nextRule.nextRunAt)
              : computeNextScheduleTime(nextRule.schedule, nowMs - 1);
          if (scheduledAtMs !== null && !Number.isNaN(scheduledAtMs)) {
            if (scheduledAtMs <= nowMs) {
              const lateBy = nowMs - scheduledAtMs;
              const withinGrace = lateBy <= this.missedGraceMs;
              if (withinGrace || nextRule.missedPolicy === "run_once") {
                toCatchUp.push(nextRule);
              } else if (nextRule.schedule.type === "once") {
                nextRule = {
                  ...stripRuleOptional(nextRule, { nextRunAt: true }),
                  enabled: false,
                  status: "expired",
                  lastRunStatus: "expired",
                  updatedAt: this.now().toISOString(),
                };
              }
              if (nextRule.kind === "schedule" && nextRule.schedule.type !== "once" && nextRule.status === "active") {
                const futureMs = computeNextScheduleTime(nextRule.schedule, nowMs);
                nextRule = {
                  ...stripRuleOptional(nextRule, { nextRunAt: true }),
                  ...(futureMs !== null ? { nextRunAt: new Date(futureMs).toISOString() } : {}),
                  updatedAt: this.now().toISOString(),
                };
              }
            } else if (nextRule.nextRunAt === undefined) {
              nextRule = {
                ...nextRule,
                nextRunAt: new Date(scheduledAtMs).toISOString(),
              };
            }
          }
        }

        updated.push(nextRule);
      }
      return { rules: updated, result: updated };
    });

    await this.syncRules(reconciled);

    for (const rule of toCatchUp) {
      if (!this.isExecutionAllowed(gen)) break;
      await this.dispatchRule(rule, { manual: false, generation: gen });
    }
  }

  private scheduleNextTick(gen: number): void {
    this.clearTimer();
    if (this.stopped || this.generation !== gen || !this.host) return;
    const nowMs = this.now().getTime();
    let earliestMs = Infinity;
    for (const rule of this.rules) {
      if (!rule.enabled || rule.status !== "active") continue;
      if (rule.expiresAt) {
        const expMs = Date.parse(rule.expiresAt);
        if (!Number.isNaN(expMs) && expMs < earliestMs) {
          earliestMs = expMs;
        }
      }
      if (rule.kind === "schedule" && rule.nextRunAt) {
        const nextMs = Date.parse(rule.nextRunAt);
        if (!Number.isNaN(nextMs) && nextMs < earliestMs) {
          earliestMs = nextMs;
        }
      }
    }
    if (!Number.isFinite(earliestMs)) {
      return;
    }
    const rawDelay = Math.max(0, earliestMs - nowMs);
    const delayMs = Math.min(rawDelay, this.tickMaxSleepMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.onTick(gen);
    }, delayMs);
    const unrefFn: unknown = Reflect.get(this.timer, "unref");
    if (typeof unrefFn === "function") {
      Reflect.apply(unrefFn, this.timer, []);
    }
  }

  private async onTick(gen: number): Promise<void> {
    if (this.tickInFlight || this.stopped || this.generation !== gen) return;
    this.tickInFlight = true;
    try {
      if (!this.isExecutionAllowed(gen)) return;
      const nowMs = this.now().getTime();
      const dueRules: ScheduleRule[] = [];
      const expiredIds: Array<{ readonly id: string; readonly revision: number }> = [];

      for (const rule of this.rules) {
        if (!rule.enabled || rule.status !== "active") continue;
        if (rule.expiresAt && Date.parse(rule.expiresAt) <= nowMs) {
          expiredIds.push({ id: rule.id, revision: rule.revision });
          continue;
        }
        if (rule.kind === "schedule" && rule.nextRunAt) {
          const nextMs = Date.parse(rule.nextRunAt);
          if (!Number.isNaN(nextMs) && nextMs <= nowMs) {
            dueRules.push(rule);
          }
        }
      }

      for (const exp of expiredIds) {
        await this.markRuleExpired(exp.id, exp.revision);
      }

      for (const due of dueRules) {
        if (!this.isExecutionAllowed(gen)) break;
        const lateBy = due.nextRunAt ? nowMs - Date.parse(due.nextRunAt) : 0;
        const isMissed = lateBy > this.missedGraceMs;
        if (due.schedule.type !== "once") {
          const prevDueMs = due.nextRunAt ? Date.parse(due.nextRunAt) : nowMs;
          const nextMs =
            due.schedule.type === "cron"
              ? computeNextCronTime(
                  due.schedule.expression,
                  nowMs,
                  due.schedule.timezone,
                  !Number.isNaN(prevDueMs)
                    ? formatCronCalendarKey(prevDueMs, due.schedule.timezone)
                    : undefined,
                )
              : computeNextScheduleTime(due.schedule, nowMs);
          const updated = await this.store.mutateRules((current) => {
            const nextRules = current.map((r) =>
              r.id === due.id && r.revision === due.revision && r.kind === "schedule"
                ? {
                    ...stripRuleOptional(r, { nextRunAt: true }),
                    ...(nextMs !== null ? { nextRunAt: new Date(nextMs).toISOString() } : {}),
                    updatedAt: this.now().toISOString(),
                  }
                : r,
            );
            return { rules: nextRules, result: nextRules };
          });
          await this.syncRules(updated);
        }
        if (isMissed && due.missedPolicy === "skip") {
          if (due.schedule.type === "once") {
            await this.markRuleExpired(due.id, due.revision);
          }
          continue;
        }
        await this.dispatchRule(due, { manual: false, generation: gen });
      }
    } catch (error) {
      this.onError?.("scheduler:tick", error);
    } finally {
      this.tickInFlight = false;
      if (this.started && !this.stopped && this.generation === gen) {
        this.scheduleNextTick(gen);
      }
    }
  }

  private checkAndRecordBurst(ruleId: string, nowMs: number): boolean {
    const history = this.burstTimestampsByRule.get(ruleId) ?? [];
    const oneHourAgo = nowMs - 3_600_000;
    const pruned = history.filter((ts) => ts > oneHourAgo);
    const oneMinuteAgo = nowMs - 60_000;
    const inLastMinute = pruned.filter((ts) => ts > oneMinuteAgo).length;
    if (inLastMinute >= this.burstLimitPerMinute || pruned.length >= this.burstLimitPerHour) {
      this.burstTimestampsByRule.set(ruleId, pruned);
      return true;
    }
    pruned.push(nowMs);
    this.burstTimestampsByRule.set(ruleId, pruned);
    return false;
  }

  private async handleEventRuleMatch(
    rule: EventTriggerRule,
    envelope: MatchedEventEnvelope,
    groupKey: string | undefined,
    gen: number,
  ): Promise<void> {
    if (!this.isExecutionAllowed(gen)) return;
    const nowMs = this.now().getTime();

    if (rule.trigger.cooldownSeconds > 0) {
      const key = `${rule.id}\0${groupKey ?? "__default__"}`;
      const lastMs = this.cooldownByRuleGroup.get(key) ?? 0;
      if (nowMs - lastMs < rule.trigger.cooldownSeconds * 1_000) {
        await this.store.appendRunRecord({
          ts: this.now().toISOString(),
          deliveryId: crypto.randomUUID(),
          ruleId: rule.id,
          ruleName: rule.name,
          kind: rule.kind,
          action: rule.action,
          manual: false,
          status: "skipped_cooldown",
          ...(groupKey !== undefined ? { groupKey } : {}),
        });
        return;
      }
      this.cooldownByRuleGroup.set(key, nowMs);
    }

    if (this.checkAndRecordBurst(rule.id, nowMs)) {
      const updated = await this.store.mutateRules((current) => {
        const nextRules = current.map((r) =>
          r.id === rule.id
            ? {
                ...r,
                enabled: false,
                status: "circuit_broken" as const,
                lastRunStatus: "circuit_broken",
                lastError: `Rule exceeded burst threshold (${this.burstLimitPerMinute}/min or ${this.burstLimitPerHour}/hr) and was paused.`,
                updatedAt: this.now().toISOString(),
              }
            : r,
        );
        return { rules: nextRules, result: nextRules };
      });
      await this.syncRules(updated);
      await this.store.appendRunRecord({
        ts: this.now().toISOString(),
        deliveryId: crypto.randomUUID(),
        ruleId: rule.id,
        ruleName: rule.name,
        kind: rule.kind,
        action: rule.action,
        manual: false,
        status: "circuit_broken",
        ...(groupKey !== undefined ? { groupKey } : {}),
        reason: "Burst circuit breaker tripped.",
      });
      this.callbacks.notify?.({
        level: "warning",
        title: `Scheduler rule "${rule.name}" paused`,
        body: `Rule "${rule.id}" exceeded burst trigger limit and was automatically paused to prevent an infinite loop.`,
        metadata: { ruleId: rule.id, status: "circuit_broken" },
      });
      this.callbacks.emitPluginEvent?.("scheduler.rules_changed", {
        reason: "circuit_broken",
        ruleId: rule.id,
      });
      return;
    }

    await this.dispatchRule(rule, {
      manual: false,
      generation: gen,
      eventContext: envelope.serializedContext,
      ...(groupKey !== undefined ? { groupKey } : {}),
    });
  }

  private async markRuleExpired(ruleId: string, expectedRevision: number): Promise<void> {
    const updated = await this.store.mutateRules((current) => {
      const nextRules = current.map((r) =>
        r.id === ruleId && r.revision === expectedRevision
          ? {
              ...stripRuleOptional(r, { nextRunAt: true }),
              enabled: false,
              status: "expired" as const,
              updatedAt: this.now().toISOString(),
            }
          : r,
      );
      return { rules: nextRules, result: nextRules };
    });
    await this.syncRules(updated);
    this.callbacks.emitPluginEvent?.("scheduler.rules_changed", {
      reason: "expired",
      ruleId,
    });
  }

  private async dispatchRule(
    rule: SchedulerRule,
    ctx: {
      readonly manual: boolean;
      readonly generation: number;
      readonly eventContext?: string;
      readonly groupKey?: string;
    },
  ): Promise<SchedulerRunRecord> {
    const nowIso = this.now().toISOString();
    const deliveryId = crypto.randomUUID();
    const isOneShotRule =
      (rule.kind === "schedule" && rule.schedule.type === "once") ||
      (rule.kind === "event_trigger" && rule.trigger.oneShot);

    if (!ctx.manual && isOneShotRule) {
      let skipped = false;
      const updated = await this.store.mutateRules((current) => {
        const found = current.find((r) => r.id === rule.id);
        if (!found || found.revision !== rule.revision || !found.enabled || found.status !== "active") {
          skipped = true;
          return { rules: current, result: current };
        }
        if (found.inFlightDeliveryId !== undefined) {
          skipped = true;
          return { rules: current, result: current };
        }
        const nextRules = current.map((r) =>
          r.id === rule.id
            ? { ...r, inFlightDeliveryId: deliveryId, updatedAt: nowIso }
            : r,
        );
        return { rules: nextRules, result: nextRules };
      });
      if (skipped) {
        const skipRecord: SchedulerRunRecord = {
          ts: nowIso,
          deliveryId,
          ruleId: rule.id,
          ruleName: rule.name,
          kind: rule.kind,
          action: rule.action,
          manual: false,
          status: "skipped_in_flight",
          ...(ctx.groupKey !== undefined ? { groupKey: ctx.groupKey } : {}),
        };
        await this.store.appendRunRecord(skipRecord);
        return skipRecord;
      }
      await this.syncRules(updated);
    }

    if (!ctx.manual && rule.maxRuns !== undefined) {
      const activeInFlight = this.inFlightCountByRule.get(rule.id) ?? 0;
      if (rule.runCount + activeInFlight >= rule.maxRuns) {
        const skipRecord: SchedulerRunRecord = {
          ts: nowIso,
          deliveryId,
          ruleId: rule.id,
          ruleName: rule.name,
          kind: rule.kind,
          action: rule.action,
          manual: false,
          status: "skipped_in_flight",
          ...(ctx.groupKey !== undefined ? { groupKey: ctx.groupKey } : {}),
          reason: "Rule maxRuns quota already occupied by in-flight deliveries.",
        };
        await this.store.appendRunRecord(skipRecord);
        return skipRecord;
      }
    }

    if (rule.action === "notify_only") {
      if (!ctx.manual) {
        await this.finalizeCommittedDelivery(rule.id, rule.revision, deliveryId, false);
      }
      this.callbacks.notify?.({
        level: "info",
        title: rule.notifyTitle ?? `Scheduled reminder: ${rule.name}`,
        body: rule.prompt,
        metadata: {
          ruleId: rule.id,
          deliveryId,
          kind: rule.kind,
          manual: ctx.manual,
        },
      });
      const record: SchedulerRunRecord = {
        ts: nowIso,
        deliveryId,
        ruleId: rule.id,
        ruleName: rule.name,
        kind: rule.kind,
        action: rule.action,
        manual: ctx.manual,
        status: "notified",
        ...(ctx.groupKey !== undefined ? { groupKey: ctx.groupKey } : {}),
      };
      await this.store.appendRunRecord(record);
      this.callbacks.emitPluginEvent?.("scheduler.rule_fired", {
        ruleId: rule.id,
        deliveryId,
        action: rule.action,
        status: record.status,
        manual: ctx.manual,
      });
      return record;
    }

    if (!this.host || this.stopped || this.generation !== ctx.generation) {
      if (!ctx.manual && isOneShotRule) {
        await this.clearInFlightDelivery(rule.id, rule.revision, deliveryId, "cancelled");
      }
      throw new Error("SessionHost is no longer active for trigger delivery.");
    }

    const coalesceKey =
      rule.kind === "event_trigger" ? rule.trigger.coalesceKey : `schedule:${rule.id}`;

    if (!ctx.manual) {
      this.inFlightCountByRule.set(rule.id, (this.inFlightCountByRule.get(rule.id) ?? 0) + 1);
    }

    try {
      const receipt = await this.host.enqueueTrigger({
        deliveryId,
        ruleId: rule.id,
        ruleName: rule.name,
        kind: rule.kind,
        prompt: rule.prompt,
        triggeredAt: nowIso,
        ...(ctx.eventContext !== undefined ? { eventContext: ctx.eventContext } : {}),
        deliveryMode: ctx.manual ? "wake_alone" : rule.deliveryMode,
        ...(coalesceKey !== undefined ? { coalesceKey } : {}),
        ...(ctx.groupKey !== undefined ? { groupKey: ctx.groupKey } : {}),
        ...(rule.disableFullAccess ? { disableFullAccess: true } : {}),
        ...(rule.turnPolicy ? { turnPolicy: rule.turnPolicy } : {}),
        correlationMeta: {
          schedulerRuleId: rule.id,
          schedulerDeliveryId: deliveryId,
          schedulerManual: ctx.manual,
        },
        ...(ctx.manual
          ? {}
          : {
              shouldCommit: () =>
                this.isDeliveryStillValid(rule.id, rule.revision, ctx.generation),
            }),
        onSettled: (settlement) => {
          void this.handleTriggerSettlement(rule, ctx.manual, settlement, ctx.groupKey);
        },
      });

      const statusMap: Record<typeof receipt.disposition, SchedulerRunRecord["status"]> = {
        queued_wake: "queued_wake",
        buffered_for_coalesce: "buffered",
        coalesced_into_existing: "coalesced",
        dropped_queue_full: "dropped",
      };
      const record: SchedulerRunRecord = {
        ts: nowIso,
        deliveryId: receipt.deliveryId,
        ruleId: rule.id,
        ruleName: rule.name,
        kind: rule.kind,
        action: rule.action,
        manual: ctx.manual,
        status: statusMap[receipt.disposition],
        ...(receipt.turnId !== undefined ? { turnId: receipt.turnId } : {}),
        ...(ctx.groupKey !== undefined ? { groupKey: ctx.groupKey } : {}),
      };
      await this.store.appendRunRecord(record);
      this.callbacks.emitPluginEvent?.("scheduler.rule_fired", {
        ruleId: rule.id,
        deliveryId: receipt.deliveryId,
        action: rule.action,
        status: record.status,
        manual: ctx.manual,
        ...(receipt.turnId !== undefined ? { turnId: receipt.turnId } : {}),
      });
      return record;
    } catch (error) {
      if (!ctx.manual) {
        const remaining = (this.inFlightCountByRule.get(rule.id) ?? 1) - 1;
        if (remaining <= 0) this.inFlightCountByRule.delete(rule.id);
        else this.inFlightCountByRule.set(rule.id, remaining);
      }
      const reason = error instanceof Error ? error.message : String(error);
      if (!ctx.manual && isOneShotRule) {
        await this.clearInFlightDelivery(rule.id, rule.revision, deliveryId, "failed", reason);
      }
      const failRecord: SchedulerRunRecord = {
        ts: nowIso,
        deliveryId,
        ruleId: rule.id,
        ruleName: rule.name,
        kind: rule.kind,
        action: rule.action,
        manual: ctx.manual,
        status: "failed",
        ...(ctx.groupKey !== undefined ? { groupKey: ctx.groupKey } : {}),
        reason,
      };
      await this.store.appendRunRecord(failRecord);
      return failRecord;
    }
  }

  private async handleTriggerSettlement(
    rule: SchedulerRule,
    manual: boolean,
    settlement: TriggerDeliverySettlement,
    groupKey?: string,
  ): Promise<void> {
    if (!manual) {
      const remaining = (this.inFlightCountByRule.get(rule.id) ?? 1) - 1;
      if (remaining <= 0) this.inFlightCountByRule.delete(rule.id);
      else this.inFlightCountByRule.set(rule.id, remaining);
    }
    try {
      await this.store.appendRunRecord({
        ts: this.now().toISOString(),
        deliveryId: settlement.deliveryId,
        ruleId: rule.id,
        ruleName: rule.name,
        kind: rule.kind,
        action: rule.action,
        manual,
        status: settlement.status,
        ...(settlement.turnId !== undefined ? { turnId: settlement.turnId } : {}),
        ...(groupKey !== undefined ? { groupKey } : {}),
        ...(settlement.reason !== undefined ? { reason: settlement.reason } : {}),
      });

      if (manual) return;

      if (settlement.status === "committed") {
        await this.finalizeCommittedDelivery(rule.id, rule.revision, settlement.deliveryId, false);
      } else {
        await this.clearInFlightDelivery(
          rule.id,
          rule.revision,
          settlement.deliveryId,
          settlement.status,
          settlement.reason,
        );
      }
    } catch (error) {
      this.onError?.("scheduler:settlement", error);
    }
  }

  private async finalizeCommittedDelivery(
    ruleId: string,
    expectedRevision: number,
    deliveryId: string,
    manual: boolean,
  ): Promise<void> {
    if (manual) return;
    const nowIso = this.now().toISOString();
    let matched = false;
    const updated = await this.store.mutateRules((current) => {
      const nextRules = current.map((r) => {
        if (r.id !== ruleId || r.revision !== expectedRevision) return r;
        matched = true;
        const nextCount = r.runCount + 1;
        const isOneShot =
          (r.kind === "schedule" && r.schedule.type === "once") ||
          (r.kind === "event_trigger" && r.trigger.oneShot);
        const reachedMax = r.maxRuns !== undefined && nextCount >= r.maxRuns;
        const completed = isOneShot || reachedMax;
        const cleaned = stripRuleOptional(r, {
          lastError: true,
          inFlightDeliveryId: r.inFlightDeliveryId === deliveryId,
          nextRunAt: completed,
        });
        return {
          ...cleaned,
          runCount: nextCount,
          lastTriggeredAt: nowIso,
          lastRunStatus: "committed",
          status: completed ? ("completed" as const) : r.status,
          enabled: completed ? false : r.enabled,
          updatedAt: nowIso,
        };
      });
      return { rules: nextRules, result: nextRules };
    });
    if (!matched) return;
    await this.syncRules(updated);
    this.callbacks.emitPluginEvent?.("scheduler.rules_changed", {
      reason: "committed",
      ruleId,
    });
  }

  private async clearInFlightDelivery(
    ruleId: string,
    expectedRevision: number,
    deliveryId: string,
    status: string,
    reason?: string,
  ): Promise<void> {
    const nowIso = this.now().toISOString();
    let matched = false;
    const updated = await this.store.mutateRules((current) => {
      const nextRules = current.map((r) => {
        if (r.id !== ruleId || r.revision !== expectedRevision) return r;
        matched = true;
        const cleaned = stripRuleOptional(r, {
          inFlightDeliveryId: r.inFlightDeliveryId === deliveryId,
        });
        return {
          ...cleaned,
          lastRunStatus: status,
          ...(reason !== undefined ? { lastError: reason } : {}),
          updatedAt: nowIso,
        };
      });
      return { rules: nextRules, result: nextRules };
    });
    if (!matched) return;
    await this.syncRules(updated);
  }
}
