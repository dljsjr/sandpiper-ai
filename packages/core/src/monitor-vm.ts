import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { type CodemodeOutcome, type CodemodeResult, CodemodeSandbox } from '@earendil-works/pi-codemode';
import { MONITOR_IO_API, parseMonitorIOArgs } from './monitor-io.js';
import { MONITOR_PREFLIGHT_EPOCH_MS, MonitorInputError } from './monitor-plan.js';
import type {
  MonitorInvocation,
  MonitorIOArgs,
  MonitorIOCall,
  MonitorIOName,
  MonitorJson,
  MonitorProgram,
  MonitorResult,
  MonitorState,
} from './monitor-script.js';
import { withMonitorWorker } from './monitor-vm-pool.js';
import {
  MAX_MONITOR_ERROR_LENGTH,
  MAX_MONITOR_IO_ARG_BYTES,
  MAX_MONITOR_JSON_BYTES,
  MAX_MONITOR_SUMMARY_LENGTH,
  MONITOR_BRIDGE,
  MONITOR_CONFIG,
  MONITOR_RUNTIME,
} from './monitor-vm-runtime.js';
import { isRecord } from './utils.js';

export const MAX_MONITOR_CODE_LENGTH = 32 * 1024;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_IO_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_IO_CALLS = 16;
const MAX_OUTPUT_LENGTH = 4 * 1024;
const MAX_OUTPUT_ITEMS = 32;
const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const LIVE_TIMEOUT_MS = 30_000;
const FAKE_TIMEOUT_MS = 2_000;

export const MONITOR_SCRIPT_API = `
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type State = Record<string, Json>;
type Event =
  | { type: 'process'; stream: 'stdout' | 'stderr'; line: string }
  | { type: 'file'; event: 'change' | 'rename'; path: string }
  | { type: 'sse'; event: string; id: string; data: string };
type Tick = { kind: 'tick'; scheduledAtMs: number; missedTicks: number; state: State };
type Events = { kind: 'event'; events: Event[]; dropped: number; state: State };
type Result = { kind: 'quiet' } | { kind: 'notify' | 'done'; summary: string; data?: Json };
declare function on(kind: 'tick', handler: (input: Tick) => Result | Promise<Result>): void;
declare function on(kind: 'event', handler: (input: Events) => Result | Promise<Result>): void;
declare function quiet(): Result;
declare function notify(summary: string, data?: Json): Result;
declare function done(summary: string, data?: Json): Result;
${MONITOR_IO_API}`.trim();

interface RunSuccess {
  readonly result: MonitorResult;
  readonly state: MonitorState;
}

type ExecutionOutcome =
  | { readonly kind: 'loaded' }
  | { readonly kind: 'threw'; readonly message: string }
  | ({ readonly kind: 'ran' } & RunSuccess);

function diagnostic(value: unknown, fallback: string): string {
  const message = value instanceof Error ? value.message : value;
  if (typeof message !== 'string') return fallback;
  // Keep script-controlled diagnostics to one line; never include the stack or serialized input.
  return (
    Array.from(message.slice(0, MAX_MONITOR_ERROR_LENGTH), (char) => {
      const cp = char.charCodeAt(0);
      return cp < 32 || (cp >= 127 && cp < 160) || cp === 0x2028 || cp === 0x2029 ? ' ' : char;
    })
      .join('')
      .trim() || fallback
  );
}

function isJson(value: unknown, depth = 0): value is MonitorJson {
  if (depth > 32) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return (Array.isArray(value) || isRecord(value)) && Object.values(value).every((item) => isJson(item, depth + 1));
}

function jsonFits(value: unknown, maxBytes: number): boolean {
  const encoded = JSON.stringify(value);
  return encoded !== undefined && Buffer.byteLength(encoded) <= maxBytes;
}

function parseResult(value: unknown): MonitorResult {
  if (isRecord(value) && jsonFits(value, MAX_MONITOR_JSON_BYTES)) {
    const count = Object.keys(value).length;
    if (value.kind === 'quiet' && count === 1) return { kind: 'quiet' };
    const { kind, summary, data } = value;
    if (
      (kind === 'notify' || kind === 'done') &&
      typeof summary === 'string' &&
      summary.trim() &&
      summary.length <= MAX_MONITOR_SUMMARY_LENGTH
    ) {
      if (count === 2) return { kind, summary };
      if (count === 3 && Object.hasOwn(value, 'data') && isJson(data)) return { kind, summary, data };
    }
  }
  throw new Error(
    'Invalid monitor result; return quiet(), notify(summary, data?), or done(summary, data?) with bounded JSON',
  );
}

