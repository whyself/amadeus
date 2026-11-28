import crypto from "node:crypto";
import type { HostEvent, JsonObject, JsonValue, RegisteredPluginEventMeta } from "../../host/types.ts";
import {
  DEFAULT_MAX_EVENT_CONTEXT_CHARS,
  DEFAULT_MAX_FILTERS_PER_RULE,
  SCHEDULER_PLUGIN_NAME,
} from "./types.ts";
import type {
  EventTriggerSpec,
  FilterOperator,
  MatchedEventEnvelope,
  SystemEventCatalogEntry,
  TriggerFilterCondition,
} from "./types.ts";

const FORBIDDEN_PATH_SEGMENTS = new Set<string>(["__proto__", "constructor", "prototype"]);
const ALLOWED_HOST_EVENTS = new Set<string>(["plugin_changed"]);
const MAX_PATH_DEPTH = 8;
const MAX_PATH_LENGTH = 128;
const MAX_GROUP_KEY_LENGTH = 96;

const VALID_OPERATORS = new Set<FilterOperator>([
  "equals",
  "not_equals",
  "in",
  "exists",
  "starts_with",
  "contains",
]);

export const BUILTIN_SYSTEM_EVENT_CATALOG: readonly SystemEventCatalogEntry[] = Object.freeze([
  Object.freeze({
    eventSource: "notification",
    topic: "notification",
    description: "Host or plugin user-facing notification broadcast.",
    payloadSchema: {
      type: "object",
      properties: {
        notification: {
          type: "object",
          properties: {
            source: { type: "string" },
            level: { type: "string", enum: ["info", "warning", "action_required"] },
            title: { type: "string" },
            body: { type: "string" },
          },
          required: ["source", "level", "title", "body"],
        },
      },
    },
    subscribable: true,
  }),
  Object.freeze({
    eventSource: "host_event",
    topic: "plugin_changed",
    description: "Plugin loaded, unloaded, enabled, or disabled on SessionHost.",
    payloadSchema: {
      type: "object",
      properties: {
        pluginName: { type: "string" },
        action: { type: "string", enum: ["loaded", "unloaded", "enabled", "disabled"] },
      },
      required: ["pluginName", "action"],
    },
    subscribable: true,
  }),
]);

export function validateDotPath(rawPath: string, label: string): readonly string[] {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PATH_LENGTH) {
    throw new Error(`Invalid ${label} path "${rawPath}".`);
  }
  const segments = trimmed.split(".");
  if (segments.length > MAX_PATH_DEPTH) {
    throw new Error(`${label} path "${rawPath}" exceeds max depth (${MAX_PATH_DEPTH}).`);
  }
  for (const seg of segments) {
    if (seg.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(seg) || !/^[A-Za-z0-9_-]+$/.test(seg)) {
      throw new Error(`Invalid segment "${seg}" in ${label} path "${rawPath}".`);
    }
  }
  return segments;
}

function extractSchemaProperties(schema: unknown): Record<string, unknown> | undefined {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return undefined;
  }
  const props = (schema as Record<string, unknown>)["properties"];
  if (typeof props !== "object" || props === null || Array.isArray(props)) {
    return undefined;
  }
  return props as Record<string, unknown>;
}

