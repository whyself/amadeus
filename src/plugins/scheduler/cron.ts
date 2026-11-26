import { DEFAULT_MIN_SCHEDULE_INTERVAL_MS } from "./types.ts";
import type { ScheduleSpec } from "./types.ts";

export interface ParsedCronField {
  readonly values: ReadonlySet<number>;
  readonly wildcard: boolean;
}

export interface ParsedCronExpression {
  readonly minute: ParsedCronField;
  readonly hour: ParsedCronField;
  readonly dayOfMonth: ParsedCronField;
  readonly month: ParsedCronField;
  readonly dayOfWeek: ParsedCronField;
  readonly raw: string;
}

interface ZonedCalendarParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly dayOfWeek: number;
}

const MAX_CRON_SEARCH_MINUTES = 366 * 24 * 60 * 4;

function parseCronField(raw: string, min: number, max: number, normalizeDow: boolean): ParsedCronField {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Cron field must not be empty.");
  }
  const wildcard = trimmed === "*";
  const values = new Set<number>();

  for (const part of trimmed.split(",")) {
    const seg = part.trim();
    if (seg.length === 0) {
      throw new Error(`Invalid cron segment "${raw}".`);
    }
    const stepParts = seg.split("/");
    if (stepParts.length > 2) {
      throw new Error(`Invalid cron step "${seg}".`);
    }
    const rangeExpr = stepParts[0]!;
    const step = stepParts.length === 2 ? Number(stepParts[1]) : 1;
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`Invalid cron step "${seg}".`);
    }

    let start: number;
    let end: number;
    if (rangeExpr === "*") {
      start = min;
      end = max;
    } else if (rangeExpr.includes("-")) {
      const bounds = rangeExpr.split("-");
      if (bounds.length !== 2) {
        throw new Error(`Invalid cron range "${seg}".`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
    } else {
      start = Number(rangeExpr);
      end = stepParts.length === 2 ? max : start;
    }

    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      throw new Error(`Non-integer cron bound in "${seg}".`);
    }
    const maxAllowed = normalizeDow ? 7 : max;
    if (start < min || end < min || start > maxAllowed || end > maxAllowed || start > end) {
      throw new Error(`Cron bound out of range [${min}, ${maxAllowed}] in "${seg}".`);
    }
    for (let v = start; v <= end; v += step) {
      values.add(normalizeDow && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field "${raw}" matched no values.`);
  }
  return { values, wildcard };
}

export function validateTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date(0));
  } catch {
    throw new Error(`Invalid IANA timezone "${timezone}".`);
  }
}

export function parseCronExpression(expression: string): ParsedCronExpression {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression "${expression}": expected 5 fields (minute hour day-of-month month day-of-week).`,
    );
  }
  return {
    minute: parseCronField(fields[0]!, 0, 59, false),
    hour: parseCronField(fields[1]!, 0, 23, false),
    dayOfMonth: parseCronField(fields[2]!, 1, 31, false),
    month: parseCronField(fields[3]!, 1, 12, false),
    dayOfWeek: parseCronField(fields[4]!, 0, 6, true),
    raw: expression.trim(),
  };
}

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const MAX_CACHED_FORMATTERS = 64;

function getZonedFormatter(timezone: string): Intl.DateTimeFormat {
  const existing = FORMATTER_CACHE.get(timezone);
  if (existing) return existing;
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  if (FORMATTER_CACHE.size >= MAX_CACHED_FORMATTERS) {
    const firstKey = FORMATTER_CACHE.keys().next().value;
    if (firstKey !== undefined) FORMATTER_CACHE.delete(firstKey);
  }
  FORMATTER_CACHE.set(timezone, created);
  return created;
}

function getZonedParts(date: Date, timezone: string | undefined): ZonedCalendarParts {
  if (!timezone) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      dayOfWeek: date.getDay(),
    };
  }
  const formatter = getZonedFormatter(timezone);
  const parts = formatter.formatToParts(date);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let weekday = "Sun";
  for (const part of parts) {
    if (part.type === "year") {
      year = Number(part.value);
    } else if (part.type === "month") {
      month = Number(part.value);
    } else if (part.type === "day") {
      day = Number(part.value);
    } else if (part.type === "hour") {
      hour = Number(part.value) % 24;
    } else if (part.type === "minute") {
      minute = Number(part.value);
    } else if (part.type === "weekday") {
      weekday = part.value;
    }
  }
  const dowMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return {
    year,
    month,
    day,
    hour,
    minute,
    dayOfWeek: dowMap[weekday] ?? 0,
  };
}

