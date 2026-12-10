import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_ACTIVE_MONITORS,
  MAX_MONITOR_ID_LENGTH,
  MAX_MONITOR_MESSAGE_LENGTH,
  MAX_MONITOR_TIME_LENGTH,
  MonitorInputError,
  type MonitorNotice,
  MonitorScheduler,
  type ReminderInput,
} from './monitor-scheduler.js';

const startMs = Date.UTC(2026, 11, 4, 20);

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(startMs);
  const notices: MonitorNotice[] = [];
  const scheduler = new MonitorScheduler({ notify: (notice) => notices.push(notice) });
  return { notices, scheduler };
}

function setupManualClock() {
  let now = startMs;
  const notices: MonitorNotice[] = [];
  const wakes: { delayMs: number; run: () => void; cancel: () => void }[] = [];
  const scheduler = new MonitorScheduler({
    now: () => now,
    notify: (notice) => notices.push(notice),
    schedule(delayMs, run) {
      const cancel = vi.fn();
      wakes.push({ delayMs, run, cancel });
      return cancel;
    },
  });
  return {
    notices,
    scheduler,
    takeWake() {
      const wake = wakes.shift();
      if (!wake) throw new Error('Expected a pending wake');
      return {
        ...wake,
        runAt(elapsedMs: number) {
          now = startMs + elapsedMs;
          wake.run();
        },
      };
    },
  };
}

afterEach(() => vi.useRealTimers());

