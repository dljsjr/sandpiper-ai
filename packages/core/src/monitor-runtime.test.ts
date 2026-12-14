import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type MonitorCallResult,
  MonitorRuntime,
  type MonitorScriptOutcome,
  type MonitorVm,
  monitorWorkerPath,
} from './monitor-runtime.js';

const config = { sliceMs: 50, pauseMs: 50, phaseDeadlineMs: 500, memoryLimitBytes: 32 * 1024 * 1024 };
let runtime: MonitorRuntime | undefined;

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

type Answer = (name: string, args: readonly unknown[]) => MonitorCallResult | Promise<MonitorCallResult>;

function harness(answer: Answer = () => ({ ok: true, value: null })) {
  runtime ??= new MonitorRuntime({ workers: 1, config });
  const pool = runtime;
  const outcome = Promise.withResolvers<MonitorScriptOutcome>();
  const sent: { name: string; args: readonly unknown[] }[] = [];
  const calls: { name: string; args: readonly unknown[] }[] = [];
  let pausedMs = 0;
  let vm: MonitorVm | undefined;
  const listener = {
    call(callId: number, name: string, args: readonly unknown[]) {
      calls.push({ name, args });
      void Promise.resolve(answer(name, args)).then((result) => vm?.settle(callId, result));
    },
    send(name: string, args: readonly unknown[]) {
      sent.push({ name, args });
    },
    outcome(result: MonitorScriptOutcome) {
      outcome.resolve(result);
    },
    throttled(total: number) {
      pausedMs = total;
    },
  };
  return {
    outcome: outcome.promise,
    sent,
    calls,
    pausedMs: () => pausedMs,
    listener,
    async run(code: string) {
      vm = await pool.create(code, listener);
      vm.start('Monitor completed');
      return vm;
    },
    attach(restored: MonitorVm) {
      vm = restored;
    },
  };
}

const sleepAnswer: Answer = async (name, args) => {
  if (name === 'sleep') await new Promise((resolve) => setTimeout(resolve, Number(args[0])));
  return { ok: true, value: args[0] ?? null };
};