function decodeOutcome(result: CodemodeResult, loadOnly: boolean): ExecutionOutcome {
  if (
    result.output.length > MAX_OUTPUT_ITEMS ||
    result.output.reduce((total, item) => total + (item.type === 'text' ? item.text.length : item.data.length), 0) >
      MAX_OUTPUT_LENGTH
  ) {
    throw new Error('Monitor script output is too large');
  }
  if (!result.ok) {
    throw new Error(diagnostic(result.error.message, `Monitor sandbox failed (${result.error.kind})`));
  }
  if (
    result.storeWrites.delete.length !== 1 ||
    result.storeWrites.delete[0] !== MONITOR_CONFIG ||
    Object.keys(result.storeWrites.set).length ||
    Object.getPrototypeOf(result.storeWrites.set) !== Object.prototype ||
    !isRecord(result.value)
  ) {
    throw new Error(
      'Monitor script ended outside its handler contract; return a result instead of using Codemode helpers',
    );
  }
  const value = result.value;
  if (value.kind === 'contract') throw new Error(diagnostic(value.message, 'Monitor script contract violated'));
  if (loadOnly && value.kind === 'loaded') return { kind: 'loaded' };
  if (!loadOnly && value.kind === 'threw')
    return { kind: 'threw', message: diagnostic(value.message, 'Monitor handler threw') };
  if (!loadOnly && value.kind === 'ran') {
    const state = value.state;
    if (!isRecord(state) || !isJson(state) || !jsonFits(state, MAX_MONITOR_JSON_BYTES)) {
      throw new Error('Monitor state must be a bounded JSON object');
    }
    return { kind: 'ran', result: parseResult(value.result), state };
  }
  throw new Error('Invalid monitor execution outcome');
}

