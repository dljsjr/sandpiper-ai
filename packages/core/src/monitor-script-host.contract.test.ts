import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { MonitorRuntime } from './monitor-runtime.js';
import { ScriptMonitor, type ScriptNotice } from './monitor-script-host.js';
import { createNodeHost } from './node-host.js';

async function run(code: string) {
  const host = createNodeHost();
  const cwd = await mkdtemp(join(host.tmpDir, 'sandpiper-monitor-exec-'));
  const runtime = new MonitorRuntime({ workers: 1 });
  onTestFinished(async () => {
    await runtime.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const ended = Promise.withResolvers<ScriptNotice>();
  await ScriptMonitor.start(
    { id: 'exec', code, cwd, registeredAtMs: Date.now(), expiresAtMs: null },
    {
      runtime,
      host: { ...host, tmpDir: cwd },
      now: () => Date.now(),
      notice: (notice) => {
        if (notice.kind !== 'notify') ended.resolve(notice);
      },
      log: () => {},
      changed: () => {},
      ended: () => {},
    },
  );
  return ended.promise;
}

it.skipIf(process.platform === 'win32')(
  'runs a command without a shell and reports its output and exit code',
  async () => {
    const notice = await run(`export default async () => {
    const r = await exec('sh', ['-c', 'echo out; echo err >&2; exit 3']);
    const literal = await exec('echo', ['$HOME; true']);
    return done('ran', { r, literal: literal.stdout });
  };`);
    expect(notice.data).toEqual({
      r: { stdout: 'out\n', stderr: 'err\n', exitCode: 3 },
      literal: '$HOME; true\n',
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'keeps the tail of long output and saves the whole of it to a file',
  async () => {
    const notice = await run(`export default async () => {
    const r = await exec('sh', ['-c', 'yes line | head -n 100000']);
    return done('long', { tail: r.stdout.length, truncated: r.truncated, file: r.stdoutFile });
  };`);
    const data = notice.data as { tail: number; truncated: boolean; file: string };
    expect(data.truncated).toBe(true);
    expect(data.tail).toBeLessThanOrEqual(256 * 1024);
    expect(statSync(data.file).size).toBe(500_000);
  },
  20_000,
);

it.skipIf(process.platform === 'win32')('stops a timed-out command and its whole process group', async () => {
  const started = Date.now();
  const notice = await run(`export default async () => {
    const r = await exec('sh', ['-c', 'sleep 30 & sleep 30'], { timeoutMs: 300 });
    return done('timed out', { timedOut: r.timedOut, signal: r.signal });
  };`);
  expect(notice.data).toEqual({ timedOut: true, signal: 'SIGKILL' });
  expect(Date.now() - started).toBeLessThan(5_000);
});

it.skipIf(process.platform === 'win32')(
  'returns soon after the command exits even when a detached descendant holds its output',
  async () => {
    const started = Date.now();
    const notice = await run(`export default async () => {
    const script = "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { detached: true, stdio: ['ignore', 1, 2] }).unref(); console.log('parent done');";
    const r = await exec(${JSON.stringify(process.execPath)}, ['-e', script]);
    return done('returned', { stdout: r.stdout, exitCode: r.exitCode });
  };`);
    expect(notice.data).toEqual({ stdout: 'parent done\n', exitCode: 0 });
    expect(Date.now() - started).toBeLessThan(5_000);
  },
);
