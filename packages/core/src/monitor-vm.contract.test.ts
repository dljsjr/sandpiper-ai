import { describe, expect, it, vi } from 'vitest';
import { MONITOR_PREFLIGHT_EPOCH_MS } from './monitor-plan.js';
import type { MonitorInvocation, MonitorIOArgs, MonitorIOCall } from './monitor-script.js';
import { createMonitorProgram, MAX_MONITOR_CODE_LENGTH } from './monitor-vm.js';
import { withMonitorWorker } from './monitor-vm-pool.js';

const tick: MonitorInvocation = { kind: 'tick', scheduledAtMs: 1_710_000_000_000, missedTicks: 3 };
const event: MonitorInvocation = {
  kind: 'event',
  events: [{ type: 'sse', event: 'review', id: '11', data: '{"id":12}' }],
  dropped: 7,
};
const noSignal = () => new AbortController().signal;
const noIO: MonitorIOCall = async () => {
  throw new Error('Unexpected live I/O');
};

describe('monitor QuickJS contract', () => {
  it('passes the invocation and persistent JSON state to a fresh VM per run', async () => {
    const program = createMonitorProgram(
      `
      let vmLocal = 0;
      on('event', async ({kind, events, dropped, state}) => {
        vmLocal++;
        const { id } = JSON.parse(events[0].data);
        state.seen ??= [];
        state.seen.push(id);
        return vmLocal === 1 ? notify(kind, { ids: state.seen, dropped }) : done('VM reused');
      });
    `,
      noIO,
    );
    const previous = { seen: [3] };
    const first = await program.run(event, previous, noSignal());
    expect(first).toEqual({
      state: { seen: [3, 12] },
      result: { kind: 'notify', summary: 'event', data: { ids: [3, 12], dropped: 7 } },
    });
    expect(previous.seen).toEqual([3]);
    expect(await program.run(event, first.state, noSignal())).toEqual({
      state: { seen: [3, 12, 12] },
      result: { kind: 'notify', summary: 'event', data: { ids: [3, 12, 12], dropped: 7 } },
    });
  });

  it('accepts an event batch larger than Codemode’s individual script-written store limit', async () => {
    const program = createMonitorProgram(
      `on('event', ({ events }) => {
      return done('event batch', events.reduce((size, event) => size + event.line.length, 0));
    });`,
      noIO,
    );
    const events = Array.from(
      { length: 32 },
      () => ({ type: 'process', stream: 'stdout', line: 'a'.repeat(16 * 1024) }) as const,
    );
    const { result } = await program.run({ kind: 'event', events, dropped: 0 }, {}, noSignal());
    expect(result).toEqual({ kind: 'done', summary: 'event batch', data: 512 * 1024 });
  });

  it('passes only declared positional I/O through the host and never uses live I/O during validation', async () => {
    const calls: MonitorIOArgs[] = [];
    const program = createMonitorProgram(
      `
      on('tick', async ({ missedTicks, state }) => {
        if (typeof fetch !== 'undefined' || typeof process !== 'undefined' || ALL_TOOLS.length > 0) {
          return {kind:'invalid'};
        }
        const result = await exec('tool', undefined, {timeoutMs:100});
        if (result.exitCode !== 0) return quiet();
        const path = await read('test/input');
        const response = await http('https://example.invalid/check', {
          headers: { Authorization: { env: 'TEST_TOKEN', prefix: 'Bearer ' } },
        });
        state.state = response.body;
        return done(result.stdout, {path, missedTicks});
      });
    `,
      async (call, signal) => {
        expect(signal.aborted).toBe(false);
        calls.push(call);
        if (call.name === 'exec') return { stdout: 'test tool', stderr: '', exitCode: 0 };
        return call.name === 'read' ? 'test file' : { status: 200, body: 'test response' };
      },
    );
    expect(await program.preflight(tick, noSignal())).toEqual(['Preflight (timeout): Simulated exec timeout']);
    expect(calls).toEqual([]);
    expect(await program.run(tick, {}, noSignal())).toEqual({
      state: { state: 'test response' },
      result: { kind: 'done', summary: 'test tool', data: { path: 'test file', missedTicks: 3 } },
    });
    expect(calls).toEqual([
      { name: 'exec', command: 'tool', args: [], timeoutMs: 100 },
      { name: 'read', path: 'test/input' },
      {
        name: 'http',
        url: new URL('https://example.invalid/check'),
        method: 'GET',
        headers: { authorization: { env: 'TEST_TOKEN', prefix: 'Bearer ' } },
        body: undefined,
        timeoutMs: 10_000,
      },
    ]);
  });

  it('uses a fixed clock and seed, carries state for unchanged input and diagnoses repeated notifications', async () => {
    const program = createMonitorProgram(
      `
      on('tick', ({ state, scheduledAtMs }) => {
        const current = Math.random();
        if (Date.now() !== 1700000000000 || Date.now() !== scheduledAtMs ||
            (state.last !== undefined && current !== state.last)) {
          return { kind: 'bad deterministic inputs' };
        }
        state.last = current;
        return notify('repeated');
      });
    `,
      noIO,
    );
    expect(await program.preflight({ ...tick, scheduledAtMs: MONITOR_PREFLIGHT_EPOCH_MS }, noSignal())).toEqual([
      'Preflight: the handler returned notify() twice for unchanged input',
    ]);
  });

  it('reports fake application errors as diagnostics instead of requiring a simulated domain response', async () => {
    const program = createMonitorProgram(
      `
      on('tick', async () => {
        const result = await exec('tool');
        if (result.exitCode !== 0) throw new Error('tool exited ' + result.exitCode);
        const { checks } = JSON.parse(result.stdout);
        if (!Array.isArray(checks)) throw new Error('expected checks array');
        return quiet();
      });
    `,
      noIO,
    );
    const diagnostics = await program.preflight(tick, noSignal());
    expect(diagnostics).toEqual([
      'Preflight (success): expected checks array',
      'Preflight (unchanged): expected checks array',
      'Preflight (non-success): tool exited 1',
      'Preflight (timeout): Simulated exec timeout',
      expect.stringContaining('Preflight (malformed):'),
    ]);
  });

  it('reports file and HTTP failure fixtures even though no live fetch or file reads happen', async () => {
    expect(
      await createMonitorProgram(`on('tick', async () => { await read('absent'); return quiet(); });`, noIO).preflight(
        tick,
        noSignal(),
      ),
    ).toEqual(['Preflight (non-success): Simulated file not found', 'Preflight (timeout): Simulated read timeout']);
    expect(
      await createMonitorProgram(
        `on('tick', async () => {
      const { status } = await http('https://example.invalid/');
      if (status !== 200) throw new Error('status ' + status);
      return quiet();
    });`,
        noIO,
      ).preflight(tick, noSignal()),
    ).toEqual(['Preflight (non-success): status 503', 'Preflight (timeout): Simulated http timeout']);
  });

  it.each([
    ['no handler', 'let code = 1;', /Register a matching/],
    ['mismatched handler', "on('event', quiet);", /Register exactly one matching/],
    ['non-function handler', "on('tick', 1);", /Register exactly one matching/],
    [
      'caught duplicate registration',
      "on('tick', quiet); try { on('tick', quiet); } catch {}",
      /Register exactly one matching/,
    ],
    [
      'queued extra registration',
      "on('tick', quiet); Promise.resolve().then(() => on('tick', quiet));",
      /Register exactly one matching/,
    ],
    ['attempted wrapper injection', "}); return {kind:'loaded'}; (function(){", /return not in a function/],
    ['attempted early exit', "on('tick', () => globalThis.exit());", /ended outside its handler contract/],
    [
      'Codemode store',
      "on('tick', () => { globalThis.store('spoof', 'state'); return quiet(); });",
      /ended outside its handler contract/,
    ],
    ['malformed bare result', "on('tick', () => ({kind:'quiet',extra:true}));", /Invalid monitor result/],
    ['invalid notify summary', "on('tick', () => notify(' '));", /Invalid monitor result/],
    ['invalid result number', "on('tick', () => done('x', NaN));", /bounded JSON/],
    ['missing result', "on('tick', () => {});", /bounded JSON/],
    ['result toJSON spoof', "on('tick', () => ({ toJSON() { return quiet(); } }));", /bounded JSON/],
    ['non-JSON state', "on('tick', ({state}) => {state.x=undefined; return quiet();});", /bounded JSON/],
    [
      'non-plain state',
      "on('tick', ({state}) => {Object.setPrototypeOf(state, new Date()); return quiet();});",
      /bounded JSON/,
    ],
    ['cyclic state', "on('tick', ({state}) => {state.x=state; return quiet();});", /bounded JSON/],
    ['sparse state', "on('tick', ({state}) => {state.x=[,1]; return quiet();});", /bounded JSON/],
    [
      'state accessor',
      "on('tick', ({state}) => {Object.defineProperty(state,'x',{get:()=>1,enumerable:true}); return quiet();});",
      /bounded JSON/,
    ],
    ['oversized summary', "on('tick', () => notify('a'.repeat(1025)));", /Invalid monitor result/],
    ['oversized state', "on('tick', ({state}) => {state.x='🙂'.repeat(5000); return quiet();});", /bounded JSON/],
    ['oversized result', "on('tick', () => done('x', 'a'.repeat(17000)));", /bounded JSON/],
    [
      'oversized output',
      "on('tick', () => {globalThis.text('!'.repeat(4097)); return quiet();});",
      /output is too large/,
    ],
    [
      'invalid pull arguments',
      "on('tick', async () => {try { await read(3); } catch {}; return quiet();});",
      /read takes one nonempty path/,
    ],
    [
      'I/O argument toJSON spoof',
      "on('tick', async () => {try { await read({toJSON: () => 'file'}); } catch {}; return quiet();});",
      /bounded JSON/,
    ],
    [
      'direct bridge call',
      "on('tick', async () => {try { await globalThis.__monitorBridge('not-a-token','read',['file']); } catch {}; return quiet();});",
      /rather than calling the sandbox bridge/,
    ],
    ['unawaited I/O', "on('tick', () => {void read('file'); return quiet();});", /Await monitor I\/O/],
    ['stalled handler', "on('tick', () => new Promise(() => {}));", /promise that can never settle/],
  ])('rejects %s instead of activating the handler', async (_name, code, diagnostic) => {
    const program = createMonitorProgram(code, noIO);
    await expect(program.preflight(tick, noSignal())).rejects.toThrow(diagnostic);
  });

  it.each(["void read('file'); on('tick', quiet);", "on('tick', quiet); Promise.resolve().then(() => read('file'));"])(
    'cannot pass I/O through during registration, including when running live: %s',
    async (code) => {
      const called = vi.fn(noIO);
      const program = createMonitorProgram(code, called);
      await expect(program.preflight(tick, noSignal())).rejects.toThrow(/only available during the handler/);
      await expect(program.run(tick, {}, noSignal())).rejects.toThrow(/only available during the handler/);
      expect(called).not.toHaveBeenCalled();
    },
  );

  it('rejects excessive I/O even when the handler tries to ignore the failure', async () => {
    const called = vi.fn<MonitorIOCall>(async () => 'ok');
    const program = createMonitorProgram(
      `on('tick', async () => {
      try { for (let i=0; i<30; i++) await read('file'); } catch {}
      return quiet();
    });`,
      called,
    );
    await expect(program.preflight(tick, noSignal())).rejects.toThrow(/exceeded 16 I\/O calls/);
    await expect(program.run(tick, {}, noSignal())).rejects.toThrow(/exceeded 16 I\/O calls/);
    expect(called).toHaveBeenCalledTimes(16);
  });

  it('bounds app errors without flowing stack traces or multiline strings to the host', async () => {
    const program = createMonitorProgram(`on('tick', () => { throw new Error('error\\n'+'!'.repeat(700)); });`, noIO);
    await expect(program.run(tick, {}, noSignal())).rejects.toThrow(new Error(`error ${'!'.repeat(506)}`));
    expect(() => createMonitorProgram('x'.repeat(MAX_MONITOR_CODE_LENGTH + 1), noIO)).toThrow(/Monitor code/);
  });

  it('enforces a 32 MiB heap even when the handler only allocates an array buffer', async () => {
    const program = createMonitorProgram(
      `on('tick', () => {
      const data = new Uint8Array(32 * 1024 * 1024);
      return done('allocated', data.length);
    });`,
      noIO,
    );
    await expect(program.preflight(tick, noSignal())).rejects.toThrow(/Monitor VM error: out of memory/);
  });

  it('times out spinning VM jobs during preflight and later runs still start', async () => {
    const spinning = createMonitorProgram("on('tick', async () => { for (;;) await null; });", noIO);
    await expect(spinning.preflight(tick, noSignal())).rejects.toThrow(/timed out/);
    const valid = createMonitorProgram("on('tick', quiet);", noIO);
    await expect(valid.run(tick, {}, noSignal())).resolves.toEqual({ result: { kind: 'quiet' }, state: {} });
  });
});

