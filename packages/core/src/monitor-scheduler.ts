import { MonitorEventBuffer } from './monitor-event-buffer.js';
import {
  buildPlan,
  MAX_MONITOR_MESSAGE_LENGTH,
  MonitorInputError,
  type MonitorPlan,
  preflightSample,
  type ReminderInput,
  resumePlan,
  type ScriptMonitorInput,
  validateId,
} from './monitor-plan.js';
import type {
  MonitorInvocation,
  MonitorProgram,
  MonitorResult,
  MonitorSource,
  MonitorState,
  OpenMonitorSource,
} from './monitor-script.js';
import { errorMessage } from './utils.js';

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
const MAX_HISTORY_PAYLOAD_BYTES = 32 * 1_024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface MonitorNotice {
  readonly id: string;
  readonly kind: 'reminder' | 'expired' | 'notify' | 'quiet' | 'completed' | 'failure';
  readonly message?: string;
  readonly dataJson?: string;
  readonly atMs: number;
  readonly scheduledAtMs: number;
  readonly missedTicks?: number;
  readonly dropped?: number;
  readonly failuresInRow?: number;
  readonly terminal?: boolean;
  readonly sourceError?: string;
  readonly cleanupError?: string;
  readonly endedBy?: EndedStatus;
  readonly handlerResult?: MonitorResult['kind'] | 'failure';
}

type NoticeDraft = Omit<MonitorNotice, 'id' | 'atMs'>;
type NoticeFields = Omit<MonitorNotice, 'id' | 'kind' | 'scheduledAtMs' | 'atMs'>;

type EndedStatus = 'completed' | 'expired' | 'stopped' | 'failed';

export interface MonitorSnapshot extends MonitorPlan {
  readonly nextRunAtMs: number | null;
  readonly status: 'active' | 'validating' | EndedStatus;
  readonly lastResult: MonitorNotice | null;
  readonly failuresInRow: number;
}

interface StartedMonitor {
  readonly monitor: MonitorSnapshot;
  readonly warnings: readonly string[];
}

export interface MonitorDetails extends MonitorSnapshot {
  readonly history: readonly MonitorNotice[];
}

type ScheduleWake = (delayMs: number, wake: () => void) => () => void;

export interface MonitorSchedulerOptions {
  readonly notify: (notice: MonitorNotice) => void;
  readonly onActivate?: (id: string) => void;
  /** Live entries, schedules, or results changed. Preflight reservations are not live. */
  readonly onChange?: () => void;
  readonly now?: () => number;
  /** Schedule an asynchronous wake and return a cancellation function. */
  readonly schedule?: ScheduleWake;
}

interface Script {
  readonly program: MonitorProgram;
  readonly controller: AbortController;
  readonly source?: MonitorEventBuffer;
  close?: () => string | undefined;
  running: boolean;
  state: MonitorState;
  missedTicks: number;
}

interface Entry {
  readonly plan: MonitorPlan;
  readonly history: MonitorNotice[];
  readonly script?: Script;
  status: MonitorSnapshot['status'];
  nextRunAtMs: number | null;
  failuresInRow: number;
  cancelWake?: () => void;
}

function withoutPayload({ dataJson: _payload, ...metadata }: MonitorNotice): MonitorNotice {
  return metadata;
}

