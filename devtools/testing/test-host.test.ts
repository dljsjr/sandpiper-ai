import { expect, it } from 'vitest';
import { createTestChild, createTestHost } from './test-host.js';

it('keeps environment, clock, exit hooks and exit code isolated', () => {
  const first = createTestHost({ env: { FIXTURE: 'seed' }, now: 10 });
  const second = createTestHost();
  first.host.env.FIXTURE = 'changed';
  first.setTime(42);
  first.host.setExitCode(3);
  first.host.setTitle('new title');
  const called: string[] = [];
  first.host.onExit(() => called.push('first'));
  first.host.onExit(() => called.push('disposed'))();
  second.host.onExit(() => called.push('second'));
  first.exit();

  expect(first.host.env).toEqual({ FIXTURE: 'changed' });
  expect(second.host.env).toEqual({});
  expect(first.host.now()).toBe(42);
  expect(second.host.now()).toBe(0);
  expect(first.exitCode).toBe(3);
  expect(second.exitCode).toBeUndefined();
  expect(first.title).toBe('new title');
  expect(called).toEqual(['first']);
});

it('scripts command results by executable and argument list and records call options', async () => {
  const fake = createTestHost();
  fake.command('tool', ['arg'], { exitCode: 8 });
  fake.command('tool', ['arg'], { stdout: 'next' });

  await expect(fake.host.run('tool', ['arg'], { cwd: '/sandbox', timeoutMs: 12 })).resolves.toEqual({
    exitCode: 8,
    signal: null,
    stdout: '',
    stderr: '',
  });
  await expect(fake.host.run('tool', ['arg'])).resolves.toMatchObject({ exitCode: 0, stdout: 'next' });
  await expect(fake.host.run('tool', ['arg'])).rejects.toBeInstanceOf(Error);
  expect(fake.commands).toEqual([
    { command: 'tool', args: ['arg'], options: { cwd: '/sandbox', timeoutMs: 12 } },
    { command: 'tool', args: ['arg'], options: {} },
    { command: 'tool', args: ['arg'], options: {} },
  ]);
});

it('dispatches fetch through the script and records the request, without a real network fallback', async () => {
  const fake = createTestHost();
  fake.route('https://example.test/path', (request) => new Response(request.method));
  const response = await fake.host.fetch(new URL('https://example.test/path'), { method: 'POST' });
  expect(await response.text()).toBe('POST');
  expect(fake.requests.map(({ url, method }) => ({ url, method }))).toEqual([
    { url: 'https://example.test/path', method: 'POST' },
  ]);
  await expect(fake.host.fetch('https://unscripted.test')).rejects.toBeInstanceOf(Error);
});

it('records spawn and exposes output, errors, close, and signals through a controlled child', () => {
  const fake = createTestHost({ pid: 7 });
  const child = createTestChild(12);
  fake.child('tool', ['arg'], child.process);
  const process = fake.host.spawn('tool', ['arg'], { env: { TOKEN: 'sample' } });
  const result: unknown[] = [];
  process.onSpawn(() => result.push('spawn'));
  process.onOutput('stderr', (data) => result.push(data.toString()));
  process.onClose((code, signal) => result.push([code, signal]));
  child.start();
  child.output('stderr', 'fixture');
  process.kill('SIGINT');
  child.close(null, 'SIGINT');

  expect(fake.spawns).toEqual([{ command: 'tool', args: ['arg'], options: { env: { TOKEN: 'sample' } } }]);
  expect(process.pid).toBe(12);
  expect(child.signals).toEqual(['SIGINT']);
  expect(result).toEqual(['spawn', 'fixture', [null, 'SIGINT']]);
  expect(fake.host.isProcessAlive(7)).toBe(true);
  expect(fake.host.isProcessAlive(12)).toBe(false);
  expect(() => fake.host.spawn('unscripted', [], {})).toThrow(Error);
});
