import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createNodeHost } from './node-host.js';

const host = createNodeHost();

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(host.tmpDir, 'sandpiper-node-host-'));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return path;
}

it('runs a command directly in the supplied directory and environment, returning nonzero exits', async () => {
  const cwd = await temporaryDirectory();
  const result = await host.run(
    process.execPath,
    [
      '-e',
      'console.log(JSON.stringify([process.cwd(), process.env.HOST_PROBE, process.argv.at(-1)])); console.error("detail"); process.exit(7);',
      '--',
      'literal $HOME;',
    ],
    { cwd, env: { HOST_PROBE: 'isolated' } },
  );

  expect(result).toMatchObject({ exitCode: 7, signal: null, stderr: 'detail\n' });
  expect(JSON.parse(result.stdout)).toEqual([await realpath(cwd), 'isolated', 'literal $HOME;']);
});

it('returns a signal when a running command is killed', async () => {
  const result = await host.run(process.execPath, ['-e', "process.kill(process.pid, 'SIGTERM');"]);
  expect(result).toMatchObject({ exitCode: null, signal: 'SIGTERM' });
});

it('rejects when a command does not start', async () => {
  const cwd = await temporaryDirectory();
  await expect(host.run(join(cwd, 'missing'), [])).rejects.toMatchObject({ code: 'ENOENT' });
});

it('normalizes the close signal when a spawned command does not start', async () => {
  const cwd = await temporaryDirectory();
  const child = host.spawn(join(cwd, 'missing'), [], { cwd });
  const error = new Promise<Error>((resolve) => child.onError(resolve));
  const close = new Promise<readonly [number | null, NodeJS.Signals | null]>((resolve) => {
    child.onClose((exitCode, signal) => resolve([exitCode, signal]));
  });

  expect(child.pid).toBeUndefined();
  await expect(error).resolves.toMatchObject({ code: 'ENOENT' });
  const [code, signal] = await close;
  expect(code).toBeLessThan(0);
  expect(signal).toBeNull();
});

it('streams a spawned command and lets the caller signal it', async () => {
  const child = host.spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1_000);'], {});
  const closed = new Promise<readonly [number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.onError(reject);
    child.onClose((exitCode, signal) => resolve([exitCode, signal]));
  });
  const output = new Promise<Buffer>((resolve) => child.onOutput('stdout', resolve));
  await expect(output).resolves.toEqual(Buffer.from('ready\n'));
  expect(child.pid).toBeDefined();
  expect(child.kill('SIGTERM')).toBe(true);
  await expect(closed).resolves.toEqual([null, 'SIGTERM']);
});

it('rejects when the runner exceeds its timeout or its maximum output', async () => {
  await expect(
    host.run(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { timeoutMs: 20 }),
  ).rejects.toBeInstanceOf(Error);
  await expect(host.run(process.execPath, ['-e', 'console.log("too much");'], { maxBuffer: 2 })).rejects.toMatchObject({
    code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  });
});

it('propagates cancellation rather than treating it as an exit', async () => {
  const controller = new AbortController();
  const cause = new Error('cancelled');
  const result = host.run(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { signal: controller.signal });
  controller.abort(cause);
  await expect(result).rejects.toBe(cause);
});

it('rejects timeouts that would overflow the timer', async () => {
  await expect(host.run(process.execPath, ['-e', ''], { timeoutMs: 2 ** 31 })).rejects.toBeInstanceOf(RangeError);
});

it('exposes live environment changes and process liveness', () => {
  expect(host.env).toBe(process.env);
  expect(host.isProcessAlive(host.pid)).toBe(true);
  expect(host.isProcessAlive(2 ** 31 - 1)).toBe(false);
});

it.each(['SIGINT', 'SIGHUP', 'SIGTERM'] as const)(
  'runs exit hooks before an unhandled %s ends the runtime',
  async (signal) => {
    const result = await host.run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { writeSync } from 'node:fs';
       import { createNodeHost } from ${JSON.stringify(new URL('node-host.ts', import.meta.url).href)};
       createNodeHost().onExit(() => writeSync(1, 'cleaned up\\n'));
       process.kill(process.pid, ${JSON.stringify(signal)});
       setInterval(() => {}, 1000);`,
      ],
      { env: {}, timeoutMs: 3000 },
    );

    expect(result).toMatchObject({ signal, stdout: 'cleaned up\n' });
  },
);

it('leaves a handled signal to its listener and runs only registered hooks on explicit exit', async () => {
  const result = await host.run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { writeSync } from 'node:fs';
       import { createNodeHost } from ${JSON.stringify(new URL('node-host.ts', import.meta.url).href)};
       const host = createNodeHost();
       const remove = host.onExit(() => writeSync(1, 'removed hook\\n'));
       remove();
       host.onExit(() => writeSync(1, 'exit hook\\n'));
       process.on('SIGTERM', () => { writeSync(1, 'signal handler\\n'); process.exit(17); });
       process.kill(process.pid, 'SIGTERM');
       setInterval(() => {}, 1000);`,
    ],
    { env: {}, timeoutMs: 3000 },
  );

  expect(result).toMatchObject({ exitCode: 17, signal: null, stdout: 'signal handler\nexit hook\n' });
});