function calendarKey(parts: ZonedCalendarParts): string {
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function formatCronCalendarKey(ms: number, timezone?: string): string {
  return calendarKey(getZonedParts(new Date(ms), timezone));
}

function matchesDayParts(parsed: ParsedCronExpression, parts: ZonedCalendarParts): boolean {
  const domMatch = parsed.dayOfMonth.values.has(parts.day);
  const dowMatch = parsed.dayOfWeek.values.has(parts.dayOfWeek);
  if (parsed.dayOfMonth.wildcard && parsed.dayOfWeek.wildcard) {
    return true;
  }
  if (parsed.dayOfMonth.wildcard) {
    return dowMatch;
  }
  if (parsed.dayOfWeek.wildcard) {
    return domMatch;
  }
  return domMatch || dowMatch;
}

export function computeNextCronTime(
  expression: string,
  afterMs: number,
  timezone?: string,
  seenCalendarKey?: string,
): number | null {
  const parsed = parseCronExpression(expression);
  if (timezone !== undefined) {
    validateTimezone(timezone);
  }
  const startMinuteMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const maxMinuteMs = startMinuteMs + MAX_CRON_SEARCH_MINUTES * 60_000;
  const skippedKeys = new Set<string>([calendarKey(getZonedParts(new Date(afterMs), timezone))]);
  if (seenCalendarKey !== undefined && seenCalendarKey.length > 0) {
    skippedKeys.add(seenCalendarKey);
  }

  let candidateMs = startMinuteMs;
  while (candidateMs < maxMinuteMs) {
    const parts = getZonedParts(new Date(candidateMs), timezone);
    if (!parsed.month.values.has(parts.month)) {
      const remainingHours = Math.max(1, 24 - parts.hour);
      candidateMs += remainingHours * 3_600_000 - parts.minute * 60_000;
      continue;
    }
    if (!matchesDayParts(parsed, parts)) {
      const remainingMinutes = Math.max(1, 60 - parts.minute);
      const jumpHours = parts.hour <= 20 ? 3 : 1;
      candidateMs += (jumpHours - 1) * 3_600_000 + remainingMinutes * 60_000;
      continue;
    }
    if (!parsed.hour.values.has(parts.hour)) {
      candidateMs += Math.max(1, 60 - parts.minute) * 60_000;
      continue;
    }
    if (!parsed.minute.values.has(parts.minute)) {
      candidateMs += 60_000;
      continue;
    }
    const key = calendarKey(parts);
    if (skippedKeys.has(key)) {
      candidateMs += 60_000;
      continue;
    }
    return candidateMs;
  }
  return null;
}

export function validateScheduleSpec(
  spec: ScheduleSpec,
  minIntervalMs = DEFAULT_MIN_SCHEDULE_INTERVAL_MS,
): void {
  if (spec.type === "once") {
    const parsedMs = Date.parse(spec.runAt);
    if (Number.isNaN(parsedMs)) {
      throw new Error(`Invalid once.runAt timestamp "${spec.runAt}".`);
    }
    return;
  }
  if (spec.type === "interval") {
    if (!Number.isFinite(spec.everyMs) || !Number.isInteger(spec.everyMs)) {
      throw new Error("interval.everyMs must be an integer number of milliseconds.");
    }
    if (spec.everyMs < minIntervalMs) {
      throw new Error(`interval.everyMs (${spec.everyMs}) is below minimum (${minIntervalMs} ms).`);
    }
    if (Number.isNaN(Date.parse(spec.anchorAt))) {
      throw new Error(`Invalid interval.anchorAt timestamp "${spec.anchorAt}".`);
    }
    return;
  }
  const parsed = parseCronExpression(spec.expression);
  if (spec.timezone !== undefined) {
    validateTimezone(spec.timezone);
  }
  const first = computeNextCronTime(parsed.raw, Date.UTC(2026, 0, 1, 0, 0, 0), spec.timezone);
  if (first === null) {
    throw new Error(`Cron expression "${spec.expression}" never fires.`);
  }
  const second = computeNextCronTime(parsed.raw, first, spec.timezone);
  if (second !== null && second - first < minIntervalMs) {
    throw new Error(
      `Cron expression "${spec.expression}" fires faster than minimum interval (${minIntervalMs} ms).`,
    );
  }
}

export function computeNextScheduleTime(spec: ScheduleSpec, afterMs: number): number | null {
  if (spec.type === "once") {
    const runAtMs = Date.parse(spec.runAt);
    return Number.isNaN(runAtMs) ? null : runAtMs;
  }
  if (spec.type === "interval") {
    const anchorMs = Date.parse(spec.anchorAt);
    if (Number.isNaN(anchorMs) || spec.everyMs <= 0) return null;
    if (afterMs < anchorMs) {
      return anchorMs;
    }
    const elapsed = afterMs - anchorMs;
    const steps = Math.floor(elapsed / spec.everyMs) + 1;
    return anchorMs + steps * spec.everyMs;
  }
  return computeNextCronTime(spec.expression, afterMs, spec.timezone);
}
