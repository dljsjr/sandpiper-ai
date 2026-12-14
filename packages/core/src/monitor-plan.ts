export const MAX_MONITOR_ID_LENGTH = 64;
export const MAX_MONITOR_MESSAGE_LENGTH = 1_024;
export const MAX_MONITOR_TIME_LENGTH = 64;
export const MIN_MONITOR_INTERVAL_MS = 1_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const DURATION_UNITS = new Map([
  ['ms', 1],
  ['s', 1_000],
  ['m', 60_000],
  ['h', 3_600_000],
  ['d', 86_400_000],
]);

export interface ReminderInput {
  readonly id: string;
  readonly after?: string;
  readonly at?: string;
  readonly every?: string;
  readonly repeat_for?: string;
  readonly message?: string;
}

type Trigger =
  | { readonly kind: 'after' | 'every'; readonly durationMs: number }
  | { readonly kind: 'at'; readonly atMs: number };

export interface MonitorPlan {
  readonly id: string;
  readonly type: 'reminder';
  readonly trigger: Trigger;
  readonly message?: string;
  readonly registeredAtMs: number;
  readonly expiresAtMs: number | null;
}

export class MonitorInputError extends Error {
  override readonly name = 'MonitorInputError';
}

export function validateId(id: string): void {
  if (typeof id !== 'string' || id.length > MAX_MONITOR_ID_LENGTH || !id.trim()) {
    throw new MonitorInputError(`id must be non-blank and at most ${MAX_MONITOR_ID_LENGTH} characters`);
  }
}

/** A positive duration: milliseconds as a number, or an integer with a unit such as `5m`. */
export function parseMonitorDuration(value: unknown, field: string): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) throw new MonitorInputError(`${field} must be a positive integer`);
    return value;
  }
  return parseDuration(value, field);
}

function parseDuration(value: unknown, field: string): number {
  const match =
    typeof value === 'string' && value.length <= MAX_MONITOR_TIME_LENGTH ? /^(\d+)(ms|s|m|h|d)$/.exec(value) : null;
  const unitMs = match?.[2] && DURATION_UNITS.get(match[2]);
  const durationMs = match?.[0] === value && unitMs ? Number(match[1]) * unitMs : 0;
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    throw new MonitorInputError(`${field} must be a positive integer duration in ms, s, m, h, or d`);
  }
  return durationMs;
}

function parseAbsoluteTime(value: string): number {
  const match =
    typeof value === 'string' && value.length <= MAX_MONITOR_TIME_LENGTH
      ? /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/.exec(
          value,
        )
      : null;
  if (!match || match[0] !== value || !match[1])
    throw new MonitorInputError('at must be an ISO date and time with a time zone');
  const midnight = new Date(`${match[1]}T00:00:00Z`);
  const atMs = Date.parse(value);
  if (!Number.isFinite(atMs) || !Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(match[1])) {
    throw new MonitorInputError('at must be a valid ISO date and time');
  }
  return atMs;
}

function parseTrigger({ after, at, every }: ReminderInput): Trigger {
  if ([after, at, every].filter((value) => value !== undefined).length !== 1) {
    throw new MonitorInputError('Specify exactly one trigger: after, at, or every');
  }
  if (at !== undefined) return { kind: 'at', atMs: parseAbsoluteTime(at) };
  if (every !== undefined) {
    const durationMs = parseDuration(every, 'every');
    if (durationMs < MIN_MONITOR_INTERVAL_MS)
      throw new MonitorInputError(`every must be at least ${MIN_MONITOR_INTERVAL_MS}ms`);
    return { kind: 'every', durationMs };
  }
  return { kind: 'after', durationMs: parseDuration(after, 'after') };
}

function parseExpiry(input: ReminderInput, trigger: Trigger, now: number): number | null {
  if (trigger.kind !== 'every') {
    if (input.repeat_for !== undefined) throw new MonitorInputError('Omit repeat_for with after or at');
    return null;
  }
  if (input.repeat_for === undefined) {
    throw new MonitorInputError('every requires repeat_for, the total time to repeat from now');
  }
  const duration = parseDuration(input.repeat_for, 'repeat_for');
  if (duration < trigger.durationMs) throw new MonitorInputError('repeat_for must be at least as long as every');
  const expiresAtMs = now + duration;
  if (expiresAtMs > MAX_DATE_MS) throw new MonitorInputError('repeat_for is out of range');
  return expiresAtMs;
}

export function buildPlan(input: ReminderInput, now: number): { plan: MonitorPlan; nextRunAtMs: number | null } {
  const { id, message } = input;
  validateId(id);
  if (message !== undefined && (typeof message !== 'string' || message.length > MAX_MONITOR_MESSAGE_LENGTH)) {
    throw new MonitorInputError(`message must be at most ${MAX_MONITOR_MESSAGE_LENGTH} characters`);
  }
  const trigger = Object.freeze(parseTrigger(input));
  const nextRunAtMs = trigger.kind === 'at' ? trigger.atMs : now + trigger.durationMs;
  if (nextRunAtMs < now) throw new MonitorInputError('at must not be in the past');
  if (nextRunAtMs > MAX_DATE_MS) throw new MonitorInputError('Reminder time is out of range');
  const expiresAtMs = parseExpiry(input, trigger, now);
  return {
    plan: {
      id,
      type: 'reminder',
      trigger,
      registeredAtMs: now,
      expiresAtMs,
      ...(message === undefined ? {} : { message }),
    },
    nextRunAtMs,
  };
}

/** Resumes a saved plan; the original registration and expiry times still apply. */
export function resumePlan(plan: MonitorPlan, now: number): { plan: MonitorPlan; nextRunAtMs: number | null } {
  const { trigger, registeredAtMs, expiresAtMs } = plan;
  if (expiresAtMs !== null && now >= expiresAtMs) throw new MonitorInputError('it expired while inactive');
  if (trigger.kind === 'at') return { plan, nextRunAtMs: trigger.atMs };
  if (trigger.kind === 'after') return { plan, nextRunAtMs: registeredAtMs + trigger.durationMs };
  // Ticks missed while inactive are skipped: which of them were delivered before is not saved.
  const ticks = Math.max(1, Math.ceil((now - registeredAtMs) / trigger.durationMs));
  const nextRunAtMs = registeredAtMs + ticks * trigger.durationMs;
  return { plan, nextRunAtMs: expiresAtMs !== null && nextRunAtMs > expiresAtMs ? null : nextRunAtMs };
}