describe('MonitorRuntime', () => {
  it('runs the default export, answers its host calls, and reports its return value', async () => {
    const h = harness(sleepAnswer);
    await h.run(
      `export default async () => { const a = await sleep(10); const b = await sleep(5); return 'slept ' + (a + b); };`,
    );
    expect(await h.outcome).toEqual({ kind: 'completed', summary: 'slept 15' });
    expect(h.calls.map(({ name }) => name)).toEqual(['sleep', 'sleep']);
  });

  it.each([
    ['a syntax error', 'export default async () => {', /unexpected token/i],
    ['no default export', 'export function onError() {}', /needs a default export/],
    ['an unknown export', 'export default () => 1; export const extra = 1;', /Unknown export "extra"/],
    ['a host call while loading', 'sleep(1); export default () => 1;', /not available while the module loads/],
    ['a load that never finishes', 'while (true) {} export default () => 1;', /did not finish within/],
  ])('rejects a module with %s', async (_label, code, message) => {
    const h = harness();
    await expect(runtime?.create(code, h.listener)).rejects.toThrow(message);
  });

  it('maps return values and markers to outcomes', async () => {
    const cases: [string, MonitorScriptOutcome][] = [
      ['return;', { kind: 'completed', summary: 'Monitor completed' }],
      [`return { summary: 'ok', data: { n: 1 } };`, { kind: 'completed', summary: 'ok', data: { n: 1 } }],
      [`return done('fine');`, { kind: 'completed', summary: 'fine' }],
      [`return fail('broken', { code: 2 });`, { kind: 'failed', summary: 'broken', data: { code: 2 } }],
      ['return 42;', { kind: 'failed', summary: 'The default export returned an invalid value' }],
    ];
    for (const [body, expected] of cases) {
      const h = harness();
      await h.run(`export default async () => { ${body} };`);
      expect(await h.outcome).toEqual(expected);
    }
  });

  it('lets onError decide the outcome of an uncaught throw, and fails when onError throws', async () => {
    const handled = harness();
    await handled.run(`export default async () => { throw new Error('boom'); };
      export function onError(error) { return fail('Handled: ' + error.message); }`);
    expect(await handled.outcome).toEqual({ kind: 'failed', summary: 'Handled: boom' });

    const rethrown = harness();
    await rethrown.run(`export default async () => { throw new Error('boom'); };
      export function onError() { throw new Error('again'); }`);
    expect(await rethrown.outcome).toEqual({ kind: 'failed', summary: 'onError threw: again' });
  });

  it('routes a rejection that nothing awaits to onError', async () => {
    const h = harness(async () => ({ ok: false, error: { message: 'lost' } }));
    await h.run(`export default async () => { exec('false'); await new Promise(() => {}); };
      export function onError(error) { return 'Caught: ' + error.message; }`);
    expect(await h.outcome).toEqual({ kind: 'completed', summary: 'Caught: lost' });
  });

  it('does not report a rejection that gets a handler later in the same pass', async () => {
    const h = harness();
    await h.run(
      `export default async () => { const p = Promise.reject(new Error('x')); await null; p.catch(() => {}); return 'fine'; };`,
    );
    expect(await h.outcome).toEqual({ kind: 'completed', summary: 'fine' });
  });

  it('fails a hook that runs past its deadline', async () => {
    const h = harness();
    await h.run(`export default async () => { throw new Error('boom'); };
      export async function onError() { await new Promise(() => {}); }`);
    expect(await h.outcome).toEqual({ kind: 'failed', summary: 'onError did not finish within 1 second' });
  });

  it('throttles a busy loop instead of stopping it', async () => {
    const h = harness();
    await h.run(
      `export default async () => { let x = 0; const end = Date.now() + 600; while (Date.now() < end) x++; return 'counted'; };`,
    );
    expect(await h.outcome).toEqual({ kind: 'completed', summary: 'counted' });
    expect(h.pausedMs()).toBeGreaterThan(0);
  });

  it('sends notices without waiting and rejects invalid ones in the script', async () => {
    const h = harness();
    await h.run(`export default async () => {
      notify('Step one', { n: 1 });
      try { notify(''); } catch (error) { return 'rejected: ' + error.message; }
    };`);
    expect(await h.outcome).toEqual({ kind: 'completed', summary: expect.stringMatching(/^rejected: summary must/) });
    expect(h.sent).toEqual([{ name: 'notify', args: ['Step one', { n: 1 }] }]);
  });

  it('resumes from a snapshot taken while the script waits on a host call', async () => {
    const pending: number[] = [];
    const first = harness(() => {
      pending.push(1);
      return new Promise(() => {});
    });
    const vm = await first.run(
      `export default async () => { const before = 'kept'; const value = await sleep(10); return before + ' ' + value; };`,
    );
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const snapshot = await vm.snapshot();
    vm.dispose();

    const second = harness();
    const restored = await (runtime as MonitorRuntime).restore(snapshot, second.listener);
    second.attach(restored);
    restored.settle(1, { ok: true, value: 'resumed' });
    expect(await second.outcome).toEqual({ kind: 'completed', summary: 'kept resumed' });
  });

  it('runs onStop when stopped from outside', async () => {
    const h = harness(() => new Promise(() => {}));
    const vm = await h.run(`export default async () => { await sleep(1000); };
      export function onStop(reason) { notify('Stopped: ' + reason); }`);
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    expect(await vm.stop('stop_monitor')).toBeUndefined();
    expect(h.sent).toEqual([{ name: 'notify', args: ['Stopped: stop_monitor', null] }]);
  });

  it('stops a script stuck in a synchronous loop, and its worker keeps serving the other monitors', async () => {
    const looping = harness();
    const vm = await looping.run(`export default async () => { await sleep(0); for (;;) {} };`);
    await vi.waitFor(() => expect(looping.calls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const other = harness(sleepAnswer);
    await vm.stop('stop_monitor');
    expect(await looping.outcome).toEqual({
      kind: 'failed',
      summary: 'Stopped while computing without awaiting, because the host needed its worker',
    });
    await other.run(`export default async () => 'still served ' + (await sleep(5));`);
    expect(await other.outcome).toEqual({ kind: 'completed', summary: 'still served 5' });
  });

  it('keeps serving the other monitors in a worker while one runs a synchronous loop', async () => {
    const looping = harness();
    await looping.run(`export default async () => { await sleep(0); for (;;) {} };`);
    await vi.waitFor(() => expect(looping.calls).toHaveLength(1));
    const other = harness(sleepAnswer);
    await other.run(`export default async () => 'served ' + (await sleep(5));`);
    expect(await other.outcome).toEqual({ kind: 'completed', summary: 'served 5' });
    expect(await looping.outcome).toMatchObject({ kind: 'failed' });
  });

  it('does not interrupt a monitor that awaits often while doing a little work each time', async () => {
    const h = harness();
    await h.run(`export default async () => {
      const end = Date.now() + 3000;
      while (Date.now() < end) { const busy = Date.now() + 20; while (Date.now() < busy) {} await sleep(0); }
      return 'kept up';
    };`);
    expect(await h.outcome).toEqual({ kind: 'completed', summary: 'kept up' });
  }, 10_000);

  it('reports a worker that cannot start instead of restarting it', async () => {
    runtime = new MonitorRuntime({ workers: 1, workerPath: '/nonexistent/monitor-worker.js' });
    await expect(runtime.globalNames()).rejects.toThrow(/could not start/);
    expect(() => runtime?.globalNames()).toThrow(/could not start/);
  });

  it('drops a flood of console output instead of queueing it without bound', async () => {
    const h = harness();
    await h.run(
      `export default async () => { for (let i = 0; i < 20000; i++) console.log('tick'); return 'flooded'; };`,
    );
    expect(await h.outcome).toEqual({ kind: 'completed', summary: 'flooded' });
    expect(h.sent.length).toBeLessThan(2_000);
  });

  it('reports the API among the names a script can use', async () => {
    harness();
    const names = await (runtime as MonitorRuntime).globalNames();
    for (const name of ['spawn', 'exec', 'poll', 'notify', 'fail', 'console', 'JSON', 'Promise'])
      expect(names).toContain(name);
    expect(names).not.toContain('__monitorControl');
  });
});

it('finds the worker next to built output or next to the source', () => {
  expect(monitorWorkerPath('file:///p/dist/chunks/monitor-abc.js')).toBe('/p/dist/monitor-worker.js');
  expect(monitorWorkerPath('file:///p/dist/sandpiper_standalone.js')).toBe('/p/dist/monitor-worker.js');
  expect(monitorWorkerPath('file:///work/dist/repo/packages/core/src/monitor-runtime.ts')).toBe(
    '/work/dist/repo/packages/core/src/monitor-worker.ts',
  );
});
