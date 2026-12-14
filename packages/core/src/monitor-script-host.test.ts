import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestChild, createTestHost } from '../../../devtools/testing/test-host.js';
import { MonitorPacer } from './monitor-pacing.js';
import { MonitorRuntime } from './monitor-runtime.js';
import { ScriptMonitor, type ScriptNotice } from './monitor-script-host.js';

let runtime: MonitorRuntime | undefined;
let dir: string | undefined;

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function setup() {
  dir = mkdtempSync(join(tmpdir(), 'monitor-host-'));
  const fixture = createTestHost({ cwd: dir });
  runtime = new MonitorRuntime({
    workers: 1,
    config: { sliceMs: 50, pauseMs: 50, phaseDeadlineMs: 1_000, memoryLimitBytes: 32 * 1024 * 1024 },
  });
  const notices: ScriptNotice[] = [];
  const logs: string[] = [];
  const ended = Promise.withResolvers<ScriptMonitor>();
  const services = {
    runtime,
    host: fixture.host,
    now: () => Date.now(),
    notice: (notice: ScriptNotice) => notices.push(notice),
    log: (_id: string, text: string) => logs.push(text),
    changed: () => {},
    ended: (monitor: ScriptMonitor) => ended.resolve(monitor),
  };
  const start = (code: string, expiresAtMs: number | null = null) =>
    ScriptMonitor.start({ id: 'job', code, cwd: dir as string, registeredAtMs: Date.now(), expiresAtMs }, services);
  return { fixture, services, notices, logs, ended: ended.promise, start, dir: dir as string };
}

