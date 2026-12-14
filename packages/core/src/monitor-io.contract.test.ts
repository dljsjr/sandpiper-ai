import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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

function testIO(host: Host, cwd: string) {
  const dispatch = createMonitorIO(host, cwd);
  return (name: MonitorIOName, args: unknown, signal: AbortSignal) => dispatch(parseMonitorIOArgs(name, args), signal);
}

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