// The VM global is only a transport. Check its private token and lifecycle here, not just in
// the VM's script-facing wrappers, and use the same argument parser for simulated and live I/O.
function createBridge(
  code: string,
  invocation: MonitorInvocation,
  state: MonitorState,
  loadOnly: boolean,
  signal: AbortSignal,
) {
  const token = randomUUID();
  const controller = new AbortController();
  let begun = false;
  let calls = 0;
  const store = { [MONITOR_CONFIG]: { code, invocation, state, loadOnly, token } };
  function receive(args: unknown): MonitorIOArgs | undefined {
    try {
      if (!Array.isArray(args) || args.length !== 3 || args[0] !== token || !Array.isArray(args[2])) {
        throw new Error('Use the monitor I/O helpers rather than calling the sandbox bridge');
      }
      const [, name, positional] = args;
      if (name === 'begin' && !begun && positional.length === 0) {
        begun = true;
        return;
      }
      if (!begun || loadOnly || (name !== 'exec' && name !== 'http' && name !== 'read')) {
        throw new Error('Monitor I/O is only available during the handler');
      }
      if (++calls > MAX_IO_CALLS) throw new Error(`Monitor handler exceeded ${MAX_IO_CALLS} I/O calls`);
      if (!jsonFits(positional, MAX_MONITOR_IO_ARG_BYTES)) throw new Error('Monitor I/O arguments are too large');
      return parseMonitorIOArgs(name, positional);
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  }
  return { store, receive, signal: AbortSignal.any([signal, controller.signal]), violation: controller.signal };
}

type FakeCase = 'load' | 'success' | 'unchanged' | 'non-success' | 'timeout' | 'malformed';

function fixture(name: MonitorIOName, testCase: FakeCase): CodemodeOutcome {
  if (testCase === 'timeout') return { ok: false, message: `Simulated ${name} timeout` };
  if (testCase === 'non-success') {
    if (name === 'exec') return { ok: true, value: { stdout: '', stderr: 'Simulated command failure', exitCode: 1 } };
    if (name === 'http') return { ok: true, value: { status: 503, body: 'Simulated service unavailable' } };
    return { ok: false, message: 'Simulated file not found' };
  }
  const text = testCase === 'malformed' ? '<malformed sample>' : '{}';
  if (name === 'exec') return { ok: true, value: { stdout: text, stderr: '', exitCode: 0 } };
  if (name === 'http') return { ok: true, value: { status: 200, body: text } };
  return { ok: true, value: text };
}

function runInVm(
  code: string,
  invocation: MonitorInvocation,
  state: MonitorState,
  signal: AbortSignal,
  io: MonitorIOCall | FakeCase,
) {
  const loadOnly = io === 'load';
  if (!jsonFits(invocation, MAX_INPUT_BYTES) || !jsonFits(state, MAX_MONITOR_JSON_BYTES)) {
    throw new Error('Monitor handler input exceeds its size limit');
  }
  return withMonitorWorker(signal, async (acquireWorker) => {
    const bridge = createBridge(code, invocation, state, loadOnly, signal);
    const live = typeof io === 'function';
    const sandbox = new CodemodeSandbox({
      acquireWorker,
      memoryLimitBytes: MEMORY_LIMIT_BYTES,
      ...(live
        ? {
            globals: [
              {
                name: MONITOR_BRIDGE,
                spread: true,
                async execute(args, { signal }) {
                  const request = bridge.receive(args);
                  if (!request) return null;
                  try {
                    const value = await io(request, signal);
                    if (!jsonFits(value, MAX_IO_RESULT_BYTES)) throw new Error('Monitor I/O response is too large');
                    return value;
                  } catch (error) {
                    throw new Error(diagnostic(error, 'Monitor I/O failed'));
                  }
                },
              },
            ],
          }
        : {}),
    });
    try {
      let outcome: CodemodeResult;
      if (live) {
        outcome = await sandbox.execute(MONITOR_RUNTIME, {
          signal: bridge.signal,
          store: bridge.store,
          timeoutMs: LIVE_TIMEOUT_MS,
        });
      } else {
        const run = sandbox.start(MONITOR_RUNTIME, {
          seed: 7,
          startedAt: MONITOR_PREFLIGHT_EPOCH_MS,
          globals: [{ name: MONITOR_BRIDGE, spread: true }],
          signal: bridge.signal,
          store: bridge.store,
          timeoutMs: FAKE_TIMEOUT_MS,
          onCall(call) {
            try {
              const request = bridge.receive(call.args);
              run.deliver(
                call.id,
                MONITOR_PREFLIGHT_EPOCH_MS,
                call.id,
                request ? fixture(request.name, io) : { ok: true, value: null },
              );
            } catch (error) {
              if (!run.finished)
                run.deliver(call.id, MONITOR_PREFLIGHT_EPOCH_MS, call.id, {
                  ok: false,
                  message: diagnostic(error, 'Monitor I/O failed'),
                });
            }
          },
        });
        outcome = await run.result;
      }
      signal.throwIfAborted();
      bridge.violation.throwIfAborted();
      return decodeOutcome(outcome, loadOnly);
    } finally {
      await sandbox.close();
    }
  });
}

export function createMonitorProgram(code: string, call: MonitorIOCall): MonitorProgram {
  if (typeof code !== 'string' || code.length > MAX_MONITOR_CODE_LENGTH || !code.trim()) {
    throw new MonitorInputError(`Monitor code must be non-blank and at most ${MAX_MONITOR_CODE_LENGTH} characters`);
  }
  return {
    async preflight(sample, signal) {
      await runInVm(code, sample, {}, signal, 'load');
      const warnings: string[] = [];
      const check = async (testCase: FakeCase, state: MonitorState = {}) => {
        const outcome = await runInVm(code, sample, state, signal, testCase);
        if (outcome.kind === 'threw') warnings.push(`Preflight (${testCase}): ${outcome.message}`);
        return outcome.kind === 'ran' ? outcome : undefined;
      };
      const first = await check('success');
      const repeat = await check('unchanged', first?.state);
      if (first?.result.kind === 'notify' && repeat?.result.kind === 'notify') {
        warnings.push('Preflight: the handler returned notify() twice for unchanged input');
      }
      for (const testCase of ['non-success', 'timeout', 'malformed'] as const) await check(testCase);
      return warnings;
    },
    async run(input, state, signal) {
      const outcome = await runInVm(code, input, state, signal, call);
      if (outcome.kind !== 'ran')
        throw new Error(outcome.kind === 'threw' ? outcome.message : 'No monitor handler result');
      return { result: outcome.result, state: outcome.state };
    },
  };
}
