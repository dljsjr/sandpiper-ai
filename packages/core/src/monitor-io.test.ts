import { describe, expect, it } from 'vitest';
import { createTestChild, createTestHost } from '../../../devtools/testing/test-host.js';
import type { Host } from './host.js';
import { createMonitorIO, parseMonitorIOArgs } from './monitor-io.js';
import type { MonitorIOName } from './monitor-script.js';

describe('monitor I/O arguments', () => {
  it('parses positional calls without running any host I/O', () => {
    expect(parseMonitorIOArgs('exec', ['tool', ['literal;arg'], { timeoutMs: 15 }])).toEqual({
      name: 'exec',
      command: 'tool',
      args: ['literal;arg'],
      timeoutMs: 15,
    });
    expect(parseMonitorIOArgs('read', ['notes.txt'])).toEqual({ name: 'read', path: 'notes.txt' });
    expect(parseMonitorIOArgs('exec', ['tool', null, { timeoutMs: 23 }])).toMatchObject({ args: [], timeoutMs: 23 });
  });

  it.each([
    () => parseMonitorIOArgs('exec', { command: 'tool' }),
    () => parseMonitorIOArgs('exec', ['tool', ['\0']]),
    () => parseMonitorIOArgs('exec', ['tool', [], { shell: true }]),
    () => parseMonitorIOArgs('exec', ['tool', [], { timeoutMs: 1.5 }]),
    () => parseMonitorIOArgs('exec', ['tool', [], { timeoutMs: 2 ** 31 }]),
    () => parseMonitorIOArgs('read', ['one', 'two']),
    () => parseMonitorIOArgs('http', ['file:///tmp/secret']),
    () => parseMonitorIOArgs('http', ['https:////example.test/']),
    () => parseMonitorIOArgs('http', ['https://@example.test/']),
    () => parseMonitorIOArgs('http', ['https://user:pass@example.test/']),
    () => parseMonitorIOArgs('http', ['https://example.test/', { method: 'CONNECT' }]),
    () => parseMonitorIOArgs('http', ['https://example.test/', { body: 'not allowed with GET' }]),
    () => parseMonitorIOArgs('http', ['https://example.test/', { redirect: 'follow' }]),
    () => parseMonitorIOArgs('http', ['https://example.test/', { headers: new Date() }]),
    () => parseMonitorIOArgs('http', ['https://example.test/', { headers: { Host: 'other.test' } }]),
    () => parseMonitorIOArgs('http', ['https://example.test/', { headers: { key: 'one', KEY: 'two' } }]),
    () => parseMonitorIOArgs('http', ['https://example.test/', { headers: { X: { env: 'X', value: 'literal' } } }]),
    () => parseMonitorIOArgs('http', ['https://example.test/', { headers: { X: 'text\r\nY: injected' } }]),
  ])('rejects malformed or unsupported calls', (call) => {
    expect(call).toThrow(TypeError);
  });
});

const signal = () => new AbortController().signal;

function testIO(host: Host) {
  const dispatch = createMonitorIO(host, host.cwd);
  return (name: MonitorIOName, args: unknown, signal: AbortSignal) => dispatch(parseMonitorIOArgs(name, args), signal);
}

it('resolves credential references from the latest host environment without exposing request headers', async () => {
  const fixture = createTestHost({ env: { TOKEN: 'old' } });
  const io = testIO(fixture.host);
  fixture.route('https://example.test/', () => new Response('{"ok":true}', { status: 201 }));
  fixture.host.env.TOKEN = 'synthetic-token';
  await expect(
    io(
      'http',
      [
        'https://example.test/',
        { method: 'POST', headers: { Authorization: { env: 'TOKEN', prefix: 'Bearer ' } }, body: 'request' },
      ],
      signal(),
    ),
  ).resolves.toEqual({ status: 201, body: '{"ok":true}' });
  expect(fixture.requests).toHaveLength(1);
  const [request] = fixture.requests;
  expect(request?.redirect).toBe('error');
  expect(request?.headers.get('authorization')).toBe('Bearer synthetic-token');
  expect(await request?.text()).toBe('request');
});

it('does not send requests with missing or malformed credential references', async () => {
  const fixture = createTestHost({ env: { INJECTED: 'fake\r\nOther: no' } });
  const io = testIO(fixture.host);
  const url = 'https://example.test/';
  for (const env of ['MISSING', 'INJECTED']) {
    await expect(io('http', [url, { headers: { Authorization: { env } } }], signal())).rejects.toBeInstanceOf(Error);
  }
  expect(fixture.requests).toHaveLength(0);
});

