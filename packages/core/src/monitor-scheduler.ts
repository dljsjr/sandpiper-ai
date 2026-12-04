export const MAX_MONITOR_ID_LENGTH = 64;
export const MAX_MONITOR_MESSAGE_LENGTH = 1_024;
export const MAX_MONITOR_TIME_LENGTH = 64;
export const MAX_ACTIVE_MONITORS = 64;
export const MIN_MONITOR_INTERVAL_MS = 1_000;
const MAX_ENDED_MONITORS = 64;
const MAX_MONITOR_HISTORY = 16;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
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
  readonly deadline: string;
  readonly message?: string;
}

export interface MonitorNotice {
  readonly id: string;
  readonly kind: 'reminder' | 'expired';
  readonly message?: string;
  readonly atMs: number;
  readonly scheduledAtMs: number;
  readonly missedTicks?: number;
}

type Trigger =
  | { readonly kind: 'after' | 'every'; readonly durationMs: number }
  | { readonly kind: 'at'; readonly atMs: number };

type EndedStatus = 'completed' | 'expired' | 'stopped';

interface ReminderPlan {
  readonly id: string;
  readonly trigger: Trigger;
  readonly message?: string;
  readonly registeredAtMs: number;
  readonly deadlineAtMs: number;
}

export interface MonitorSnapshot extends ReminderPlan {
  readonly nextRunAtMs: number | null;
  readonly status: 'active' | EndedStatus;
  readonly lastResult: MonitorNotice | null;
  readonly failuresInRow: number;
}

export interface MonitorDetails extends MonitorSnapshot {
  readonly history: readonly MonitorNotice[];
}

type ScheduleWake = (delayMs: number, wake: () => void) => () => void;

export interface MonitorSchedulerOptions {
  readonly notify: (notice: MonitorNotice) => void;
  readonly now?: () => number;
  /** Schedule an asynchronous wake and return a cancellation function. */
  readonly schedule?: ScheduleWake;
}

interface ActiveReminder {
  readonly plan: ReminderPlan;
  readonly history: MonitorNotice[];
  nextRunAtMs: number;
  cancelWake?: () => void;
}

export class MonitorInputError extends Error {
  override readonly name = 'MonitorInputError';
}

function validateId(id: string): void {
  if (typeof id !== 'string' || id.length > MAX_MONITOR_ID_LENGTH || !id.trim()) {
    throw new MonitorInputError(`id must be non-blank and at most ${MAX_MONITOR_ID_LENGTH} characters`);
  }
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
  if (!match || match[0] !== value || !match[1]) {
    throw new MonitorInputError('at must be an ISO date and time with a time zone');
  }
  const midnight = new Date(`${match[1]}T00:00:00Z`);
  const atMs = Date.parse(value);
  if (!Number.isFinite(atMs) || !Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(match[1])) {
    throw new MonitorInputError('at must be a valid ISO date and time');
  }
  return atMs;
}

function buildReminder(input: ReminderInput, now: number): ActiveReminder {
  const { id, after, at, every, deadline, message } = input;
  validateId(id);
  if (message !== undefined && (typeof message !== 'string' || message.length > MAX_MONITOR_MESSAGE_LENGTH)) {
    throw new MonitorInputError(`message must be at most ${MAX_MONITOR_MESSAGE_LENGTH} characters`);
  }
  const triggers = [
    { kind: 'after', value: after },
    { kind: 'at', value: at },
    { kind: 'every', value: every },
  ] as const;
  const [selected, extra] = triggers.filter(({ value }) => value !== undefined);
  if (!selected || selected.value === undefined || extra) {
    throw new MonitorInputError('Specify exactly one trigger: after, at, or every');
  }
  const { kind, value } = selected;
  const trigger: Trigger =
    kind === 'at' ? { kind, atMs: parseAbsoluteTime(value) } : { kind, durationMs: parseDuration(value, kind) };
  if (trigger.kind === 'every' && trigger.durationMs < MIN_MONITOR_INTERVAL_MS) {
    throw new MonitorInputError(`every must be at least ${MIN_MONITOR_INTERVAL_MS}ms`);
  }
  const nextRunAtMs = trigger.kind === 'at' ? trigger.atMs : now + trigger.durationMs;
  const deadlineAtMs = now + parseDuration(deadline, 'deadline');
  if (nextRunAtMs < now) throw new MonitorInputError('at must not be in the past');
  if (deadlineAtMs > MAX_DATE_MS) throw new MonitorInputError('deadline is out of range');
  if (nextRunAtMs > deadlineAtMs) throw new MonitorInputError('deadline must not be earlier than the first run');
  const plan = {
    id,
    trigger: Object.freeze(trigger),
    registeredAtMs: now,
    deadlineAtMs,
    ...(message === undefined ? {} : { message }),
  };
  return { plan, nextRunAtMs, history: [] };
}

function nextRunAt(entry: ActiveReminder): number | null {
  const { nextRunAtMs, plan, history } = entry;
  return nextRunAtMs < plan.deadlineAtMs || (nextRunAtMs === plan.deadlineAtMs && history.length === 0)
    ? nextRunAtMs
    : null;
}