export function validateTriggerSpec(
  spec: EventTriggerSpec,
  registeredEvents?: readonly RegisteredPluginEventMeta[],
  options?: { readonly requireDeclaredTopic?: boolean },
): void {
  let matchedPluginEvent: RegisteredPluginEventMeta | undefined;
  if (spec.eventSource === "plugin_event") {
    if (!spec.source || spec.source.trim().length === 0) {
      throw new Error("plugin_event trigger requires non-empty source.");
    }
    if (!spec.topic || spec.topic.trim().length === 0) {
      throw new Error("plugin_event trigger requires non-empty topic.");
    }
    if (spec.source.trim() === SCHEDULER_PLUGIN_NAME || spec.topic.startsWith("scheduler.")) {
      throw new Error("Subscribing to scheduler internal events is forbidden.");
    }
    if (registeredEvents) {
      const matched = registeredEvents.find(
        (ev) => ev.source === spec.source && ev.topic === spec.topic,
      );
      if (options?.requireDeclaredTopic) {
        if (!matched) {
          throw new Error(
            `Event "${spec.source}:${spec.topic}" is not declared in the active plugin event catalog. Call scheduler_list_events first.`,
          );
        }
        if (!matched.subscribable) {
          throw new Error(`Event "${spec.source}:${spec.topic}" is marked non-subscribable.`);
        }
      }
      if (matched) {
        matchedPluginEvent = matched;
      }
    }
  } else if (spec.eventSource === "notification") {
    if (spec.source === SCHEDULER_PLUGIN_NAME) {
      throw new Error("Subscribing to scheduler notifications is forbidden.");
    }
    if (
      spec.level !== undefined &&
      spec.level !== "info" &&
      spec.level !== "warning" &&
      spec.level !== "action_required"
    ) {
      throw new Error(`Invalid notification level "${String(spec.level)}".`);
    }
  } else if (spec.eventSource === "host_event") {
    if (!spec.hostEventType || !ALLOWED_HOST_EVENTS.has(spec.hostEventType)) {
      throw new Error(
        `Host event "${String(spec.hostEventType)}" is not allowed for event triggers.`,
      );
    }
  } else {
    throw new Error(`Unsupported eventSource "${String(spec.eventSource)}".`);
  }

  const schemaProps = extractSchemaProperties(matchedPluginEvent?.payloadSchema);
  const assertSchemaPath = (segments: readonly string[], rawPath: string): void => {
    if (!schemaProps || !matchedPluginEvent) return;
    const availableTopFields = Object.keys(schemaProps);
    const formatAvailable = (fields: readonly string[]): string =>
      fields.length > 0 ? ` Available fields: ${fields.join(", ")}.` : " No payload fields are declared.";

    let normalized = segments;
    if (
      segments[0] === "payload" &&
      !Object.prototype.hasOwnProperty.call(schemaProps, "payload")
    ) {
      if (segments.length < 2) {
        throw new Error(
          `Path "${rawPath}" must reference a specific payload field for event "${matchedPluginEvent.source}:${matchedPluginEvent.topic}".${formatAvailable(availableTopFields)}`,
        );
      }
      normalized = segments.slice(1);
    }

    if (
      segments.length === 1 &&
      (segments[0] === "source" || segments[0] === "topic") &&
      !Object.prototype.hasOwnProperty.call(schemaProps, segments[0])
    ) {
      throw new Error(
        `Path "${rawPath}" references top-level event metadata "${segments[0]}", which is already matched by the trigger's top-level "${segments[0]}" parameter; filter paths target payload fields directly for event "${matchedPluginEvent.source}:${matchedPluginEvent.topic}".${formatAvailable(availableTopFields)}`,
      );
    }

    let currentProps: Record<string, unknown> | undefined = schemaProps;
    for (let idx = 0; idx < normalized.length; idx++) {
      const seg = normalized[idx]!;
      if (!currentProps) break;
      if (!Object.prototype.hasOwnProperty.call(currentProps, seg)) {
        const currentAvailable = Object.keys(currentProps);
        const parentPrefix = idx === 0 ? "" : ` under "${normalized.slice(0, idx).join(".")}"`;
        throw new Error(
          `Path "${rawPath}" references undeclared payload field "${seg}"${parentPrefix} for event "${matchedPluginEvent.source}:${matchedPluginEvent.topic}".${formatAvailable(currentAvailable)}`,
        );
      }
      currentProps = extractSchemaProperties(currentProps[seg]);
    }
  };

  if (spec.filters) {
    if (spec.filters.length > DEFAULT_MAX_FILTERS_PER_RULE) {
      throw new Error(`Too many filters (max ${DEFAULT_MAX_FILTERS_PER_RULE}).`);
    }
    for (const cond of spec.filters) {
      const segs = validateDotPath(cond.path, "filter");
      assertSchemaPath(segs, cond.path);
      if (!VALID_OPERATORS.has(cond.op)) {
        throw new Error(`Unsupported filter operator "${String(cond.op)}".`);
      }
      if (cond.op === "in" && !Array.isArray(cond.value)) {
        throw new Error(`Filter operator "in" requires an array value for "${cond.path}".`);
      }
      if ((cond.op === "starts_with" || cond.op === "contains") && typeof cond.value !== "string") {
        throw new Error(`Filter operator "${cond.op}" requires a string value for "${cond.path}".`);
      }
    }
  }

  if (spec.groupByPath !== undefined) {
    const groupSegs = validateDotPath(spec.groupByPath, "groupByPath");
    assertSchemaPath(groupSegs, spec.groupByPath);
  }

  if (!Number.isFinite(spec.cooldownSeconds) || spec.cooldownSeconds < 0) {
    throw new Error("cooldownSeconds must be a non-negative number.");
  }
}

