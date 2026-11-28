import type { JsonSchemaObject } from "../../core/types.ts";
import type {
  JsonObject,
  RegisteredPluginEventMeta,
  TriggerDeliveryMode,
  TriggerSettlementStatus,
  TurnTightenPolicy,
} from "../../host/types.ts";

export const SCHEDULER_PLUGIN_NAME = "scheduler";
export const SCHEDULER_LIST_EVENTS_TOOL_NAME = "scheduler_list_events";
export const SCHEDULER_LIST_TOOL_NAME = "scheduler_list";
export const SCHEDULER_CREATE_SCHEDULE_TOOL_NAME = "scheduler_create_schedule";
export const SCHEDULER_CREATE_TRIGGER_TOOL_NAME = "scheduler_create_trigger";
export const SCHEDULER_UPDATE_TOOL_NAME = "scheduler_update";
export const SCHEDULER_DELETE_TOOL_NAME = "scheduler_delete";

export const SCHEDULER_RULES_CHANGED_TOPIC = "scheduler.rules_changed";
export const SCHEDULER_RULE_FIRED_TOPIC = "scheduler.rule_fired";

export const DEFAULT_MAX_ACTIVE_RULES = 50;
export const DEFAULT_MIN_SCHEDULE_INTERVAL_MS = 60_000;
export const DEFAULT_MAX_RULE_PROMPT_CHARS = 4_000;
export const DEFAULT_MAX_FILTERS_PER_RULE = 16;
export const DEFAULT_MAX_EVENT_CONTEXT_CHARS = 4_096;
export const DEFAULT_MISSED_GRACE_MS = 5 * 60 * 1_000;
export const DEFAULT_TICK_MAX_SLEEP_MS = 30_000;
export const DEFAULT_BURST_LIMIT_PER_MINUTE = 10;
export const DEFAULT_BURST_LIMIT_PER_HOUR = 60;
export const DEFAULT_SCHEDULER_LOCK_TIMEOUT_MS = 5_000;
export const DEFAULT_SCHEDULER_LOCK_POLL_MS = 25;
export const DEFAULT_MAX_EXPIRATION_HORIZON_MS = 10 * 365 * 24 * 60 * 60 * 1_000;

export type SchedulerRuleKind = "schedule" | "event_trigger";
export type SchedulerRuleAction = "wake_agent" | "notify_only";
export type SchedulerRuleStatus = "active" | "paused" | "completed" | "expired" | "circuit_broken";
export type ScheduleMissedPolicy = "skip" | "run_once";
export type TriggerEventSourceKind = "plugin_event" | "notification" | "host_event";

export type ScheduleSpec =
  | {
      readonly type: "once";
      readonly runAt: string;
    }
  | {
      readonly type: "interval";
      readonly everyMs: number;
      readonly anchorAt: string;
    }
  | {
      readonly type: "cron";
      readonly expression: string;
      readonly timezone?: string;
    };

export type FilterOperator =
  | "equals"
  | "not_equals"
  | "in"
  | "exists"
  | "starts_with"
  | "contains";

export type FilterScalarValue = string | number | boolean | null;

export interface TriggerFilterCondition {
  readonly path: string;
  readonly op: FilterOperator;
  readonly value?: FilterScalarValue | readonly FilterScalarValue[];
}

export interface EventTriggerSpec {
  readonly eventSource: TriggerEventSourceKind;
  readonly source?: string;
  readonly topic?: string;
  readonly level?: "info" | "warning" | "action_required";
  readonly hostEventType?: "plugin_changed";
  readonly filters?: readonly TriggerFilterCondition[];
  readonly oneShot: boolean;
  readonly groupByPath?: string;
  readonly coalesceKey?: string;
  readonly cooldownSeconds: number;
}

export interface SchedulerRuleBase {
  readonly id: string;
  readonly revision: number;
  readonly name: string;
  readonly kind: SchedulerRuleKind;
  readonly enabled: boolean;
  readonly status: SchedulerRuleStatus;
  readonly action: SchedulerRuleAction;
  readonly prompt: string;
  readonly notifyTitle?: string;
  readonly deliveryMode: TriggerDeliveryMode;
  readonly disableFullAccess?: boolean;
  readonly turnPolicy?: TurnTightenPolicy;
  readonly maxRuns?: number;
  readonly runCount: number;
  readonly expiresAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastTriggeredAt?: string;
  readonly lastRunStatus?: string;
  readonly lastError?: string;
  readonly inFlightDeliveryId?: string;
  readonly lastCommittedDeliveryId?: string;
  readonly nextRunAt?: string;
}

export interface ScheduleRule extends SchedulerRuleBase {
  readonly kind: "schedule";
  readonly schedule: ScheduleSpec;
  readonly missedPolicy: ScheduleMissedPolicy;
}

export interface EventTriggerRule extends SchedulerRuleBase {
  readonly kind: "event_trigger";
  readonly trigger: EventTriggerSpec;
}

export type SchedulerRule = ScheduleRule | EventTriggerRule;

export interface SchedulerRuleView {
  readonly rule: SchedulerRule;
  readonly sourceAvailable: boolean;
}