describe('MonitorScheduler', () => {
  it('delivers and completes a one-shot reminder at the requested time', () => {
    const { notices, scheduler } = setup();
    const reminder = scheduler.setReminder({ id: 'tea', after: '5s', message: 'Tea' });
    expect(reminder).toMatchObject({ status: 'active', nextRunAtMs: startMs + 5_000 });

    vi.advanceTimersByTime(4_999);
    expect(notices).toEqual([]);
    vi.advanceTimersByTime(1);

    expect(notices).toEqual([
      {
        id: 'tea',
        kind: 'reminder',
        atMs: startMs + 5_000,
        scheduledAtMs: startMs + 5_000,
        message: 'Tea',
        terminal: true,
      },
    ]);
    expect(scheduler.listMonitors('tea')).toMatchObject({
      status: 'completed',
      nextRunAtMs: null,
      lastResult: notices[0],
      history: notices,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers repeating ticks at their cadence, but not a subsequent tick at expiry', () => {
    const { notices, scheduler } = setup();
    scheduler.setReminder({ id: 'tea', every: '2s', repeat_for: '6s' });

    vi.advanceTimersByTime(6_000);

    expect(notices.map(({ kind, scheduledAtMs }) => [kind, scheduledAtMs - startMs])).toEqual([
      ['reminder', 2_000],
      ['reminder', 4_000],
      ['expired', 6_000],
    ]);
    expect(scheduler.listMonitors('tea')).toMatchObject({ status: 'expired', nextRunAtMs: null, history: notices });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers the first repeating tick at expiry before expiring', () => {
    const { notices, scheduler } = setup();
    scheduler.setReminder({ id: 'tea', every: '3s', repeat_for: '3s' });

    vi.runAllTimers();

    expect(notices.map(({ kind, scheduledAtMs }) => [kind, scheduledAtMs - startMs])).toEqual([
      ['reminder', 3_000],
      ['expired', 3_000],
    ]);
  });

  it('coalesces missed ticks and keeps the original cadence after a late wake', () => {
    const { notices, scheduler, takeWake } = setupManualClock();
    scheduler.setReminder({ id: 'tea', every: '1000ms', repeat_for: '4200ms' });

    takeWake().runAt(3_500);
    expect(notices).toMatchObject([
      { kind: 'reminder', scheduledAtMs: startMs + 3_000, atMs: startMs + 3_500, missedTicks: 2 },
    ]);
    const next = takeWake();
    expect(next.delayMs).toBe(500);
    next.runAt(4_000);

    expect(scheduler.listMonitors('tea')).toMatchObject({ status: 'active', nextRunAtMs: null });
    expect(takeWake().delayMs).toBe(200);
  });

  it('still delivers a one-shot reminder if the runtime wakes a little late', () => {
    const { notices, scheduler, takeWake } = setupManualClock();
    scheduler.setReminder({ id: 'tea', after: '5s' });

    takeWake().runAt(5_001);

    expect(notices).toMatchObject([{ kind: 'reminder', scheduledAtMs: startMs + 5_000, atMs: startMs + 5_001 }]);
  });

  it('expires a repeating reminder instead of replaying a missed tick after expiry', () => {
    const { notices, scheduler, takeWake } = setupManualClock();
    scheduler.setReminder({ id: 'tea', every: '4s', repeat_for: '5s' });

    takeWake().runAt(5_001);

    expect(notices).toMatchObject([{ kind: 'expired', scheduledAtMs: startMs + 5_000, atMs: startMs + 5_001 }]);
  });

  it('does not emit before an absolute time with a zone offset', () => {
    const { notices, scheduler } = setup();
    scheduler.setReminder({ id: 'tea', at: '2026-12-04T14:01:30-06:00' });

    vi.advanceTimersByTime(89_999);
    expect(notices).toEqual([]);
    vi.advanceTimersByTime(1);

    expect(notices).toMatchObject([{ kind: 'reminder', scheduledAtMs: startMs + 90_000 }]);
  });

  it('supports delays beyond the maximum host timer delay without delivering early', () => {
    const { notices, scheduler } = setup();
    scheduler.setReminder({ id: 'tea', after: '30d' });
    const duration = 30 * 86_400_000;

    vi.advanceTimersByTime(duration - 1);
    expect(notices).toEqual([]);
    vi.advanceTimersByTime(1);

    expect(notices).toMatchObject([{ kind: 'reminder', scheduledAtMs: startMs + duration }]);
  });

  it('rejects duplicate active IDs but allows reuse after stopping without stale delivery', () => {
    const { notices, scheduler, takeWake } = setupManualClock();
    scheduler.setReminder({ id: 'tea', after: '5s', message: 'old' });
    const previous = takeWake();
    expect(() => scheduler.setReminder({ id: 'tea', every: '10s', repeat_for: '10s' })).toThrow(MonitorInputError);
    expect(scheduler.stopMonitor('tea')).toMatchObject({ status: 'stopped' });
    expect(scheduler.stopMonitor('tea')).toBeUndefined();
    expect(previous.cancel).toHaveBeenCalledOnce();
    scheduler.setReminder({ id: 'tea', after: '10s', message: 'new' });

    previous.runAt(5_000);
    expect(notices).toEqual([]);
    takeWake().runAt(10_000);

    expect(notices).toMatchObject([{ kind: 'reminder', message: 'new' }]);
    expect(scheduler.listMonitors('tea')?.history).toEqual(notices);
  });

  it('clears reminders and their history on shutdown and ignores an already queued timer', () => {
    const { notices, scheduler, takeWake } = setupManualClock();
    scheduler.setReminder({ id: 'ended', after: '1s' });
    takeWake().runAt(1_000);
    scheduler.setReminder({ id: 'active', after: '5s' });
    const pending = takeWake();

    scheduler.shutdown();
    pending.runAt(6_000);

    expect(pending.cancel).toHaveBeenCalledOnce();
    expect(scheduler.listMonitors()).toEqual([]);
    expect(notices).toMatchObject([{ id: 'ended' }]);
    expect(() => scheduler.setReminder({ id: 'new', after: '5s' })).toThrow(MonitorInputError);
  });

  it('bounds the active registry and terminal records independently', () => {
    const { scheduler } = setup();
    for (let i = 0; i < MAX_ACTIVE_MONITORS; i++) {
      scheduler.setReminder({ id: `active-${i}`, after: '1s' });
    }
    expect(() => scheduler.setReminder({ id: 'extra', after: '1s' })).toThrow(MonitorInputError);
    for (let i = 0; i <= MAX_ACTIVE_MONITORS; i++) {
      scheduler.stopMonitor(`active-${i}`);
      scheduler.setReminder({ id: `ended-${i}`, after: '1ms' });
      vi.advanceTimersByTime(1);
    }

    const listed = scheduler.listMonitors();
    expect(listed).toHaveLength(64);
    expect(listed[0]).not.toHaveProperty('history');
    expect(scheduler.listMonitors('ended-0')).toBeUndefined();
    expect(scheduler.listMonitors(`ended-${MAX_ACTIVE_MONITORS}`)).toMatchObject({ status: 'completed' });
  });

  it('bounds per-reminder history and does not expose mutable scheduler state', () => {
    const { scheduler } = setup();
    scheduler.setReminder({ id: 'tea', every: '1s', repeat_for: '25s' });
    vi.advanceTimersByTime(20_000);
    const snapshot = scheduler.listMonitors('tea');
    expect(snapshot?.history).toHaveLength(16);
    expect(snapshot?.history[0]).toMatchObject({ atMs: startMs + 5_000 });
    vi.advanceTimersByTime(1_000);

    expect(scheduler.listMonitors('tea')?.history[0]).toMatchObject({ atMs: startMs + 6_000 });
    expect(snapshot?.history[0]).toMatchObject({ atMs: startMs + 5_000 });
  });

  const invalidInputs: Partial<ReminderInput>[] = [
    { id: '' },
    { id: ' '.repeat(5) },
    { id: 'a'.repeat(MAX_MONITOR_ID_LENGTH + 1) },
    { message: 'a'.repeat(MAX_MONITOR_MESSAGE_LENGTH + 1) },
    { after: undefined },
    { every: '2s' },
    { after: '0s' },
    { after: '-1s' },
    { after: '1.5s' },
    { after: '1w' },
    { after: undefined, every: '999ms' },
    { after: '1s\n' },
    { after: `${'0'.repeat(MAX_MONITOR_TIME_LENGTH)}1s` },
    { after: undefined, at: '2026-12-04T20:00:05' },
    { after: undefined, at: '2026-11-31T20:00:05Z' },
    { after: undefined, at: '2026-12-04T19:59:59Z' },
    { after: undefined, at: '2026-12-04T20:00:05+24:30' },
    { after: undefined, every: '1s' },
    { repeat_for: '5s' },
    { after: undefined, every: '5s', repeat_for: '2s' },
    { after: '9007199254740992ms' },
    { after: '8640000000000000ms' },
    { after: undefined, every: '1s', repeat_for: '8640000000000000ms' },
  ];
  it.each(invalidInputs.map((fields, index) => [index, fields] as const))(
    'rejects invalid input %i without registering a timer',
    (_, fields) => {
      const { scheduler } = setup();
      expect(() => scheduler.setReminder({ id: 'tea', after: '5s', ...fields })).toThrow(MonitorInputError);
      expect(scheduler.listMonitors()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('resumes a restored repeating reminder at its next scheduled tick instead of catching up', () => {
    const { scheduler } = setup();
    const plan = {
      id: 'stretch',
      type: 'reminder',
      trigger: { kind: 'every', durationMs: 60_000 },
      registeredAtMs: startMs - 150_000,
      expiresAtMs: startMs + 600_000,
    } as const;

    expect(scheduler.restoreReminder(plan)).toMatchObject({ status: 'active', nextRunAtMs: startMs + 30_000 });
  });
});
