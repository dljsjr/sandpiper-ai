import { expect, it, vi } from 'vitest';
import { createTestChild, createTestHost } from '../../../devtools/testing/test-host.js';
import type { MonitorEvent, MonitorSource } from './monitor-script.js';
import { createMonitorSourceOpener } from './monitor-source.js';

it('frames split UTF-8 on each process stream and flushes trailing lines before ending', () => {
  const fixture = createTestHost();
  const child = createTestChild(42);
  fixture.child('producer', ['literal $HOME'], child.process);
  const output: (MonitorEvent | 'end')[] = [];
  const controller = new AbortController();
  createMonitorSourceOpener(fixture.host, '/session/project')(
    { type: 'process', command: 'producer', args: ['literal $HOME'] },
    {
      event: (event) => output.push(event),
      end: (error) => {
        expect(error).toBeUndefined();
        output.push('end');
      },
    },
    controller.signal,
  );
  const emoji = Buffer.from('🪺');
  child.output('stdout', emoji.subarray(0, 2));
  child.output('stderr', 'warning\r');
  child.output('stdout', emoji.subarray(2));
  child.output('stderr', '\nlast from stderr');
  child.output('stdout', '\nlast from stdout');
  child.close(0);

  expect(fixture.spawns).toMatchObject([{ options: { cwd: '/session/project', processGroup: true } }]);
  expect(output).toEqual([
    { type: 'process', stream: 'stderr', line: 'warning' },
    { type: 'process', stream: 'stdout', line: '🪺' },
    { type: 'process', stream: 'stdout', line: 'last from stdout' },
    { type: 'process', stream: 'stderr', line: 'last from stderr' },
    'end',
  ]);
  expect(fixture.exitHandlerCount).toBe(0);
});

it('terminates an oversized process line without delivering a truncated event', () => {
  const fixture = createTestHost();
  const child = createTestChild(42);
  fixture.child('producer', [], child.process);
  const event = vi.fn();
  const end = vi.fn();
  createMonitorSourceOpener(fixture.host, '/session/project')(
    { type: 'process', command: 'producer' },
    { event, end },
    new AbortController().signal,
  );
  child.output('stdout', 'x'.repeat(16 * 1024));
  child.output('stdout', 'x');
  child.output('stdout', 'late\n');
  child.close(1);

  expect(event).not.toHaveBeenCalled();
  expect(end).toHaveBeenCalledExactlyOnceWith('Process stdout line exceeded 16384 bytes');
  expect(child.signals).toEqual(['SIGKILL']);
  expect(fixture.exitHandlerCount).toBe(0);
});

it('stops all process sources on host exit and ignores later producer callbacks', () => {
  const fixture = createTestHost();
  const children = [createTestChild(42), createTestChild(43)];
  const sink = { event: vi.fn(), end: vi.fn() };
  const open = createMonitorSourceOpener(fixture.host, '/session/project');
  for (const child of children) {
    fixture.child('producer', [], child.process);
    open({ type: 'process', command: 'producer' }, sink, new AbortController().signal);
    child.output('stdout', 'unterminated');
  }
  expect(fixture.exitHandlerCount).toBe(2);
  fixture.exit();
  for (const child of children) {
    child.output('stdout', '\nlate\n');
    child.close(0);
    expect(child.signals).toEqual(['SIGKILL']);
  }
  expect(sink.event).not.toHaveBeenCalled();
  expect(sink.end).not.toHaveBeenCalled();
});

it('reports an explicit process stop failure, closes stdio, and retries cleanup on host exit', () => {
  const fixture = createTestHost();
  const child = createTestChild(42);
  let attempts = 0;
  fixture.child('producer', [], {
    ...child.process,
    kill(signal) {
      if (++attempts === 1) throw Object.assign(new Error('private producer detail'), { code: 'EPERM' });
      return child.process.kill(signal);
    },
  });
  const sink = { event: vi.fn(), end: vi.fn() };
  const controller = new AbortController();
  const close = createMonitorSourceOpener(fixture.host, '/session/project')(
    { type: 'process', command: 'producer' },
    sink,
    controller.signal,
  );
  expect(close?.()).toBe('Could not stop process (EPERM)');
  expect(close?.()).toBe('Could not stop process (EPERM)');
  expect(child.stdioClosed).toBe(true);
  expect(child.disposed).toBe(false);
  expect(fixture.exitHandlerCount).toBe(1);
  controller.abort();
  child.output('stdout', 'late\n');
  fixture.exit();
  child.close(0);

  expect(attempts).toBe(2);
  expect(child.disposed).toBe(true);
  expect(child.signals).toEqual(['SIGKILL']);
  expect(sink.event).not.toHaveBeenCalled();
  expect(sink.end).not.toHaveBeenCalled();
});

it('rejects a process source without spawning on a platform without process-group cleanup', () => {
  const fixture = createTestHost({ platform: 'win32' });
  const sink = { event: vi.fn(), end: vi.fn() };
  const open = createMonitorSourceOpener(fixture.host, '/session/project');
  expect(() => open({ type: 'process', command: 'producer' }, sink, new AbortController().signal)).toThrow(/POSIX/);
  expect(fixture.spawns).toHaveLength(0);
});