it('omits request details from network errors', async () => {
  const fixture = createTestHost({ env: { TOKEN: 'synthetic-token' } });
  const io = testIO(fixture.host);
  const url = 'https://example.test/?q=private-query';
  fixture.route(url, (request) => {
    throw new Error(`${request.url}: ${request.headers.get('authorization')}`);
  });
  const result = io('http', [url, { headers: { Authorization: { env: 'TOKEN' } } }], signal());
  await expect(result).rejects.not.toThrow(/private-query|synthetic-token/);
  await expect(result).rejects.not.toHaveProperty('cause');
});

it('cancels a stalled response stream when the caller aborts', async () => {
  const fixture = createTestHost();
  const io = testIO(fixture.host);
  const controller = new AbortController();
  const cancel = Promise.withResolvers<void>();
  const pulled = Promise.withResolvers<void>();
  fixture.route(
    'https://example.test/',
    () =>
      new Response(
        new ReadableStream({
          pull() {
            pulled.resolve();
          },
          cancel: () => cancel.resolve(),
        }),
      ),
  );
  const response = io('http', ['https://example.test/'], controller.signal);
  await pulled.promise;
  controller.abort();
  await expect(response).rejects.toBeInstanceOf(Error);
  await cancel.promise;
});

it('cancels children and releases shutdown hooks after output overflow', async () => {
  const fixture = createTestHost({ env: { PROBE: 'isolated' } });
  const child = createTestChild(1234);
  fixture.child('tool', ['unsafe;$literal'], child.process);
  const io = testIO(fixture.host);
  const result = io('exec', ['tool', ['unsafe;$literal']], signal());
  expect(fixture.spawns).toMatchObject([
    { options: { cwd: fixture.host.cwd, stdin: 'ignore', processGroup: true, env: { PROBE: 'isolated' } } },
  ]);
  expect(fixture.exitHandlerCount).toBe(1);
  child.output('stdout', Buffer.alloc(128 * 1024));
  child.output('stderr', Buffer.alloc(128 * 1024 + 1));
  await expect(result).rejects.toBeInstanceOf(RangeError);
  expect(child.signals).toEqual(['SIGKILL']);
  expect(child.disposed).toBe(true);
  expect(fixture.exitHandlerCount).toBe(0);
});

it('rejects exec on Windows rather than running an uncontained process', async () => {
  const fixture = createTestHost({ platform: 'win32' });
  const io = testIO(fixture.host);
  await expect(io('exec', ['tool'], signal())).rejects.toThrow('POSIX');
  expect(fixture.spawns).toHaveLength(0);
});

it('closes pipes on a failed signal and keeps the group for a shutdown retry', async () => {
  const fixture = createTestHost();
  const child = createTestChild(1234);
  let fail = true;
  fixture.child('tool', [], {
    ...child.process,
    kill(signal) {
      if (fail) throw new Error('Simulated signal failure');
      return child.process.kill(signal);
    },
  });
  const io = testIO(fixture.host);
  const result = io('exec', ['tool'], signal());
  child.output('stdout', Buffer.alloc(256 * 1024 + 1));
  await expect(result).rejects.toBeInstanceOf(Error);
  expect(child.stdioClosed).toBe(true);
  expect(child.disposed).toBe(false);
  expect(fixture.exitHandlerCount).toBe(1);
  fail = false;
  fixture.exit();
  expect(child.signals).toEqual(['SIGKILL']);
  expect(child.disposed).toBe(true);
  expect(fixture.exitHandlerCount).toBe(0);
});

it('does not start a command after cancellation', async () => {
  const fixture = createTestHost();
  const io = testIO(fixture.host);
  const controller = new AbortController();
  controller.abort();
  await expect(io('exec', ['tool'], controller.signal)).rejects.toBeInstanceOf(Error);
  expect(fixture.spawns).toHaveLength(0);
  expect(fixture.exitHandlerCount).toBe(0);
});

it('still caps pending filesystem operations after their callers abort', async () => {
  const fixture = createTestHost();
  const pending: Array<PromiseWithResolvers<never>> = [];
  const io = createMonitorIO(fixture.host, fixture.host.cwd, () => {
    const operation = Promise.withResolvers<never>();
    pending.push(operation);
    return operation.promise;
  });
  try {
    for (let i = 0; i < 5; i++) {
      const controller = new AbortController();
      const attempt = io({ name: 'read', path: 'file' }, controller.signal);
      controller.abort();
      await expect(attempt).rejects.toBeInstanceOf(Error);
    }
    expect(pending).toHaveLength(4);
  } finally {
    for (const operation of pending) operation.reject(new Error('Test open completed'));
  }
});

it('kills and closes running children during host shutdown', async () => {
  const fixture = createTestHost();
  const child = createTestChild(1234);
  fixture.child('tool', [], child.process);
  const io = testIO(fixture.host);
  const result = io('exec', ['tool'], signal());
  fixture.exit();
  await expect(result).rejects.toBeInstanceOf(Error);
  expect(child.signals).toEqual(['SIGKILL']);
  expect(child.disposed).toBe(true);
  expect(fixture.exitHandlerCount).toBe(0);
});