describe('monitor worker admission', () => {
  it('counts a worker after settlement until the exit callback, with a bounded, cancellable FIFO', async () => {
    const releaseWorkers: (() => void)[] = [];
    const controllers: AbortController[] = [];
    const all: Promise<unknown>[] = [];
    try {
      const launch = () =>
        withMonitorWorker(noSignal(), async (acquireWorker) => {
          releaseWorkers.push(acquireWorker());
        });
      await Promise.all(Array.from({ length: 4 }, launch));
      const entered: number[] = [];
      for (let i = 0; i < 64; ++i) {
        const controller = new AbortController();
        controllers.push(controller);
        all.push(
          withMonitorWorker(controller.signal, async () => {
            entered.push(i);
          }).catch((error: unknown) => error),
        );
      }
      await expect(withMonitorWorker(noSignal(), async () => {})).rejects.toThrow(/Too many/);
      expect(entered).toEqual([]);
      controllers[1]?.abort(new Error('cancelled before admission'));
      expect(await all[1]).toEqual(new Error('cancelled before admission'));
      releaseWorkers.shift()?.();
      await Promise.all(all);
      expect(entered).toEqual([0, ...Array.from({ length: 62 }, (_, i) => i + 2)]);
    } finally {
      for (const controller of controllers) controller.abort();
      for (const release of releaseWorkers) release();
      await Promise.all(all);
    }
  });

  it('shares the four slots across real program runs and preflight, skips queued cancellations and aborts active I/O', async () => {
    const waiting = new Map<number, ReturnType<typeof Promise.withResolvers<string>>>();
    const started: number[] = [];
    const aborted: number[] = [];
    const active = new AbortController();
    const queued = new AbortController();
    const preflight = new AbortController();
    const controls = (count: number) => Array.from({ length: count }, () => new AbortController());
    const controllers = [active, ...controls(3), queued, ...controls(2)];
    const runs = controllers.map((controller, i) =>
      createMonitorProgram(
        `on('tick', async () => {
      await read('file'); return quiet();
    });`,
        (_call, signal) => {
          started.push(i);
          const gate = Promise.withResolvers<string>();
          waiting.set(i, gate);
          signal.addEventListener(
            'abort',
            () => {
              aborted.push(i);
              gate.reject(signal.reason);
            },
            { once: true },
          );
          return gate.promise;
        },
      )
        .run(tick, {}, controller.signal)
        .catch((error: unknown) => error),
    );
    let preflightSettled = false;
    const probe = createMonitorProgram('nonexistent();', noIO)
      .preflight(tick, preflight.signal)
      .catch((error: unknown) => error)
      .finally(() => {
        preflightSettled = true;
      });
    try {
      await vi.waitFor(() => expect([...started].sort()).toEqual([0, 1, 2, 3]), { timeout: 3_000 });
      expect(preflightSettled).toBe(false);
      queued.abort(new Error('queued cancellation'));
      expect(await runs[4]).toEqual(new Error('queued cancellation'));
      active.abort(new Error('active cancellation'));
      expect(await runs[0]).toEqual(new Error('active cancellation'));
      expect(aborted).toEqual([0]);
      await vi.waitFor(() => expect(started.slice(4)).toEqual([5]), { timeout: 3_000 });
      expect(preflightSettled).toBe(false);
      waiting.get(5)?.resolve('ok');
      await vi.waitFor(() => expect(started.slice(4)).toEqual([5, 6]), { timeout: 3_000 });
      expect(preflightSettled).toBe(false);
      waiting.get(6)?.resolve('ok');
      expect(await probe).toMatchObject({ message: 'nonexistent is not defined' });
      for (const gate of waiting.values()) gate.resolve('ok');
      await expect(Promise.all([1, 2, 3, 5, 6].map((i) => runs[i]))).resolves.toEqual(
        Array.from({ length: 5 }, () => ({ state: {}, result: { kind: 'quiet' } })),
      );
    } finally {
      for (const controller of [...controllers, preflight]) controller.abort();
      await Promise.all([...runs, probe]);
    }
  });
});