it.each([
  { type: 'process', command: 'producer', args: ['🚫'.repeat(16_385)] },
  { type: 'file', path: 'bad\0path' },
  { type: 'sse', url: 'https://source.invalid/events', headers: { Authorization: { env: 'MISSING_KEY' } } },
] satisfies MonitorSource[])('rejects invalid $type input before opening a source', (source) => {
  const fixture = createTestHost();
  const sink = { event: vi.fn(), end: vi.fn() };
  const open = createMonitorSourceOpener(fixture.host, '/session/project');
  expect(() => open(source, sink, new AbortController().signal)).toThrow();
  expect(fixture.spawns).toHaveLength(0);
  expect(fixture.requests).toHaveLength(0);
  expect(sink.event).not.toHaveBeenCalled();
  expect(sink.end).not.toHaveBeenCalled();
});

it('resumes an SSE connection with its last dispatched ID and handles stream framing', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    const fixture = createTestHost({ env: { MONITOR_KEY: 'fixture-only' } });
    const url = 'https://source.invalid/events';
    const bytes = Buffer.from(
      '\ufeff: heartbeat\r\nid: 42\r\nevent: update\rdata: 🪺\rdata: second\r\r\nid: uncommitted\ndata: not delivered\n',
    );
    const split = bytes.indexOf(Buffer.from('🪺')) + 2;
    fixture.route(url, () => {
      if (fixture.requests.length > 1) return new Response(null, { status: 204 });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(bytes.subarray(0, split));
            stream.enqueue(bytes.subarray(split));
            stream.close();
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
      );
    });
    const events: MonitorEvent[] = [];
    const end = vi.fn();
    createMonitorSourceOpener(fixture.host, '/session/project')(
      { type: 'sse', url, headers: { Authorization: { env: 'MONITOR_KEY', prefix: 'Bearer ' } } },
      { event: (event) => events.push(event), end },
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect(events).toEqual([{ type: 'sse', event: 'update', id: '42', data: '🪺\nsecond' }]);
    expect(fixture.requests.map((request) => request.headers.get('last-event-id'))).toEqual([null, '42']);
    expect(fixture.requests.map((request) => request.headers.get('authorization'))).toEqual([
      'Bearer fixture-only',
      'Bearer fixture-only',
    ]);
    expect(end).toHaveBeenCalledExactlyOnceWith();
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

it('reports an SSE cursor the HTTP transport cannot preserve instead of reconnecting at a different ID', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    const fixture = createTestHost();
    const url = 'https://source.invalid/events';
    fixture.route(url, () =>
      fixture.requests.length === 1
        ? new Response('id:  phase-2 \ndata: completed\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
        : new Response(null, { status: 204 }),
    );
    const event = vi.fn();
    const end = vi.fn();
    createMonitorSourceOpener(fixture.host, '/session/project')(
      { type: 'sse', url },
      { event, end },
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fixture.requests).toHaveLength(1);
    expect(event).toHaveBeenCalledExactlyOnceWith({
      type: 'sse',
      event: 'message',
      id: ' phase-2 ',
      data: 'completed',
    });
    expect(end).toHaveBeenCalledExactlyOnceWith('SSE event ID cannot be preserved in Last-Event-ID');
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

it('lets SSE heartbeats extend the quiet timeout, then exhausts the reconnect budget without data', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    const fixture = createTestHost();
    const url = 'https://source.invalid/events';
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const cancel = vi.fn();
    fixture.route(
      url,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (value) => {
              stream = value;
            },
            cancel,
          }),
          {
            headers: { 'Content-Type': 'text/event-stream' },
          },
        ),
    );
    const event = vi.fn();
    const end = vi.fn();
    createMonitorSourceOpener(fixture.host, '/session/project')(
      { type: 'sse', url },
      { event, end },
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(29_000);
    stream?.enqueue(Buffer.from(':keepalive\n\n'));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(fixture.requests).toHaveLength(1);
    expect(cancel).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100_000);

    expect(fixture.requests).toHaveLength(4);
    expect(cancel).toHaveBeenCalledTimes(4);
    expect(event).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledExactlyOnceWith('SSE stream was quiet for 30 seconds after 3 reconnects');
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

it.each([
  [`data: ${'🪺'.repeat(4096)}`, 'SSE line exceeded 16384 bytes'],
  [`data: ${'x'.repeat(8192)}\n`.repeat(8), 'SSE event data exceeded 65536 bytes'],
])('bounds SSE payloads even without the final delimiter', async (input, error) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    const fixture = createTestHost();
    const url = 'https://source.invalid/events';
    const cancel = vi.fn();
    fixture.route(
      url,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (stream) => stream.enqueue(Buffer.from(input)),
            cancel,
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    );
    const event = vi.fn();
    const end = vi.fn();
    createMonitorSourceOpener(fixture.host, '/session/project')(
      { type: 'sse', url },
      { event, end },
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fixture.requests).toHaveLength(4);
    expect(cancel).toHaveBeenCalledTimes(4);
    expect(event).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledExactlyOnceWith(`${error} after 3 reconnects`);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

it('cancels an SSE reconnect delay without another request or a callback', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    const fixture = createTestHost();
    const url = 'https://source.invalid/events';
    fixture.route(url, () => new Response('retry: 4000\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
    const event = vi.fn();
    const end = vi.fn();
    createMonitorSourceOpener(fixture.host, '/session/project')(
      { type: 'sse', url },
      { event, end },
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(3999);
    expect(fixture.requests).toHaveLength(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fixture.requests).toHaveLength(1);
    expect(event).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});