export function extractDotPathValue(root: JsonObject, rawPath: string): JsonValue | undefined {
  const segments = validateDotPath(rawPath, "path");
  let current: JsonValue | undefined = root;
  for (const seg of segments) {
    if (current === null || current === undefined || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    const rec = current as Record<string, JsonValue>;
    if (!Object.prototype.hasOwnProperty.call(rec, seg)) {
      return undefined;
    }
    current = rec[seg];
  }
  return current;
}

function extractEnvelopePathValue(
  envelope: MatchedEventEnvelope,
  rawPath: string,
): JsonValue | undefined {
  if (envelope.eventSource !== "plugin_event") {
    return extractDotPathValue(envelope.rootObject, rawPath);
  }
  const segments = validateDotPath(rawPath, "path");
  const root = envelope.rootObject;
  if (
    segments[0] === "payload" &&
    segments.length >= 2 &&
    !Object.prototype.hasOwnProperty.call(root, "payload")
  ) {
    return extractDotPathValue(root, segments.slice(1).join("."));
  }
  const direct = extractDotPathValue(root, rawPath);
  if (direct !== undefined) {
    return direct;
  }
  if (segments.length === 1 && !Object.prototype.hasOwnProperty.call(root, segments[0]!)) {
    if (segments[0] === "source" && envelope.source !== undefined) {
      return envelope.source;
    }
    if (segments[0] === "topic" && envelope.topic !== undefined) {
      return envelope.topic;
    }
  }
  return undefined;
}

function evaluateCondition(envelope: MatchedEventEnvelope, cond: TriggerFilterCondition): boolean {
  const actual = extractEnvelopePathValue(envelope, cond.path);
  switch (cond.op) {
    case "exists": {
      const expectedExists = cond.value === undefined ? true : Boolean(cond.value);
      return (actual !== undefined && actual !== null) === expectedExists;
    }
    case "equals":
      return actual === cond.value;
    case "not_equals":
      return actual !== undefined && actual !== cond.value;
    case "in":
      return Array.isArray(cond.value) && cond.value.some((candidate) => candidate === actual);
    case "starts_with":
      return typeof actual === "string" && typeof cond.value === "string" && actual.startsWith(cond.value);
    case "contains":
      if (typeof actual === "string" && typeof cond.value === "string") {
        return actual.includes(cond.value);
      }
      if (Array.isArray(actual) && typeof cond.value === "string") {
        return actual.some((item) => item === cond.value);
      }
      return false;
  }
}

export function normalizeGroupKey(raw: JsonValue | undefined): string {
  if (raw === undefined || raw === null) {
    return "__default__";
  }
  let text: string;
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
    text = String(raw);
  } else {
    text = JSON.stringify(raw);
  }
  const cleaned = text.replace(/[\r\n\t\0]/g, " ").trim();
  if (cleaned.length === 0) return "__default__";
  if (cleaned.length <= MAX_GROUP_KEY_LENGTH) return cleaned;
  const digest = crypto.createHash("sha256").update(cleaned).digest("hex").slice(0, 16);
  return `${cleaned.slice(0, MAX_GROUP_KEY_LENGTH - 17)}#${digest}`;
}

