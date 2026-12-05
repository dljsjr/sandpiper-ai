import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Host } from './host.js';
import { createMonitorIO, parseMonitorIOArgs } from './monitor-io.js';
import type { MonitorIOName } from './monitor-script.js';
import { createNodeHost } from './node-host.js';

async function localIO() {
  const runtime = createNodeHost();
  const cwd = await mkdtemp(join(runtime.tmpDir, 'sandpiper-monitor-io-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const host = { ...runtime, env: { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, PROBE: 'isolated' } };
  return { host, cwd, io: testIO(host, cwd) };
}

const signal = () => new AbortController().signal;

function testIO(host: Host, cwd: string) {
  const dispatch = createMonitorIO(host, cwd);
  return (name: MonitorIOName, args: unknown, signal: AbortSignal) => dispatch(parseMonitorIOArgs(name, args), signal);
}

it.skipIf(process.platform === 'win32')(
  'runs a command without shell interpolation, with immediate EOF and the live isolated environment',
  async () => {
    const { host, cwd, io } = await localIO();
    host.env.PROBE = 'updated';
    const code = `process.stdin.resume();
    process.stdin.on('end', () => {
      const environment = Object.keys(process.env).filter((key) => key !== '__CF_USER_TEXT_ENCODING').sort();
      console.log(JSON.stringify([process.cwd(),process.env.PROBE,process.argv.at(-1),environment]));
      console.error('details');
      process.exitCode = 7;
    });`;
    const result = await io('exec', [process.execPath, ['-e', code, '--', 'literal; $HOME']], signal());
    expect(result).toEqual({
      stdout: `${JSON.stringify([await realpath(cwd), 'updated', 'literal; $HOME', ['HOME', 'PATH', 'PROBE', 'TMPDIR']])}\n`,
      stderr: 'details\n',
      exitCode: 7,
    });
  },
);

it('runs multiple exit cleanup hooks even when they unregister themselves', async () => {
  const { host, cwd } = await localIO();
  const script = `import { writeSync } from 'node:fs';
    import { createNodeHost } from ${JSON.stringify(new URL('node-host.ts', import.meta.url).href)};
    const first = createNodeHost().onExit(() => { first(); writeSync(1, 'first'); });
    const second = createNodeHost().onExit(() => { second(); writeSync(1, 'second'); });
    process.kill(process.pid, 'SIGINT');
    setInterval(() => {}, 1000);`;
  const result = await host.run(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    env: host.env,
    timeoutMs: 5000,
  });
  expect(result).toMatchObject({ signal: 'SIGINT', stdout: 'firstsecond' });
});

it('reads UTF-8 relative to the monitor directory and caps bytes', async () => {
  const { cwd, io } = await localIO();
  const path = join(cwd, 'file.txt');
  await writeFile(path, '🐦'.repeat(65_536));
  await expect(io('read', ['file.txt'], signal())).resolves.toBe('🐦'.repeat(65_536));
  await writeFile(path, '🐦'.repeat(65_537));
  await expect(io('read', ['file.txt'], signal())).rejects.toBeInstanceOf(RangeError);
});

it.skipIf(process.platform === 'win32')('rejects a FIFO even if no writer has opened it', async () => {
  const { host, cwd, io } = await localIO();
  const path = join(cwd, 'pipe');
  const result = await host.run('mkfifo', [path], { cwd, env: host.env });
  expect(result.exitCode).toBe(0);
  await expect(io('read', ['pipe'], signal())).rejects.toBeInstanceOf(TypeError);
});

it.skipIf(process.platform === 'win32').each(['exit', 'abort', 'timeout', 'overflow'] as const)(
  'stops inherited-pipe descendants on %s',
  async (mode) => {
    const { host, cwd, io } = await localIO();
    const pidFile = join(cwd, 'descendant.pid');
    const script = `/bin/sleep 120 &\nprintf '%s\n' "$!" > descendant.pid\n${
      {
        exit: 'exit 7',
        abort: 'wait',
        timeout: 'wait',
        overflow: 'while :; do /bin/cat payload; done',
      }[mode]
    }`;
    if (mode === 'overflow') await writeFile(join(cwd, 'payload'), Buffer.alloc(300 * 1024, 65));
    const controller = new AbortController();
    let pid: number | undefined;
    async function descendantRunning(): Promise<boolean> {
      if (pid === undefined) return false;
      // A killed child may stay in the process table as a zombie until its new parent reaps it.
      const { stdout } = await host.run('ps', ['-o', 'stat=', '-p', String(pid)], { cwd, env: host.env });
      return stdout.trim() !== '' && !stdout.trimStart().startsWith('Z');
    }
    const result = io(
      'exec',
      ['/bin/sh', ['-c', script], { timeoutMs: mode === 'timeout' ? 3000 : 6000 }],
      controller.signal,
    );
    // Observe the rejection immediately even if the child finishes before the PID-file check.
    const outcome = result.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await vi.waitFor(
        async () => {
          pid = Number(await readFile(pidFile, 'utf8'));
          expect(pid).toBeGreaterThan(0);
        },
        { timeout: 2500 },
      );
      if (mode === 'abort') controller.abort();
      if (mode === 'exit') expect(await outcome).toEqual({ value: { stdout: '', stderr: '', exitCode: 7 } });
      if (mode === 'abort') expect(await outcome).toHaveProperty('error', expect.any(Error));
      if (mode === 'timeout') expect(await outcome).toHaveProperty('error.name', 'TimeoutError');
      if (mode === 'overflow') expect(await outcome).toHaveProperty('error', expect.any(RangeError));
      await vi.waitFor(async () => expect(await descendantRunning()).toBe(false), { timeout: 2500 });
    } finally {
      controller.abort();
      await outcome;
      if (pid && (await descendantRunning())) {
        await host.run('kill', ['-KILL', String(pid)], { cwd, env: host.env });
      }
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'releases host pipes on abort even when a process leaves the group',
  async () => {
    const { host, cwd } = await localIO();
    let closed = false;
    const io = testIO(
      {
        ...host,
        spawn(...args) {
          const child = host.spawn(...args);
          child.onClose(() => {
            closed = true;
          });
          return child;
        },
      },
      cwd,
    );
    const script = `const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { detached: true, stdio: ['ignore', 1, 2] });
    child.unref();
    require('node:fs').writeFileSync('detached.pid', String(child.pid));
    setTimeout(() => {}, 12000);`;
    const controller = new AbortController();
    const outcome = io('exec', [process.execPath, ['-e', script]], controller.signal).catch((error: unknown) => error);
    let pid: number | undefined;
    try {
      await vi.waitFor(
        async () => {
          pid = Number(await readFile(join(cwd, 'detached.pid'), 'utf8'));
          expect(pid).toBeGreaterThan(0);
        },
        { timeout: 4000 },
      );
      controller.abort();
      expect(await outcome).toBeInstanceOf(Error);
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2500 });
    } finally {
      controller.abort();
      await outcome;
      if (pid && host.isProcessAlive(pid)) {
        await host.run('kill', ['-KILL', String(pid)], { cwd, env: host.env });
      }
    }
  },
);