describe('ScriptMonitor', () => {
  it('follows a process until a line appears, then moves on while it keeps running', async () => {
    const { fixture, notices, ended, start } = setup();
    const server = createTestChild(10);
    const tests = createTestChild(11);
    fixture.child('server', [], server.process);
    fixture.child('tests', [], tests.process);
    await start(`export default async () => {
      const server = spawn('server');
      for await (const line of server.lines) if (line.includes('Listening')) break;
      notify('Server is up');
      const run = spawn('tests');
      const { code } = await run.exit;
      server.kill();
      return code === 0 ? 'Tests passed' : fail('Tests failed');
    };`);
    await vi.waitFor(() => expect(fixture.spawns).toHaveLength(1));
    server.output('stdout', 'booting\nListening on :3000\nrequest 1\n');
    await vi.waitFor(() => expect(notices.map(({ summary }) => summary)).toContain('Server is up'));
    await vi.waitFor(() => expect(fixture.spawns).toHaveLength(2));
    tests.close(0);
    await ended;
    expect(notices.at(-1)).toMatchObject({ kind: 'completed', summary: 'Tests passed' });
    expect(server.signals).toContain('SIGTERM');
  });

  it('reports a process exit code and the lines printed before it', async () => {
    const { fixture, notices, ended, start } = setup();
    const child = createTestChild(12);
    fixture.child('build', ['--release'], child.process);
    await start(`export default async () => {
      const build = spawn('build', ['--release']);
      const lines = [];
      for await (const line of build.lines) lines.push(line);
      const { code } = await build.exit;
      return fail('exit ' + code, { lines });
    };`);
    await vi.waitFor(() => expect(fixture.spawns).toHaveLength(1));
    child.output('stdout', 'one\r\ntwo\n');
    child.output('stderr', 'oops\n');
    child.close(2);
    await ended;
    expect(notices.at(-1)).toMatchObject({
      kind: 'failed',
      summary: 'exit 2',
      data: { lines: ['one', 'two', 'oops'] },
    });
  });

  it('limits how many processes a monitor runs at once', async () => {
    const { fixture, notices, ended, start } = setup();
    for (let i = 0; i < 9; i++) fixture.child('worker', [String(i)], createTestChild(20 + i).process);
    await start(`export default async () => {
      const handles = [];
      for (let i = 0; i < 9; i++) handles.push(spawn('worker', [String(i)]));
      try { await handles[8].exit; } catch (error) { return error.message; }
    };`);
    await ended;
    expect(notices.at(-1)?.summary).toMatch(/at most 8 processes/);
  });

  it('runs onStop, then stops the processes it started', async () => {
    const { fixture, notices, ended, start } = setup();
    const child = createTestChild(30);
    fixture.child('watch', [], child.process);
    const monitor = await start(`export default async () => { spawn('watch'); await sleep('1h'); };
      export function onStop(reason) { notify('Stopping: ' + reason); }`);
    await vi.waitFor(() => expect(fixture.spawns).toHaveLength(1));
    await monitor.stop('stopped');
    await ended;
    expect(notices.map(({ kind, summary }) => `${kind}: ${summary}`)).toEqual(['notify: Stopping: stop_monitor']);
    expect(monitor.listing()).toMatchObject({ status: 'stopped', lastNotice: { kind: 'stopped' } });
    expect(child.signals.length).toBeGreaterThan(0);
  });

  it('expires at its deadline', async () => {
    const { notices, ended, start } = setup();
    await start(`export default async () => { await sleep('1h'); };`, Date.now() + 50);
    await ended;
    expect(notices.at(-1)).toMatchObject({ kind: 'expired', summary: 'job expired' });
  });

  it('follows lines appended to a file', async () => {
    const { notices, ended, start, dir: cwd } = setup();
    writeFileSync(join(cwd, 'app.log'), 'old line\n');
    await start(`export default async () => {
      for await (const line of follow('app.log')) if (line === 'ready') return 'Saw ready';
    };`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    appendFileSync(join(cwd, 'app.log'), 'starting\nready\n');
    await ended;
    expect(notices.at(-1)).toMatchObject({ kind: 'completed', summary: 'Saw ready' });
  });

  it('records console output without notifying', async () => {
    const { notices, logs, ended, start } = setup();
    await start(`export default async () => { console.log('step', { n: 1 }); return 'ok'; };`);
    await ended;
    expect(logs).toEqual(['step {"n":1}']);
    expect(notices.map(({ kind }) => kind)).toEqual(['completed']);
  });

  it('resumes a captured script, replaying a sleep and interrupting its process', async () => {
    const first = setup();
    const child = createTestChild(40);
    first.fixture.child('long', [], child.process);
    const monitor = await first.start(`export default async () => {
      const run = spawn('long');
      await sleep(150);
      const exit = await run.exit;
      return exit.interrupted ? 'Resumed; the process was interrupted' : 'Not interrupted';
    };`);
    await vi.waitFor(() => expect(first.fixture.spawns).toHaveLength(1));
    const state = await monitor.capture();
    monitor.withdraw();
    expect(state.calls.map(({ name }) => name)).toEqual(['sleep']);

    const notices: ScriptNotice[] = [];
    const ended = Promise.withResolvers<void>();
    await ScriptMonitor.resume(
      monitor.spec,
      { ...first.services, notice: (notice) => notices.push(notice), ended: () => ended.resolve() },
      state,
    );
    await ended.promise;
    expect(notices.at(-1)).toMatchObject({ kind: 'completed', summary: 'Resumed; the process was interrupted' });
  });
});

describe('ScriptMonitor capture', () => {
  it('keeps a script that is between fast calls resumable', async () => {
    for (let trial = 0; trial < 10; trial++) {
      const first = setup();
      const monitor = await first.start(`let count = 0;
        export default async () => { for (;;) { await sleep(1); count++; if (count % 20 === 0) console.log('at ' + count); } };`);
      await vi.waitFor(() => expect(first.logs.length).toBeGreaterThan(0));
      const state = await monitor.capture();
      monitor.withdraw();
      const logs: string[] = [];
      const resumed = await ScriptMonitor.resume(
        monitor.spec,
        { ...first.services, log: (_id, text) => logs.push(text) },
        state,
      );
      await vi.waitFor(() => expect(logs.length).toBeGreaterThan(1), { timeout: 2_000 });
      resumed.withdraw();
      await runtime?.close();
      runtime = undefined;
    }
  });
});

describe('MonitorPacer', () => {
  it('lets bursts and long-running work through, and delays a sustained loop toward the target load', () => {
    let now = 0;
    const pacer = new MonitorPacer(() => now);
    let delayed = 0;
    for (let call = 0; call < 10; call++) {
      expect(pacer.delayMs()).toBe(0);
      pacer.record('http');
    }
    for (let call = 0; call < 1000; call++) {
      const delay = pacer.delayMs();
      if (delay > 0) delayed++;
      now += delay + 1;
      pacer.record('read');
    }
    expect(delayed).toBeGreaterThan(500);
    // About a quarter of the time goes to work: the read floor is 20 ms, so about 12 reads per second.
    expect(1000 / (now / 1000)).toBeLessThan(16);
  });
});