function sliceUtf8Bytes(raw: string, maxBytes: number): string {
  const buf = Buffer.from(raw, "utf8");
  if (buf.length <= maxBytes) return raw;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function sanitizeEventContextText(raw: string): string {
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      continue;
    }
    cleaned += raw[i];
  }
  if (Buffer.byteLength(cleaned, "utf8") <= DEFAULT_MAX_EVENT_CONTEXT_CHARS) {
    return cleaned;
  }
  const preview = sliceUtf8Bytes(cleaned, Math.max(256, DEFAULT_MAX_EVENT_CONTEXT_CHARS - 96));
  return JSON.stringify({ truncated: true, preview });
}

export function toMatchedEventEnvelope(event: HostEvent): MatchedEventEnvelope | null {
  if (event.type === "plugin_event") {
    if (event.source === SCHEDULER_PLUGIN_NAME || event.topic.startsWith("scheduler.")) {
      return null;
    }
    const payload: JsonObject = event.payload ?? {};
    const contextObject: JsonObject = {
      source: event.source,
      topic: event.topic,
      payload,
    };
    return {
      eventSource: "plugin_event",
      source: event.source,
      topic: event.topic,
      rootObject: payload,
      serializedContext: sanitizeEventContextText(JSON.stringify(contextObject)),
    };
  }

  if (event.type === "notification") {
    if (event.notification.source === SCHEDULER_PLUGIN_NAME) {
      return null;
    }
    const notifObj: JsonObject = {
      source: event.notification.source,
      level: event.notification.level,
      title: event.notification.title,
      body: event.notification.body,
      ...(event.notification.metadata !== undefined
        ? { metadata: event.notification.metadata }
        : {}),
    };
    const rootObject: JsonObject = {
      notification: notifObj,
    };
    return {
      eventSource: "notification",
      source: event.notification.source,
      level: event.notification.level,
      rootObject,
      serializedContext: sanitizeEventContextText(JSON.stringify(rootObject)),
    };
  }

  if (event.type === "plugin_changed") {
    const rootObject: JsonObject = {
      type: event.type,
      pluginName: event.pluginName,
      action: event.action,
    };
    return {
      eventSource: "host_event",
      hostEventType: event.type,
      rootObject,
      serializedContext: sanitizeEventContextText(JSON.stringify(rootObject)),
    };
  }

  return null;
}

export function matchesEventTrigger(
  spec: EventTriggerSpec,
  envelope: MatchedEventEnvelope,
  declaredEvents?: readonly RegisteredPluginEventMeta[],
): { readonly matched: boolean; readonly groupKey?: string } {
  if (spec.eventSource !== envelope.eventSource) {
    return { matched: false };
  }

  if (spec.eventSource === "plugin_event") {
    if (spec.source !== envelope.source || spec.topic !== envelope.topic) {
      return { matched: false };
    }
    if (declaredEvents) {
      const schema = declaredEvents.find(
        (ev) => ev.source === envelope.source && ev.topic === envelope.topic,
      );
      if (!schema || !schema.subscribable) {
        return { matched: false };
      }
    }
  } else if (spec.eventSource === "notification") {
    if (spec.source !== undefined && spec.source !== envelope.source) {
      return { matched: false };
    }
    if (spec.level !== undefined && spec.level !== envelope.level) {
      return { matched: false };
    }
  } else if (spec.eventSource === "host_event") {
    if (spec.hostEventType !== envelope.hostEventType) {
      return { matched: false };
    }
  }

  if (spec.filters) {
    for (const cond of spec.filters) {
      if (!evaluateCondition(envelope, cond)) {
        return { matched: false };
      }
    }
  }

  const groupKey =
    spec.groupByPath !== undefined
      ? normalizeGroupKey(extractEnvelopePathValue(envelope, spec.groupByPath))
      : undefined;
  return { matched: true, ...(groupKey !== undefined ? { groupKey } : {}) };
}
