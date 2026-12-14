import {
  buildPlan,
  MonitorInputError,
  type MonitorPlan,
  type ReminderInput,
  resumePlan,
  validateId,
} from './monitor-plan.js';

export {
  MAX_MONITOR_ID_LENGTH,
  MAX_MONITOR_MESSAGE_LENGTH,
  MAX_MONITOR_TIME_LENGTH,
  MIN_MONITOR_INTERVAL_MS,
  MonitorInputError,
  type MonitorPlan,
  type ReminderInput,
} from './monitor-plan.js';

export const MAX_ACTIVE_MONITORS = 64;
const MAX_ENDED_MONITORS = 64;
const MAX_MONITOR_HISTORY = 16;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface MonitorNotice {
  readonly id: string;
  readonly kind: 'reminder' | 'expired';
  readonly message?: string;
  readonly atMs: number;
  readonly scheduledAtMs: number;
  readonly missedTicks?: number;
  readonly terminal?: boolean;
}

type NoticeDraft = Omit<MonitorNotice, 'id' | 'atMs'>;
type EndedStatus = 'completed' | 'expired' | 'stopped';

export interface MonitorSnapshot extends MonitorPlan {
  readonly nextRunAtMs: number | null;
  readonly status: 'active' | EndedStatus;
  readonly lastResult: MonitorNotice | null;
}

export interface MonitorDetails extends MonitorSnapshot {
  readonly history: readonly MonitorNotice[];
}

type ScheduleWake = (delayMs: number, wake: () => void) => () => void;

export interface MonitorSchedulerOptions {
  readonly notify: (notice: MonitorNotice) => void;
  readonly onActivate?: (id: string) => void;
  /** Live entries, schedules, or results changed. */
  readonly onChange?: () => void;
  readonly now?: () => number;
  /** Schedule an asynchronous wake and return a cancellation function. */
  readonly schedule?: ScheduleWake;
}

interface Entry {
  readonly plan: MonitorPlan;
  readonly history: MonitorNotice[];
  status: MonitorSnapshot['status'];
  nextRunAtMs: number | null;
  cancelWake?: () => void;
}

function snapshot(entry: Entry): MonitorSnapshot {
  const last = entry.history.at(-1);
  return {
    ...entry.plan,
    nextRunAtMs: entry.nextRunAtMs,
    status: entry.status,
    lastResult: last ? Object.freeze({ ...last }) : null,
  };
}