function activeSnapshot(entry: ActiveReminder): MonitorSnapshot {
  return {
    ...entry.plan,
    nextRunAtMs: nextRunAt(entry),
    status: 'active',
    lastResult: entry.history.at(-1) ?? null,
    failuresInRow: 0,
  };
}

function scheduleTimer(delayMs: number, wake: () => void): () => void {
  const timer = setTimeout(wake, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

export class MonitorScheduler {
  private readonly now: () => number;
  private readonly schedule: ScheduleWake;
  private readonly notify: MonitorSchedulerOptions['notify'];
  private readonly active = new Map<string, ActiveReminder>();
  private readonly ended = new Map<string, MonitorDetails>();
  private closed = false;

  constructor(options: MonitorSchedulerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.schedule = options.schedule ?? scheduleTimer;
    this.notify = options.notify;
  }

  setReminder(input: ReminderInput): MonitorSnapshot {
    if (this.closed) throw new MonitorInputError('Reminder scheduler is closed');
    const entry = buildReminder(input, this.now());
    const { id } = entry.plan;
    if (this.active.has(id)) throw new MonitorInputError('A reminder with this id is already active');
    if (this.active.size >= MAX_ACTIVE_MONITORS) throw new MonitorInputError('Too many active reminders');
    this.ended.delete(id);
    this.active.set(id, entry);
    this.arm(entry);
    return activeSnapshot(entry);
  }

  listMonitors(): MonitorSnapshot[];
  listMonitors(id: string): MonitorDetails | undefined;
  listMonitors(id?: string): MonitorSnapshot[] | MonitorDetails | undefined {
    if (id !== undefined) {
      validateId(id);
      const active = this.active.get(id);
      if (active) return { ...activeSnapshot(active), history: active.history.slice() };
      const ended = this.ended.get(id);
      return ended && { ...ended, history: ended.history.slice() };
    }
    const active = Array.from(this.active.values(), activeSnapshot).reverse();
    const ended = Array.from(this.ended.values(), ({ history: _history, ...snapshot }) => snapshot).reverse();
    return [...active, ...ended].sort((a, b) => b.registeredAtMs - a.registeredAtMs);
  }

  stopMonitor(id: string): MonitorSnapshot | undefined {
    validateId(id);
    const entry = this.active.get(id);
    return entry && this.finish(entry, 'stopped');
  }

  shutdown(): void {
    this.closed = true;
    for (const entry of this.active.values()) entry.cancelWake?.();
    this.active.clear();
    this.ended.clear();
  }

  private arm(entry: ActiveReminder): void {
    const dueAt = nextRunAt(entry) ?? entry.plan.deadlineAtMs;
    // Node and Bun cannot schedule a single delay beyond the signed 32-bit range.
    const delayMs = Math.min(Math.max(0, dueAt - this.now()), MAX_TIMER_DELAY_MS);
    entry.cancelWake = this.schedule(delayMs, () => this.wake(entry));
  }

  private wake(entry: ActiveReminder): void {
    if (this.active.get(entry.plan.id) !== entry) return;
    entry.cancelWake = undefined;
    const now = this.now();
    const { deadlineAtMs, trigger } = entry.plan;
    const runAt = nextRunAt(entry);
    if (now >= deadlineAtMs && runAt !== deadlineAtMs) {
      this.expire(entry, now);
      return;
    }
    if (runAt === null || now < runAt) {
      this.arm(entry);
      return;
    }
    if (trigger.kind !== 'every') {
      const notice = this.record(entry, 'reminder', now, runAt);
      this.finish(entry, 'completed');
      this.notify(notice);
      return;
    }
    const missed = runAt === deadlineAtMs ? 0 : Math.floor((now - runAt) / trigger.durationMs);
    const scheduledAtMs = runAt + missed * trigger.durationMs;
    entry.nextRunAtMs = scheduledAtMs + trigger.durationMs;
    const notice = this.record(entry, 'reminder', now, scheduledAtMs, missed);
    this.arm(entry);
    this.notify(notice);
  }

  private expire(entry: ActiveReminder, now: number): void {
    const notice = this.record(entry, 'expired', now, entry.plan.deadlineAtMs);
    this.finish(entry, 'expired');
    this.notify(notice);
  }

  private record(
    entry: ActiveReminder,
    kind: MonitorNotice['kind'],
    atMs: number,
    scheduledAtMs: number,
    missedTicks = 0,
  ): MonitorNotice {
    const { id, message } = entry.plan;
    const notice = Object.freeze({
      id,
      kind,
      atMs,
      scheduledAtMs,
      ...(message === undefined ? {} : { message }),
      ...(missedTicks > 0 ? { missedTicks } : {}),
    });
    entry.history.push(notice);
    if (entry.history.length > MAX_MONITOR_HISTORY) entry.history.shift();
    return notice;
  }

  private finish(entry: ActiveReminder, status: EndedStatus): MonitorSnapshot {
    const snapshot = { ...activeSnapshot(entry), status, nextRunAtMs: null };
    const { id } = entry.plan;
    entry.cancelWake?.();
    this.active.delete(id);
    this.ended.set(id, { ...snapshot, history: entry.history });
    if (this.ended.size > MAX_ENDED_MONITORS) {
      const oldest = this.ended.keys().next();
      if (!oldest.done) this.ended.delete(oldest.value);
    }
    return snapshot;
  }
}