async function loopback(listener: RequestListener): Promise<string> {
  for (const variable of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    vi.stubEnv(variable, undefined);
  }
  vi.stubEnv('NO_PROXY', '127.0.0.1');
  vi.stubEnv('no_proxy', '127.0.0.1');
  const server = createServer(listener);
  onTestFinished(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    vi.unstubAllEnvs();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP address');
  return `http://127.0.0.1:${address.port}`;
}

it('does not follow a same-origin redirect carrying credentials', async () => {
  const { io } = await localIO();
  const seen: unknown[] = [];
  const url = await loopback((request, response) => {
    seen.push([request.url, request.headers.authorization]);
    response.writeHead(302, { Location: '/not-allowed' }).end();
  });
  const result = io('http', [`${url}/start`, { headers: { Authorization: { env: 'PROBE' } } }], signal());
  await expect(result).rejects.not.toThrow(/isolated|127\.0\.0\.1/);
  expect(seen).toEqual([['/start', 'isolated']]);
});

it('caps the actual byte stream after decompression rather than trusting Content-Length', async () => {
  const { io } = await localIO();
  const compressed = gzipSync(Buffer.alloc(300 * 1024, 42));
  const url = await loopback((_request, response) => {
    response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': compressed.length }).end(compressed);
  });
  await expect(io('http', [url], signal())).rejects.toBeInstanceOf(RangeError);
});

it('forcibly closes a stalled response after the I/O deadline', async () => {
  const { io } = await localIO();
  const closed = Promise.withResolvers<void>();
  const url = await loopback((_request, response) => {
    response.once('close', () => closed.resolve());
    response.write('first chunk');
  });
  await expect(io('http', [url, { timeoutMs: 2000 }], signal())).rejects.toHaveProperty('name', 'TimeoutError');
  await closed.promise;
});