function scheduleTimer(delayMs: number, wake: () => void): () => void {
  const timer = setTimeout(wake, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

/** Reminders: timed wakeups without a script. */
export class MonitorScheduler {
  private readonly now: () => number;
  private readonly schedule: ScheduleWake;
  private readonly active = new Map<string, Entry>();
  private readonly ended = new Map<string, MonitorDetails>();
  private closed = false;

  constructor(private readonly options: MonitorSchedulerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.schedule = options.schedule ?? scheduleTimer;
  }

  setReminder(input: ReminderInput): MonitorSnapshot {
    return this.addReminder(buildPlan(input, this.now()));
  }

  restoreReminder(plan: MonitorPlan): MonitorSnapshot {
    return this.addReminder(resumePlan(plan, this.now()));
  }

  has(id: string): boolean {
    return this.active.has(id);
  }

  get activeCount(): number {
    return this.active.size;
  }

  listMonitors(): MonitorSnapshot[];
  listMonitors(id: string): MonitorDetails | undefined;
  listMonitors(id?: string): MonitorSnapshot[] | MonitorDetails | undefined {
    if (id !== undefined) {
      validateId(id);
      const active = this.active.get(id);
      if (active) return { ...snapshot(active), history: active.history.slice() };
      const ended = this.ended.get(id);
      return ended && { ...ended, history: ended.history.slice() };
    }
    const active = Array.from(this.active.values(), snapshot).reverse();
    const ended = Array.from(this.ended.values(), ({ history: _history, ...row }) => row)
      .filter((row) => !this.active.has(row.id))
      .reverse();
    return [...active, ...ended].sort((a, b) => b.registeredAtMs - a.registeredAtMs);
  }

  stopMonitor(id: string): MonitorSnapshot | undefined {
    validateId(id);
    const entry = this.active.get(id);
    return entry && this.finish(entry, 'stopped');
  }

  /** Removes a reminder without ending it, as if it had never been registered. */
  withdraw(id: string): void {
    const entry = this.active.get(id);
    if (!entry) return;
    this.remove(entry);
    this.options.onChange?.();
  }

  shutdown(): void {
    this.closed = true;
    for (const entry of this.active.values()) this.remove(entry);
    this.ended.clear();
    this.options.onChange?.();
  }

  private addReminder(planned: { plan: MonitorPlan; nextRunAtMs: number | null }): MonitorSnapshot {
    const entry: Entry = { ...planned, status: 'active', history: [] };
    const { id } = entry.plan;
    if (this.closed) throw new MonitorInputError('Monitor scheduler is closed');
    if (this.active.has(id)) throw new MonitorInputError('A monitor with this id is already active');
    if (this.active.size >= MAX_ACTIVE_MONITORS) throw new MonitorInputError('Too many active monitors');
    this.active.set(id, entry);
    this.ended.delete(id);
    this.options.onActivate?.(id);
    this.arm(entry);
    this.options.onChange?.();
    return snapshot(entry);
  }

  private arm(entry: Entry): void {
    entry.cancelWake?.();
    entry.cancelWake = undefined;
    const dueAt = entry.nextRunAtMs ?? entry.plan.expiresAtMs;
    if (dueAt === null) return;
    // Node and Bun cannot schedule a single delay beyond the signed 32-bit range.
    const delayMs = Math.min(Math.max(0, dueAt - this.now()), MAX_TIMER_DELAY_MS);
    const cancel = this.schedule(delayMs, () => {
      if (entry.cancelWake !== cancel) return;
      entry.cancelWake = undefined;
      this.wake(entry);
    });
    entry.cancelWake = cancel;
  }

  private wake(entry: Entry): void {
    if (this.active.get(entry.plan.id) !== entry) return;
    const now = this.now();
    const { expiresAtMs, trigger } = entry.plan;
    const runAt = entry.nextRunAtMs;
    if (expiresAtMs !== null && now >= expiresAtMs && runAt !== expiresAtMs) {
      this.finish(entry, 'expired', { kind: 'expired', scheduledAtMs: expiresAtMs });
      return;
    }
    if (runAt === null || now < runAt) {
      this.arm(entry);
      return;
    }
    const missed =
      trigger.kind === 'every' && runAt !== expiresAtMs ? Math.floor((now - runAt) / trigger.durationMs) : 0;
    const scheduledAtMs = trigger.kind === 'every' ? runAt + missed * trigger.durationMs : runAt;
    const event: NoticeDraft = { kind: 'reminder', scheduledAtMs, ...(missed ? { missedTicks: missed } : {}) };
    if (trigger.kind !== 'every') {
      this.finish(entry, 'completed', { ...event, terminal: true });
      return;
    }
    const next = scheduledAtMs + trigger.durationMs;
    entry.nextRunAtMs = expiresAtMs !== null && next < expiresAtMs ? next : null;
    this.arm(entry);
    const notice = this.record(entry, event);
    this.options.onChange?.();
    this.options.notify(notice);
  }

  private record(entry: Entry, event: NoticeDraft): MonitorNotice {
    const { id, message } = entry.plan;
    const notice = Object.freeze({ id, atMs: this.now(), ...(message === undefined ? {} : { message }), ...event });
    entry.history.push(notice);
    if (entry.history.length > MAX_MONITOR_HISTORY) entry.history.shift();
    return notice;
  }

  private remove(entry: Entry): void {
    if (this.active.get(entry.plan.id) !== entry) return;
    this.active.delete(entry.plan.id);
    entry.cancelWake?.();
    entry.cancelWake = undefined;
  }

  private finish(entry: Entry, status: EndedStatus, event?: NoticeDraft): MonitorSnapshot {
    this.remove(entry);
    entry.nextRunAtMs = null;
    entry.status = status;
    const notice = event && this.record(entry, event);
    const result = snapshot(entry);
    const { id } = entry.plan;
    this.ended.delete(id);
    this.ended.set(id, { ...result, history: entry.history });
    if (this.ended.size > MAX_ENDED_MONITORS) {
      const oldest = this.ended.keys().next();
      if (!oldest.done) this.ended.delete(oldest.value);
    }
    this.options.onChange?.();
    if (notice) this.options.notify(notice);
    return result;
  }
}
