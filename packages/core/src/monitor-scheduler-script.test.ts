import { afterEach, describe, expect, it, vi } from 'vitest';
import { MonitorInputError, type MonitorNotice, MonitorScheduler } from './monitor-scheduler.js';
import type { MonitorProgram, OpenMonitorSource } from './monitor-script.js';

const start = Date.UTC(2026, 11, 4, 20);

function setup(onChange?: () => void) {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const notices: MonitorNotice[] = [];
  const onActivate = vi.fn();
  const scheduler = new MonitorScheduler({ notify: (notice) => notices.push(notice), onActivate, onChange });
  const preflight = vi.fn<MonitorProgram['preflight']>().mockResolvedValue(['advisory']);
  const run = vi.fn<MonitorProgram['run']>().mockResolvedValue({ result: { kind: 'quiet' }, state: {} });
  return { scheduler, notices, onActivate, program: { preflight, run } };
}

afterEach(() => vi.useRealTimers());

describe('script runs', () => {
  it('publishes changes to the next run and last result even when a handler stays quiet', async () => {
    const onChange = vi.fn(() => scheduler.listMonitors('poll'));
    const { scheduler, program, notices } = setup(onChange);
    await scheduler.startMonitor({ id: 'poll', every: '1s', expires_after: '10s' }, program, vi.fn());
    onChange.mockClear();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(onChange.mock.results.at(-1)?.value).toMatchObject({
      status: 'active',
      nextRunAtMs: start + 2_000,
      lastResult: { kind: 'quiet' },
    });
    expect(notices).toEqual([]);
  });

  it('coalesces occupied ticks, preserves cadence and sends just one final notice for done()', async () => {
    const { scheduler, program, notices } = setup();
    const first = Promise.withResolvers<Awaited<ReturnType<MonitorProgram['run']>>>();
    program.run
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ state: {}, result: { kind: 'done', summary: 'complete', data: false } });
    await scheduler.startMonitor({ id: 'poll', every: '1s', expires_after: '10s' }, program, vi.fn());
    await vi.advanceTimersByTimeAsync(3_500);
    expect(program.run).toHaveBeenCalledTimes(1);
    first.resolve({ state: { seen: true }, result: { kind: 'notify', summary: 'changed' } });
    await vi.advanceTimersByTimeAsync(499);
    expect(program.run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(program.run.mock.calls[1]?.slice(0, 2)).toEqual([
      { kind: 'tick', scheduledAtMs: start + 4_000, missedTicks: 2 },
      { seen: true },
    ]);
    expect(notices).toMatchObject([
      { kind: 'notify', message: 'changed' },
      { kind: 'completed', message: 'complete', dataJson: 'false', missedTicks: 2, terminal: true },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('finishes a failed one-shot at its scheduled time rather than awaiting more failures', async () => {
    const { scheduler, program, notices } = setup();
    program.run.mockRejectedValue(new Error('invalid input'));
    await scheduler.startMonitor(
      { id: 'task', at: new Date(start + 1_000).toISOString(), expires_after: '2s' },
      program,
      vi.fn(),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(program.run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(notices).toMatchObject([{ kind: 'failure', terminal: true, failuresInRow: 1 }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps recent structured data in per-ID history, not in bulk rows, within a byte budget', async () => {
    const { scheduler, program } = setup();
    const data = 'x'.repeat(12_000);
    program.run.mockResolvedValue({ result: { kind: 'notify', summary: 'update', data }, state: {} });
    await scheduler.startMonitor({ id: 'poll', every: '1s', expires_after: '1m' }, program, vi.fn());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(
      scheduler.listMonitors('poll')?.history.map((event) => [event.scheduledAtMs - start, event.dataJson]),
    ).toEqual([
      [4_000, JSON.stringify(data)],
      [5_000, JSON.stringify(data)],
    ]);
    expect(scheduler.listMonitors()[0]?.lastResult).not.toHaveProperty('dataJson');
  });

  it('rolls back state on errors, resets the streak on success, and wakes only on the third consecutive failure', async () => {
    const { scheduler, program, notices } = setup();
    const states: unknown[] = [];
    let attempt = 0;
    program.run.mockImplementation(async (_invocation, state) => {
      states.push(state.attempt ?? null);
      state.attempt = ++attempt;
      if (attempt !== 2) throw new Error('bad input');
      return { state, result: { kind: 'quiet' } };
    });
    await scheduler.startMonitor({ id: 'poll', every: '1s', expires_after: '20s' }, program, vi.fn());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(states).toEqual([null, null, 2, 2, 2]);
    expect(notices).toMatchObject([{ kind: 'failure', failuresInRow: 3, message: 'bad input', terminal: true }]);
    expect(scheduler.listMonitors('poll')).toMatchObject({
      status: 'failed',
      failuresInRow: 3,
      history: [
        { kind: 'failure', failuresInRow: 1 },
        { kind: 'quiet' },
        { kind: 'failure', failuresInRow: 1 },
        { kind: 'failure', failuresInRow: 2 },
        { kind: 'failure', failuresInRow: 3 },
      ],
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('push monitors', () => {
  it.each(['stop', 'shutdown', 'done', 'expiry'] as const)(
    'detaches before closing on %s; reports close failures without duplicate or stale wakes',
    async (reason) => {
      const { scheduler, program, notices } = setup();
      const close = vi.fn<() => string>();
      const open = vi.fn<OpenMonitorSource>((_source, sink, signal) => {
        close.mockImplementation(() => {
          expect(signal.aborted).toBe(false);
          sink.event({ type: 'file', event: 'change', path: 'late' });
          sink.end('stale');
          return 'Could not stop process (EPERM)';
        });
        return close;
      });
      program.run.mockResolvedValue({ state: {}, result: { kind: 'done', summary: 'OK', data: 7 } });
      await scheduler.startMonitor(
        { id: 'watch', source: { type: 'file', path: 'fake' }, expires_after: '10ms' },
        program,
        open,
      );
      if (reason === 'stop')
        expect(scheduler.stopMonitor('watch')).toMatchObject({
          status: 'failed',
          lastResult: { kind: 'failure', message: 'Could not stop process (EPERM)' },
        });
      if (reason === 'shutdown') scheduler.shutdown();
      if (reason === 'done') open.mock.calls[0]?.[1].event({ type: 'file', event: 'change', path: 'first' });
      await vi.advanceTimersByTimeAsync(10);
      expect(close).toHaveBeenCalledTimes(1);
      expect(open.mock.calls[0]?.[2].aborted).toBe(true);
      expect(program.run).toHaveBeenCalledTimes(reason === 'done' ? 1 : 0);
      if (reason === 'done' || reason === 'expiry')
        expect(notices).toMatchObject([
          {
            kind: 'failure',
            endedBy: reason === 'done' ? 'completed' : 'expired',
            cleanupError: 'Could not stop process (EPERM)',
            ...(reason === 'done' ? { message: 'OK', dataJson: '7' } : {}),
          },
        ]);
      else expect(notices).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('drops oldest events by UTF-8 JSON size even below the batch count limit', async () => {
    const { scheduler, program } = setup();
    const open = vi.fn<OpenMonitorSource>();
    const first = Promise.withResolvers<Awaited<ReturnType<MonitorProgram['run']>>>();
    program.run.mockReturnValueOnce(first.promise);
    await scheduler.startMonitor(
      { id: 'feed', source: { type: 'sse', url: 'https://unused.test' }, expires_after: '1h' },
      program,
      open,
    );
    const sink = open.mock.calls[0]?.[1];
    if (!sink) throw new Error('Expected an open source');
    const event = { type: 'sse', event: 'message', id: '0', data: '' } as const;
    sink.event(event);
    // Each 64 KiB frame encodes to a little over 128 KiB when JSON escapes its quotes.
    const data = '"'.repeat(64 * 1024);
    for (let i = 1; i <= 10; i++) sink.event({ ...event, id: String(i), data });
    first.resolve({ state: {}, result: { kind: 'quiet' } });
    await vi.advanceTimersByTimeAsync(0);
    const input = program.run.mock.calls[1]?.[0];
    expect(input).toMatchObject({ kind: 'event', dropped: 3 });
    if (input?.kind !== 'event') throw new Error('Expected queued events');
    expect(input.events).toHaveLength(7);
    expect(input.events[0]).toMatchObject({ id: '4' });
    scheduler.shutdown();
  });

  it.each(['done', 'notify', 'quiet', 'failure'] as const)(
    'combines a source error with its final %s result in one failed wake',
    async (result) => {
      const { scheduler, program, notices } = setup();
      const run = Promise.withResolvers<Awaited<ReturnType<MonitorProgram['run']>>>();
      program.run.mockReturnValue(run.promise);
      const open = vi.fn<OpenMonitorSource>();
      await scheduler.startMonitor(
        { id: 'stream', source: { type: 'process', command: 'ignored' }, expires_after: '1h' },
        program,
        open,
      );
      const sink = open.mock.calls[0]?.[1];
      if (!sink) throw new Error('Expected an open source');
      sink.event({ type: 'process', stream: 'stderr', line: 'last line' });
      sink.end('Source exited nonzero');
      if (result === 'failure') run.reject(new Error('Handler failed'));
      else
        run.resolve({
          state: {},
          result: result === 'quiet' ? { kind: 'quiet' } : { kind: result, summary: 'Handler summary', data: 42 },
        });
      await vi.advanceTimersByTimeAsync(0);
      expect(notices).toMatchObject([
        {
          kind: 'failure',
          terminal: true,
          sourceError: 'Source exited nonzero',
          handlerResult: result,
          ...(result === 'failure'
            ? { message: 'Handler failed' }
            : result === 'quiet'
              ? {}
              : { message: 'Handler summary', dataJson: '42' }),
        },
      ]);
      expect(scheduler.listMonitors('stream')?.status).toBe('failed');
    },
  );

  it.each(['expiry', 'stop', 'shutdown'] as const)(
    'aborts source and in-flight handler on %s; queued events and stale completions cannot affect a replacement',
    async (reason) => {
      const { scheduler, program, notices } = setup();
      const run = Promise.withResolvers<Awaited<ReturnType<MonitorProgram['run']>>>();
      program.run.mockReturnValueOnce(run.promise);
      const open = vi.fn<OpenMonitorSource>();
      const controller = new AbortController();
      await scheduler.startMonitor(
        { id: 'watch', source: { type: 'process', command: 'ignored' }, expires_after: '10ms' },
        program,
        open,
        controller.signal,
      );
      controller.abort(); // Tool-call cancellation no longer owns a registered monitor.
      const source = open.mock.calls[0];
      if (!source) throw new Error('Expected an open source');
      const [, sink, signal] = source;
      const event = { type: 'process', stream: 'stdout', line: 'event' } as const;
      sink.event(event);
      sink.event(event);
      if (reason === 'expiry') await vi.advanceTimersByTimeAsync(10);
      if (reason === 'stop') scheduler.stopMonitor('watch');
      if (reason === 'shutdown') scheduler.shutdown();
      expect(signal.aborted).toBe(true);
      expect(program.run.mock.calls[0]?.[2].aborted).toBe(true);
      if (reason !== 'shutdown') scheduler.setReminder({ id: 'watch', after: '1s' });
      run.resolve({ state: {}, result: { kind: 'done', summary: 'stale' } });
      sink.event(event);
      sink.end('stale');
      await vi.advanceTimersByTimeAsync(0);
      expect(program.run).toHaveBeenCalledTimes(1);
      expect(notices.map((n) => n.kind)).toEqual(reason === 'expiry' ? ['expired'] : []);
      expect(scheduler.listMonitors('watch')?.type).toBe(reason === 'shutdown' ? undefined : 'reminder');
    },
  );

  it.each([undefined, 'Connection failed'])('reports an empty source end exactly once (error=%s)', async (error) => {
    const { scheduler, program, notices } = setup();
    const { monitor } = await scheduler.startMonitor(
      { id: 'stream', source: { type: 'process', command: 'ignored' }, expires_after: '1m' },
      program,
      (_source, sink) => {
        sink.end(error);
        sink.end(error);
      },
    );
    expect(monitor.status).toBe(error === undefined ? 'completed' : 'failed');
    expect(notices).toMatchObject([{ kind: error === undefined ? 'completed' : 'failure', terminal: true }]);
    expect(program.run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('opens only after fake validation, drains a bounded FIFO at EOF and combines the last result with completion', async () => {
    const { scheduler, program, notices, onActivate } = setup();
    const open = vi.fn<OpenMonitorSource>();
    const gate = Promise.withResolvers<Awaited<ReturnType<MonitorProgram['run']>>>();
    program.run
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce({ state: {}, result: { kind: 'notify', summary: 'finished', data: { key: 1 } } });
    const input = {
      id: 'feed',
      source: { type: 'sse', url: 'https://not-used.test', headers: { secret: 'never-show' } } as const,
      expires_after: '1m',
    };
    const registration = scheduler.startMonitor(input, program, open);
    expect(open).not.toHaveBeenCalled();
    const { monitor } = await registration;
    expect(monitor.trigger).toEqual({ kind: 'source', type: 'sse' });
    expect(program.preflight.mock.calls[0]?.[0]).toMatchObject({
      kind: 'event',
      events: [{ type: 'sse' }],
      dropped: 0,
    });
    const source = open.mock.calls[0];
    if (!source) throw new Error('Expected a source');
    const [, sink, signal] = source;
    for (let i = 0; i < 42; i++) sink.event({ type: 'sse', id: String(i), event: 'message', data: 'hi' });
    sink.end();
    expect(program.run).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledBefore(program.run);
    gate.resolve({ state: { count: 1 }, result: { kind: 'quiet' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(program.run).toHaveBeenCalledTimes(2);
    const second = program.run.mock.calls[1];
    expect(second?.[1]).toEqual({ count: 1 });
    expect(second?.[0]).toMatchObject({
      kind: 'event',
      dropped: 9,
      events: Array.from({ length: 32 }, (_, i) => ({ id: String(i + 10) })),
    });
    expect(notices).toMatchObject([
      { kind: 'completed', message: 'finished', dataJson: '{"key":1}', dropped: 9, terminal: true },
    ]);
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(JSON.stringify(scheduler.listMonitors('feed'))).not.toContain('never-show');
  });
});

describe('script registration', () => {
  it.each([
    { after: '2s', expires_after: '2s' },
    { every: '500ms', expires_after: '10s' },
    { every: '1s', source: { type: 'file', path: 'both' } as const, expires_after: '10s' },
  ])('rejects invalid schedules before any preflight or source acquisition', async (fields) => {
    const { scheduler, program } = setup();
    const open = vi.fn<OpenMonitorSource>();
    await expect(scheduler.startMonitor({ id: 'bad', ...fields }, program, open)).rejects.toThrow(MonitorInputError);
    expect(program.preflight).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(scheduler.listMonitors()).toEqual([]);
  });

  it('discards new source events if acquisition fails, preserving the old generation and its pending wake', async () => {
    const { scheduler, program, onActivate } = setup();
    scheduler.setReminder({ id: 'reuse', after: '1ms' });
    await vi.advanceTimersByTimeAsync(1);
    const open = vi.fn<OpenMonitorSource>((_source, sink) => {
      sink.event({ type: 'file', event: 'change', path: 'x' });
      throw new Error('Cannot open source');
    });
    await expect(
      scheduler.startMonitor({ id: 'reuse', source: { type: 'file', path: 'x' }, expires_after: '5s' }, program, open),
    ).rejects.toThrow(MonitorInputError);
    expect(scheduler.listMonitors('reuse')).toMatchObject({ type: 'reminder', status: 'completed' });
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[2].aborted).toBe(true);
    expect(program.run).not.toHaveBeenCalled();
  });

  it('hides but preserves prior terminal history while testing the replacement', async () => {
    const { scheduler, program, onActivate } = setup();
    const input = { id: 'retry', after: '1ms' };
    scheduler.setReminder(input);
    await vi.advanceTimersByTimeAsync(1);
    const pending = Promise.withResolvers<readonly string[]>();
    program.preflight.mockReturnValueOnce(pending.promise);
    const registering = scheduler.startMonitor({ ...input, expires_after: '1s' }, program, vi.fn());
    expect(scheduler.listMonitors().map((row) => [row.id, row.status])).toEqual([['retry', 'validating']]);
    pending.reject(new Error('Invalid handler'));
    await expect(registering).rejects.toThrow(MonitorInputError);
    expect(scheduler.listMonitors('retry')).toMatchObject({ type: 'reminder', status: 'completed' });
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['stop', 'cancel', 'expiry', 'shutdown'] as const)(
    'aborts a stuck preflight on %s without touching its replacement',
    async (reason) => {
      const { scheduler, program, notices, onActivate } = setup();
      const pending = Promise.withResolvers<readonly string[]>();
      program.preflight.mockReturnValue(pending.promise);
      const controller = new AbortController();
      const input = { id: 'wait', source: { type: 'file', path: 'never-open' } as const, expires_after: '50ms' };
      const open = vi.fn();
      const registration = scheduler.startMonitor(input, program, open, controller.signal);
      const failed = expect(registration).rejects.toThrow(reason === 'cancel' ? DOMException : MonitorInputError);
      if (reason === 'stop') scheduler.stopMonitor(input.id);
      if (reason === 'cancel') controller.abort();
      if (reason === 'expiry') await vi.advanceTimersByTimeAsync(50);
      if (reason === 'shutdown') scheduler.shutdown();
      expect(program.preflight.mock.calls[0]?.[1].aborted).toBe(true);
      if (reason !== 'shutdown') scheduler.setReminder({ id: input.id, after: '1s' });
      await failed;
      pending.resolve([]);
      await Promise.resolve();
      expect(open).not.toHaveBeenCalled();
      expect(program.run).not.toHaveBeenCalled();
      expect(onActivate.mock.calls).toEqual(reason === 'shutdown' ? [] : [['wait']]);
      expect(notices).toEqual([]);
      expect(scheduler.listMonitors('wait')?.type).toBe(reason === 'shutdown' ? undefined : 'reminder');
    },
  );

  it('reserves its ID while validating, then schedules an elapsed delay without performing a live preflight', async () => {
    const { scheduler, notices, program, onActivate } = setup();
    const validation = Promise.withResolvers<readonly string[]>();
    program.preflight.mockReturnValue(validation.promise);
    const registration = scheduler.startMonitor({ id: 'tea', after: '1ms', expires_after: '5s' }, program, vi.fn());
    expect(program.preflight.mock.calls[0]?.[0]).toEqual({
      kind: 'tick',
      scheduledAtMs: 1_700_000_000_000,
      missedTicks: 0,
    });
    expect(scheduler.listMonitors('tea')?.status).toBe('validating');
    expect(() => scheduler.setReminder({ id: 'tea', after: '1s' })).toThrow(MonitorInputError);
    await vi.advanceTimersByTimeAsync(50);
    expect(program.run).not.toHaveBeenCalled();
    expect(onActivate).not.toHaveBeenCalled();
    validation.resolve(['advisory']);
    await expect(registration).resolves.toMatchObject({
      warnings: ['advisory'],
      monitor: { type: 'script', status: 'active' },
    });
    expect(onActivate).toHaveBeenCalledExactlyOnceWith('tea');
    expect(program.run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(program.run.mock.calls[0]?.[0]).toEqual({ kind: 'tick', scheduledAtMs: start + 1, missedTicks: 0 });
    expect(notices).toMatchObject([{ kind: 'completed', terminal: true }]);
  });
});