export interface SchedulerRunRecord {
  readonly ts: string;
  readonly deliveryId: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly kind: SchedulerRuleKind;
  readonly action: SchedulerRuleAction;
  readonly manual: boolean;
  readonly status:
    | "matched"
    | "queued_wake"
    | "buffered"
    | "coalesced"
    | "notified"
    | "committed"
    | "replaced"
    | "expired"
    | "dropped"
    | "skipped_cooldown"
    | "skipped_in_flight"
    | "circuit_broken"
    | "failed"
    | "cancelled";
  readonly turnId?: string;
  readonly groupKey?: string;
  readonly reason?: string;
}

export interface SystemEventCatalogEntry {
  readonly eventSource: "notification" | "host_event";
  readonly topic: string;
  readonly description: string;
  readonly payloadSchema: JsonSchemaObject;
  readonly subscribable: true;
}

export interface SchedulerEventCatalogSnapshot {
  readonly pluginEvents: readonly RegisteredPluginEventMeta[];
  readonly systemEvents: readonly SystemEventCatalogEntry[];
}

export interface CreateScheduleInput {
  readonly name: string;
  readonly schedule:
    | { readonly type: "once"; readonly runAt?: string; readonly delaySeconds?: number }
    | { readonly type: "interval"; readonly everyMs: number; readonly anchorAt?: string }
    | { readonly type: "cron"; readonly expression: string; readonly timezone?: string };
  readonly action?: SchedulerRuleAction;
  readonly prompt: string;
  readonly notifyTitle?: string;
  readonly deliveryMode?: TriggerDeliveryMode;
  readonly missedPolicy?: ScheduleMissedPolicy;
  readonly maxRuns?: number;
  readonly expiresAt?: string;
  readonly ttlSeconds?: number;
  readonly disableFullAccess?: boolean;
  readonly enabled?: boolean;
}

export interface CreateTriggerInput {
  readonly name: string;
  readonly eventSource: TriggerEventSourceKind;
  readonly source?: string;
  readonly topic?: string;
  readonly level?: "info" | "warning" | "action_required";
  readonly hostEventType?: "plugin_changed";
  readonly filters?: readonly TriggerFilterCondition[];
  readonly oneShot?: boolean;
  readonly groupByPath?: string;
  readonly coalesceKey?: string;
  readonly cooldownSeconds?: number;
  readonly action?: SchedulerRuleAction;
  readonly prompt: string;
  readonly notifyTitle?: string;
  readonly deliveryMode?: TriggerDeliveryMode;
  readonly maxRuns?: number;
  readonly expiresAt?: string;
  readonly ttlSeconds?: number;
  readonly disableFullAccess?: boolean;
  readonly enabled?: boolean;
}

export interface UpdateRulePatch {
  readonly expectedRevision?: number;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly prompt?: string;
  readonly notifyTitle?: string;
  readonly deliveryMode?: TriggerDeliveryMode;
  readonly disableFullAccess?: boolean;
  readonly maxRuns?: number | null;
  readonly expiresAt?: string | null;
  readonly ttlSeconds?: number;
  readonly missedPolicy?: ScheduleMissedPolicy;
  readonly schedule?: CreateScheduleInput["schedule"];
  readonly filters?: readonly TriggerFilterCondition[];
  readonly oneShot?: boolean;
  readonly groupByPath?: string | null;
  readonly coalesceKey?: string | null;
  readonly cooldownSeconds?: number;
}

export interface SchedulerPluginOptions {
  readonly dataDir?: string;
  readonly sessionId?: string;
  readonly maxActiveRules?: number;
  readonly minScheduleIntervalMs?: number;
  readonly missedGraceMs?: number;
  readonly burstLimitPerMinute?: number;
  readonly burstLimitPerHour?: number;
  readonly defaultDisableFullAccess?: boolean;
  readonly tickMaxSleepMs?: number;
  readonly lockTimeoutMs?: number;
  readonly now?: () => Date;
  readonly onError?: (source: string, error: unknown) => void;
}

export interface SchedulerHandle {
  listEvents(): SchedulerEventCatalogSnapshot;
  listRules(filter?: {
    readonly kind?: SchedulerRuleKind;
    readonly enabled?: boolean;
    readonly status?: SchedulerRuleStatus;
  }): Promise<readonly SchedulerRuleView[]>;
  getRule(ruleId: string): Promise<SchedulerRuleView | null>;
  listRunHistory(options?: {
    readonly ruleId?: string;
    readonly limit?: number;
  }): Promise<readonly SchedulerRunRecord[]>;
  setEnabled(ruleId: string, enabled: boolean): Promise<SchedulerRule>;
  updateRule(ruleId: string, patch: UpdateRulePatch): Promise<SchedulerRule>;
  deleteRule(ruleId: string): Promise<boolean>;
  triggerNow(ruleId: string): Promise<SchedulerRunRecord>;
  reloadFromDisk(): Promise<readonly SchedulerRuleView[]>;
}

export interface SchedulerRuleStoreFile {
  readonly version: 1;
  readonly sessionId?: string;
  readonly rules: readonly SchedulerRule[];
}

export interface MatchedEventEnvelope {
  readonly eventSource: TriggerEventSourceKind;
  readonly source?: string;
  readonly topic?: string;
  readonly level?: "info" | "warning" | "action_required";
  readonly hostEventType?: string;
  readonly rootObject: JsonObject;
  readonly serializedContext: string;
}

export interface TriggerSettlementCallbackInfo {
  readonly deliveryId: string;
  readonly status: TriggerSettlementStatus;
  readonly turnId?: string;
  readonly reason?: string;
}