function snapshot(entry: Entry): MonitorSnapshot {
  const last = entry.history.at(-1);
  return {
    ...entry.plan,
    nextRunAtMs: entry.nextRunAtMs,
    status: entry.status,
    lastResult: last ? Object.freeze(withoutPayload(last)) : null,
    failuresInRow: entry.failuresInRow,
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
  private readonly active = new Map<string, Entry>();
  private readonly ended = new Map<string, MonitorDetails>();
  private closed = false;

  constructor(private readonly options: MonitorSchedulerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.schedule = options.schedule ?? scheduleTimer;
  }

  private reserve(entry: Entry): void {
    const { id } = entry.plan;
    if (this.closed) throw new MonitorInputError('Monitor scheduler is closed');
    if (this.active.has(id)) throw new MonitorInputError('A monitor with this id is already active');
    if (this.active.size >= MAX_ACTIVE_MONITORS) throw new MonitorInputError('Too many active monitors');
    this.active.set(id, entry);
  }

  private activate(entry: Entry): void {
    this.ended.delete(entry.plan.id);
    this.options.onActivate?.(entry.plan.id);
    this.arm(entry);
    this.options.onChange?.();
  }

  setReminder(input: ReminderInput): MonitorSnapshot {
    return this.addReminder(buildPlan({ ...input, type: 'reminder' }, this.now()));
  }

  restoreReminder(plan: MonitorPlan): MonitorSnapshot {
    return this.addReminder(resumePlan(plan, this.now()));
  }

  private addReminder(planned: { plan: MonitorPlan; nextRunAtMs: number | null }): MonitorSnapshot {
    const entry: Entry = {
      ...planned,
      status: 'active',
      history: [],
      failuresInRow: 0,
    };
    this.reserve(entry);
    this.activate(entry);
    return snapshot(entry);
  }

  async startMonitor(
    input: ScriptMonitorInput,
    program: MonitorProgram,
    openSource: OpenMonitorSource,
    signal?: AbortSignal,
  ): Promise<StartedMonitor> {
    signal?.throwIfAborted();
    const planned = buildPlan({ ...input, type: 'script' }, this.now());
    return this.addScript(planned, input.source, program, openSource, signal);
  }

  restoreMonitor(
    plan: MonitorPlan,
    sourceSpec: MonitorSource | undefined,
    program: MonitorProgram,
    openSource: OpenMonitorSource,
  ): Promise<StartedMonitor> {
    return this.addScript(resumePlan(plan, this.now()), sourceSpec, program, openSource);
  }

  private async addScript(
    planned: { plan: MonitorPlan; nextRunAtMs: number | null },
    sourceSpec: MonitorSource | undefined,
    program: MonitorProgram,
    openSource: OpenMonitorSource,
    signal?: AbortSignal,
  ): Promise<StartedMonitor> {
    const source = sourceSpec && new MonitorEventBuffer();
    const script: Script = {
      program,
      controller: new AbortController(),
      source,
      running: false,
      missedTicks: 0,
      state: {},
    };
    const entry: Entry = {
      ...planned,
      script,
      status: 'validating',
      history: [],
      failuresInRow: 0,
    };
    this.reserve(entry);
    const controller = script.controller;
    const cancel = () => this.remove(entry);
    signal?.addEventListener('abort', cancel, { once: true });
    const aborted = Promise.withResolvers<never>();
    const reject = () => aborted.reject(controller.signal.reason);
    controller.signal.addEventListener('abort', reject, { once: true });
    try {
      this.arm(entry);
      const warnings = await Promise.race([
        aborted.promise,
        program.preflight(preflightSample(entry.plan.trigger), controller.signal),
      ]);
      const ensureReserved = () => {
        controller.signal.throwIfAborted();
        const { expiresAtMs } = entry.plan;
        if (expiresAtMs !== null && this.now() >= expiresAtMs)
          throw new MonitorInputError('Monitor expired during registration');
      };
      ensureReserved();
      if (sourceSpec && source) {
        const close = openSource(
          sourceSpec,
          {
            event: (event) => {
              if (this.active.get(entry.plan.id) !== entry || source.ended) return;
              source.push(event);
              if (entry.status === 'active') this.pump(entry, script, source);
            },
            end: (error) => {
              if (this.active.get(entry.plan.id) !== entry || source.ended) return;
              source.ended = { error: error?.slice(0, MAX_MONITOR_MESSAGE_LENGTH) };
              if (entry.status === 'active') this.pump(entry, script, source);
            },
          },
          controller.signal,
        );
        if (close) {
          if (controller.signal.aborted) close();
          else script.close = close;
        }
        ensureReserved();
      }
      entry.status = 'active';
      this.activate(entry);
      if (source) this.pump(entry, script, source);
      return { monitor: snapshot(entry), warnings };
    } catch (error) {
      controller.signal.removeEventListener('abort', reject);
      const cleanupError = this.remove(entry);
      signal?.throwIfAborted();
      const diagnostic = errorMessage(error).slice(0, MAX_MONITOR_MESSAGE_LENGTH);
      throw new MonitorInputError(cleanupError ? `${diagnostic}; ${cleanupError}` : diagnostic);
    } finally {
      signal?.removeEventListener('abort', cancel);
      controller.signal.removeEventListener('abort', reject);
    }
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

  /** Removes a monitor without ending it, as if it had never been registered. */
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

  private arm(entry: Entry): void {
    entry.cancelWake?.();
    entry.cancelWake = undefined;
    const dueAt = (entry.status === 'validating' ? null : entry.nextRunAtMs) ?? entry.plan.expiresAtMs;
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
    const expired = expiresAtMs !== null && now >= expiresAtMs;
    if (entry.status === 'validating') {
      if (expired) this.remove(entry, new MonitorInputError('Monitor expired during validation'));
      else this.arm(entry);
      return;
    }
    const runAt = entry.nextRunAtMs;
    if (expired && (entry.script || runAt !== expiresAtMs)) {
      this.expire(entry, expiresAtMs);
      return;
    }
    if (runAt === null || now < runAt) {
      this.arm(entry);
      return;
    }
    const missed =
      trigger.kind === 'every' && runAt !== expiresAtMs ? Math.floor((now - runAt) / trigger.durationMs) : 0;
    const scheduledAtMs = trigger.kind === 'every' ? runAt + missed * trigger.durationMs : runAt;
    const next = trigger.kind === 'every' ? scheduledAtMs + trigger.durationMs : null;
    entry.nextRunAtMs = next !== null && expiresAtMs !== null && next < expiresAtMs ? next : null;
    if (entry.script) {
      this.arm(entry);
      this.options.onChange?.();
      const { script } = entry;
      if (script.running) {
        script.missedTicks += missed + 1;
        return;
      }
      const missedTicks = missed + script.missedTicks;
      script.missedTicks = 0;
      void this.run(entry, script, { kind: 'tick', scheduledAtMs, missedTicks });
    } else {
      const event: NoticeDraft = { kind: 'reminder', scheduledAtMs, ...(missed ? { missedTicks: missed } : {}) };
      if (trigger.kind === 'every') {
        this.arm(entry);
        const notice = this.record(entry, event);
        this.options.onChange?.();
        this.options.notify(notice);
      } else this.finish(entry, 'completed', { ...event, terminal: true });
    }
  }

  private expire(entry: Entry, expiresAtMs: number): void {
    this.finish(entry, 'expired', {
      kind: 'expired',
      scheduledAtMs: expiresAtMs,
      ...(entry.script ? { terminal: true } : {}),
    });
  }

  private live(entry: Entry): boolean {
    if (this.active.get(entry.plan.id) !== entry) return false;
    const { expiresAtMs } = entry.plan;
    if (expiresAtMs === null || this.now() < expiresAtMs) return true;
    this.expire(entry, expiresAtMs);
    return false;
  }

  private pump(entry: Entry, script: Script, source: MonitorEventBuffer): void {
    if (!this.live(entry) || script.running) return;
    if (source.pending) {
      void this.run(entry, script, source.take());
      return;
    }
    if (!source.ended) return;
    const { error } = source.ended;
    this.finish(entry, error === undefined ? 'completed' : 'failed', {
      kind: error === undefined ? 'completed' : 'failure',
      scheduledAtMs: this.now(),
      terminal: true,
      ...(error === undefined ? {} : { message: error }),
    });
  }

  private async run(entry: Entry, script: Script, input: MonitorInvocation): Promise<void> {
    script.running = true;
    const atMs = input.kind === 'tick' ? input.scheduledAtMs : this.now();
    const fields: NoticeFields =
      input.kind === 'tick' && input.missedTicks
        ? { missedTicks: input.missedTicks }
        : input.kind === 'event' && input.dropped
          ? { dropped: input.dropped }
          : {};
    const oneShot = entry.plan.trigger.kind === 'after' || entry.plan.trigger.kind === 'at';
    let result: MonitorResult | { kind: 'failure'; summary: string };
    let state: MonitorState | undefined;
    try {
      ({ result, state } = await script.program.run(input, structuredClone(script.state), script.controller.signal));
    } catch (error) {
      result = { kind: 'failure', summary: errorMessage(error).slice(0, MAX_MONITOR_MESSAGE_LENGTH) };
    }
    if (!this.live(entry)) return;
    script.running = false;
    if (state !== undefined) script.state = state;
    entry.failuresInRow = result.kind === 'failure' ? entry.failuresInRow + 1 : 0;
    const drained = script.source?.ended !== undefined && !script.source.pending;
    const terminal = result.kind === 'done' || oneShot || drained || entry.failuresInRow >= 3;
    const sourceError = terminal ? script.source?.ended?.error : undefined;
    const failed = result.kind === 'failure' || sourceError !== undefined;
    const kind = failed ? 'failure' : terminal ? 'completed' : result.kind === 'quiet' ? 'quiet' : 'notify';
    const event: NoticeDraft = {
      kind,
      scheduledAtMs: atMs,
      ...fields,
      ...(result.kind === 'quiet' ? {} : { message: result.summary }),
      ...('data' in result && result.data !== undefined ? { dataJson: JSON.stringify(result.data) } : {}),
      ...(entry.failuresInRow ? { failuresInRow: entry.failuresInRow } : {}),
      ...(sourceError === undefined ? {} : { sourceError, handlerResult: result.kind }),
      ...(terminal ? { terminal: true } : {}),
    };
    if (terminal) this.finish(entry, failed ? 'failed' : 'completed', event);
    else {
      const notice = this.record(entry, event);
      this.options.onChange?.();
      if (kind === 'notify') this.options.notify(notice);
      if (script.source) this.pump(entry, script, script.source);
    }
  }

  private record(entry: Entry, event: NoticeDraft): MonitorNotice {
    const { id, message } = entry.plan;
    const notice = Object.freeze({
      id,
      atMs: this.now(),
      ...(message === undefined ? {} : { message }),
      ...event,
    });
    entry.history.push(notice);
    if (entry.history.length > MAX_MONITOR_HISTORY) entry.history.shift();
    const payloadBytes = (event: MonitorNotice) =>
      Buffer.byteLength(event.dataJson ?? '') + Buffer.byteLength(event.message ?? '');
    let bytes = entry.history.reduce((total, event) => total + payloadBytes(event), 0);
    while (bytes > MAX_HISTORY_PAYLOAD_BYTES) {
      const oldest = entry.history.shift();
      if (!oldest) break;
      bytes -= payloadBytes(oldest);
    }
    return notice;
  }

  private remove(entry: Entry, reason?: Error): string | undefined {
    if (this.active.get(entry.plan.id) !== entry) return;
    this.active.delete(entry.plan.id);
    entry.cancelWake?.();
    entry.cancelWake = undefined;
    try {
      return entry.script?.close?.()?.slice(0, MAX_MONITOR_MESSAGE_LENGTH);
    } catch {
      return 'Could not close monitor source';
    } finally {
      entry.script?.controller.abort(reason);
    }
  }

  private finish(entry: Entry, status: EndedStatus, event?: NoticeDraft): MonitorSnapshot {
    const cleanupError = this.remove(entry);
    entry.nextRunAtMs = null;
    entry.status = cleanupError === undefined ? status : 'failed';
    const finalEvent: NoticeDraft | undefined =
      cleanupError === undefined
        ? event
        : {
            scheduledAtMs: this.now(),
            ...event,
            kind: 'failure',
            terminal: true,
            endedBy: status,
            cleanupError,
            message: event?.message ?? cleanupError,
          };
    const notice = finalEvent && this.record(entry, finalEvent);
    const result = snapshot(entry);
    const { id } = entry.plan;
    this.ended.delete(id);
    this.ended.set(id, { ...result, history: entry.history });
    if (this.ended.size > MAX_ENDED_MONITORS) {
      const oldest = this.ended.keys().next();
      if (!oldest.done) this.ended.delete(oldest.value);
    }
    this.options.onChange?.();
    if (event && notice) this.options.notify(notice);
    return result;
  }
}
