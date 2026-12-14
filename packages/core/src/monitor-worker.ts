// Monitor VM host for one worker thread. Node runs this file directly from source with type stripping,
// which does not rewrite `.js` specifiers to `.ts`: import only Node built-ins and quickjs-wasi here.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import { gunzipSync, gzipSync } from 'node:zlib';
import { EvalFlags, type JSValueHandle, QuickJS, type QuickJSOptions } from 'quickjs-wasi';
import type {
  MonitorScriptOutcome,
  MonitorWorkerData,
  MonitorWorkerEvent,
  MonitorWorkerRequest,
} from './monitor-worker-protocol.js';

// Fire-and-forget messages a script may send per second, after a burst allowance.
const SEND_RATE = 200;
const SEND_BURST = 1_000;

/** Trusted guest code that defines the script API. It runs before the agent's module in every VM. */
const MONITOR_PRELUDE = `(() => {
'use strict';
const hostCall = globalThis.__monitorCall;
const hostSend = globalThis.__monitorSend;
const hostPhase = globalThis.__monitorPhase;
const hostOutcome = globalThis.__monitorOutcome;
for (const name of ['__monitorCall', '__monitorSend', '__monitorPhase', '__monitorOutcome']) delete globalThis[name];
const MAX_SUMMARY = 1024;
const MAX_DATA = 16384;
const MAX_ERROR = 512;
let loading = true;
let finished = false;
let nextCall = 0;
let nextHandle = 0;
let main;
let onError;
let onStop;
const pending = new Map();
const available = (name) => {
  if (loading) throw new Error(name + '() is not available while the module loads. Call it from the default export.');
};
const call = (name, args) => {
  available(name);
  return new Promise((resolve, reject) => {
    const id = ++nextCall;
    pending.set(id, { resolve, reject });
    hostCall(id, name, JSON.stringify(args));
  });
};
const send = (name, args) => {
  available(name);
  hostSend(name, JSON.stringify(args));
};
const describe = (error) => {
  try {
    const message = error && typeof error.message === 'string' ? error.message : String(error);
    return message.slice(0, MAX_ERROR) || 'The script threw an error without a message';
  } catch {
    return 'The script threw a value with no message';
  }
};
const checkSummary = (summary) => {
  if (typeof summary !== 'string' || summary.length === 0 || summary.length > MAX_SUMMARY) {
    throw new TypeError('summary must be a nonempty string of at most ' + MAX_SUMMARY + ' characters');
  }
};
const checkData = (data) => {
  if (data === undefined) return;
  let json;
  try {
    json = JSON.stringify(data);
  } catch {
    throw new TypeError('data must be JSON');
  }
  if (json === undefined || json.length > MAX_DATA) throw new TypeError('data must be JSON of at most ' + MAX_DATA + ' characters');
};
const MARK = Symbol('monitor outcome');
const plain = (kind, summary, data) =>
  data === undefined ? { kind, summary } : { kind, summary, data: JSON.parse(JSON.stringify(data)) };
const outcome = (kind) => (summary, data) => {
  checkSummary(summary);
  checkData(data);
  return Object.freeze({ [MARK]: kind, summary, data });
};
const done = outcome('completed');
const fail = outcome('failed');
class MonitorEnd extends Error {
  constructor(result) {
    super(result.summary);
    this.result = result;
  }
}
const normalize = (value, fallback) => {
  if (value === undefined) return plain('completed', fallback);
  if (typeof value === 'string') {
    checkSummary(value);
    return plain('completed', value);
  }
  if (value && typeof value === 'object') {
    if (value[MARK]) return plain(value[MARK], value.summary, value.data);
    const keys = Object.keys(value);
    if (typeof value.summary === 'string' && keys.every((key) => key === 'summary' || key === 'data')) {
      checkSummary(value.summary);
      checkData(value.data);
      return plain('completed', value.summary, value.data);
    }
  }
  return plain('failed', 'The default export returned an invalid value');
};
const iterable = (open) => ({
  [Symbol.asyncIterator]() {
    const id = open();
    let items = [];
    let index = 0;
    let ended = false;
    return {
      async next() {
        while (index >= items.length) {
          if (ended) return { value: undefined, done: true };
          const batch = await call('next', [id]);
          items = batch.items;
          index = 0;
          ended = batch.ended;
        }
        return { value: items[index++], done: false };
      },
      async return() {
        if (!ended) {
          ended = true;
          send('unfollow', [id]);
        }
        return { value: undefined, done: true };
      },
    };
  },
});
const spawn = (command, args = [], options = {}) => {
  const id = ++nextHandle;
  send('spawn', [id, command, args, options]);
  let exit;
  return Object.freeze({
    lines: iterable(() => id),
    get exit() {
      exit ??= call('exit', [id]);
      return exit;
    },
    kill(signal = 'SIGTERM') {
      send('kill', [id, signal]);
    },
  });
};
const opener = (name) => (...args) =>
  iterable(() => {
    const id = ++nextHandle;
    send(name, [id, ...args]);
    return id;
  });
const poll = async (interval, fn, options = {}) => {
  if (typeof fn !== 'function') throw new TypeError('poll(interval, fn, options?) needs a function');
  let failures = 0;
  for (;;) {
    try {
      const value = await fn();
      if (failures > 0) send('pollFailure', [0, '']);
      failures = 0;
      if (value !== undefined) return value;
    } catch (error) {
      if (error instanceof MonitorEnd) throw error;
      failures++;
      send('pollFailure', [failures, describe(error)]);
      const decision = options.onError
        ? await options.onError(error, { failures })
        : failures >= 3
          ? error
          : 'retry';
      if (decision !== 'retry') {
        if (decision && decision[MARK]) throw new MonitorEnd(plain(decision[MARK], decision.summary, decision.data));
        throw decision instanceof Error ? decision : error;
      }
    }
    await call('pollWait', [interval]);
  }
};
const format = (value) => {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};
const log = (...args) => send('log', [args.map(format).join(' ')]);
const api = {
  spawn,
  exec: (...args) => call('exec', args),
  http: (...args) => call('http', args),
  read: (...args) => call('read', args),
  sleep: (...args) => call('sleep', args),
  follow: opener('follow'),
  stream: opener('stream'),
  poll,
  notify(summary, data) {
    checkSummary(summary);
    checkData(data);
    send('notify', [summary, data]);
  },
  done,
  fail,
  console: Object.freeze({ log, info: log, warn: log, error: log, debug: log }),
};
for (const [name, value] of Object.entries(api)) {
  Object.defineProperty(globalThis, name, { value, writable: false, configurable: false, enumerable: false });
}
const finish = (result) => {
  if (finished) return;
  finished = true;
  hostOutcome(JSON.stringify(result));
};
const handleError = async (error) => {
  if (error instanceof MonitorEnd) return error.result;
  if (!onError) return plain('failed', describe(error));
  hostPhase('onError');
  const handled = await onError(error);
  return handled === undefined ? plain('failed', describe(error)) : normalize(handled, describe(error));
};
const settleWith = async (work) => {
  let result;
  try {
    result = await work();
  } catch (error) {
    try {
      result = await handleError(error);
    } catch (hookError) {
      result = plain('failed', 'onError threw: ' + describe(hookError));
    }
  }
  finish(result);
};
const control = {
  setExports(namespace) {
    main = namespace.default;
    onError = namespace.onError;
    onStop = namespace.onStop;
  },
  ready() {
    loading = false;
  },
  start(fallback) {
    void settleWith(async () => normalize(await main(), fallback));
  },
  settle(id, ok, json) {
    const waiting = pending.get(id);
    if (!waiting) return;
    pending.delete(id);
    if (ok) {
      waiting.resolve(json === undefined ? undefined : JSON.parse(json));
      return;
    }
    const { name, message } = JSON.parse(json);
    const error = new Error(message);
    if (name && name !== 'Error') error.name = name;
    waiting.reject(error);
  },
  reject(json) {
    if (finished) return;
    const { name, message } = JSON.parse(json);
    const error = new Error(message);
    if (name && name !== 'Error') error.name = name;
    void settleWith(() => Promise.reject(error));
  },
  async stop(reason) {
    if (finished) {
      hostOutcome(JSON.stringify({ stopped: true }));
      return;
    }
    finished = true;
    if (!onStop) {
      hostOutcome(JSON.stringify({ stopped: true }));
      return;
    }
    hostPhase('onStop');
    try {
      await onStop(reason);
      hostOutcome(JSON.stringify({ stopped: true }));
    } catch (error) {
      hostOutcome(JSON.stringify({ stopped: true, error: 'onStop threw: ' + describe(error) }));
    }
  },
};
Object.defineProperty(globalThis, '__monitorControl', { value: Object.freeze(control), enumerable: false });
})();`;

const HOST_EXPORTS = new Set(['default', 'onError', 'onStop']);

interface VmState {
  readonly id: number;
  vm?: QuickJS;
  phase: 'load' | 'ready' | 'running' | 'hook' | 'finished';
  deadlineAt?: number;
  deadlineLabel?: string;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  interrupted: boolean;
  readonly rejections: Map<number, string>;
  draining: boolean;
  pausedMs: number;
  lastReportAt: number;
  disposed: boolean;
  interruptedByHost: boolean;
  sendTokens: number;
  sendRefilledAt: number;
  droppedSends: number;
}

const config = workerData as MonitorWorkerData;
const control = new Int32Array(config.control);
// Index 0 of the shared cells: the VM whose guest code is running now.
const computing = control;

/** Index 2 counts entries into guest code, so the host can tell one long computation from many short ones. */
function enterGuest(vmId: number): void {
  Atomics.add(control, 2, 1);
  Atomics.store(computing, 0, vmId);
}
const port = parentPort;
if (!port) throw new Error('The monitor worker must run in a worker thread');
const wasm = new WebAssembly.Module(readFileSync(createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm')));
const vms = new Map<number, VmState>();
// Guest code runs one VM at a time on this thread, so one slice clock serves every VM.
let sliceStart = 0;

function post(event: MonitorWorkerEvent, transfer: ArrayBuffer[] = []): void {
  port?.postMessage(event, { transfer });
}

function errorJson(vm: QuickJS | undefined, value: JSValueHandle): string {
  try {
    if (vm && value.isObject) {
      const message = value.getProp('message');
      const name = value.getProp('name');
      const text = message.isString ? message.toString() : String(vm.dump(value));
      const result = JSON.stringify({ name: name.isString ? name.toString() : 'Error', message: text });
      message.dispose();
      name.dispose();
      return result;
    }
    return JSON.stringify({ name: 'Error', message: String(vm?.dump(value)) });
  } catch {
    return JSON.stringify({ name: 'Error', message: 'Unhandled rejection' });
  }
}

function vmOptions(state: VmState): QuickJSOptions {
  return {
    wasm,
    memoryLimit: config.memoryLimitBytes,
    interruptHandler() {
      if (state.deadlineAt !== undefined && Date.now() > state.deadlineAt) {
        state.interrupted = true;
        return true;
      }
      const target = Atomics.load(control, 1);
      if (target === state.id) {
        Atomics.store(control, 1, 0);
        state.interruptedByHost = true;
        return true;
      }
      // Only this VM computes on this thread now, so a request for another VM is stale.
      if (target !== 0) Atomics.compareExchange(control, 1, target, 0);
      if (performance.now() - sliceStart >= config.sliceMs) {
        // The main thread wakes this wait early when it needs this VM interrupted.
        const resumeAt = performance.now() + config.pauseMs;
        while (performance.now() < resumeAt) {
          const requested = Atomics.load(control, 1);
          if (requested === state.id) break;
          if (requested !== 0) Atomics.compareExchange(control, 1, requested, 0);
          Atomics.wait(control, 1, 0, resumeAt - performance.now());
        }
        state.pausedMs += config.pauseMs;
        reportThrottle(state);
        sliceStart = performance.now();
      }
      return false;
    },
    onUnhandledRejection(promise, reason, isHandled) {
      if (isHandled) state.rejections.delete(promise.identity);
      else state.rejections.set(promise.identity, errorJson(state.vm, reason));
    },
  };
}

function reportThrottle(state: VmState): void {
  const now = Date.now();
  if (state.lastReportAt !== 0 && now - state.lastReportAt < 1000) return;
  state.lastReportAt = now;
  post({ type: 'throttled', vmId: state.id, pausedMs: state.pausedMs });
}

function deadlineMessage(state: VmState): string {
  const seconds = Math.max(1, Math.round(config.phaseDeadlineMs / 1000));
  return `${state.deadlineLabel ?? 'The monitor'} did not finish within ${seconds} second${seconds === 1 ? '' : 's'}`;
}

function hostFunctions(state: VmState): Record<string, (...args: JSValueHandle[]) => JSValueHandle> {
  const undefinedValue = () => (state.vm as QuickJS).undefined;
  return {
    __monitorCall(id, name, args) {
      post({
        type: 'call',
        vmId: state.id,
        callId: id.toNumber(),
        name: name.toString(),
        args: JSON.parse(args.toString()) as unknown[],
      });
      return undefinedValue();
    },
    __monitorSend(nameHandle, args) {
      const name = nameHandle.toString();
      // Only output is limited. Control messages such as spawn, kill, and unfollow must always arrive.
      if (name !== 'log' && name !== 'notify') {
        post({ type: 'send', vmId: state.id, name, args: JSON.parse(args.toString()) as unknown[] });
        return undefinedValue();
      }
      const now = Date.now();
      state.sendTokens = Math.min(SEND_BURST, state.sendTokens + ((now - state.sendRefilledAt) / 1000) * SEND_RATE);
      state.sendRefilledAt = now;
      if (state.sendTokens < 1) {
        state.droppedSends++;
        return undefinedValue();
      }
      state.sendTokens--;
      if (state.droppedSends > 0) {
        const dropped = state.droppedSends;
        state.droppedSends = 0;
        post({
          type: 'send',
          vmId: state.id,
          name: 'log',
          args: [`${dropped} messages dropped: the script sent too many too fast`],
        });
      }
      post({ type: 'send', vmId: state.id, name, args: JSON.parse(args.toString()) as unknown[] });
      return undefinedValue();
    },
    __monitorPhase(name) {
      state.phase = 'hook';
      setDeadline(state, name.toString());
      return undefinedValue();
    },
    __monitorOutcome(json) {
      const message = JSON.parse(json.toString()) as MonitorScriptOutcome & { stopped?: true; error?: string };
      clearDeadline(state);
      state.phase = 'finished';
      if (message.stopped)
        post({ type: 'stopped', vmId: state.id, ...(message.error ? { error: message.error } : {}) });
      else post({ type: 'outcome', vmId: state.id, outcome: message });
      return undefinedValue();
    },
  };
}

function setDeadline(state: VmState, label: string): void {
  clearDeadline(state);
  state.deadlineLabel = label;
  state.deadlineAt = Date.now() + config.phaseDeadlineMs;
  state.deadlineTimer = setTimeout(() => terminate(state, deadlineMessage(state)), config.phaseDeadlineMs);
}

function clearDeadline(state: VmState): void {
  clearTimeout(state.deadlineTimer);
  state.deadlineTimer = undefined;
  state.deadlineAt = undefined;
}

/** End a VM that can no longer run guest code safely, reporting why in the phase it was in. */
function terminate(state: VmState, reason: string): void {
  if (state.disposed) return;
  const summary = state.interrupted
    ? deadlineMessage(state)
    : state.interruptedByHost
      ? 'Stopped while computing without awaiting, because the host needed its worker'
      : reason;
  const phase = state.phase;
  dispose(state);
  if (phase === 'load') post({ type: 'createFailed', vmId: state.id, error: summary });
  else post({ type: 'outcome', vmId: state.id, outcome: { kind: 'failed', summary } });
}

function dispose(state: VmState): void {
  if (state.disposed) return;
  state.disposed = true;
  Atomics.compareExchange(control, 1, state.id, 0);
  clearDeadline(state);
  vms.delete(state.id);
  try {
    state.vm?.dispose();
  } catch {
    // A VM that failed mid-call can refuse a second dispose; the worker drops it either way.
  }
}

function controlCall(state: VmState, name: string, args: (vm: QuickJS) => JSValueHandle[]): void {
  const vm = state.vm;
  if (!vm || state.disposed) return;
  const controlObject = vm.global.getProp('__monitorControl');
  const fn = controlObject.getProp(name);
  const values = args(vm);
  sliceStart = performance.now();
  enterGuest(state.id);
  try {
    vm.callFunction(fn, controlObject, ...values).dispose();
  } catch (error) {
    terminate(state, `Monitor script stopped: ${error instanceof Error ? error.message : String(error)}`);
    return;
  } finally {
    Atomics.store(computing, 0, 0);
    // A request to interrupt this VM that arrived as it finished computing no longer applies.
    Atomics.compareExchange(control, 1, state.id, 0);
    for (const value of values) value.dispose();
    fn.dispose();
    controlObject.dispose();
  }
  drain(state);
}

/**
 * Run queued promise jobs in time slices. A microtask loop never returns to this thread's event loop
 * on its own; slicing it lets other VMs in the worker run and bounds its share of a core.
 */
function drain(state: VmState): void {
  if (state.draining || state.disposed || !state.vm) return;
  state.draining = true;
  const exports = state.vm._getExports();
  const step = () => {
    if (state.disposed) return;
    sliceStart = performance.now();
    while (exports.qjs_is_job_pending()) {
      enterGuest(state.id);
      const result = exports.qjs_execute_pending_job();
      Atomics.store(computing, 0, 0);
      Atomics.compareExchange(control, 1, state.id, 0);
      if (result < 0) {
        state.draining = false;
        terminate(state, 'Monitor script stopped: a promise job failed or was interrupted');
        return;
      }
      if (performance.now() - sliceStart >= config.sliceMs) {
        state.pausedMs += config.pauseMs;
        reportThrottle(state);
        setTimeout(step, config.pauseMs);
        return;
      }
    }
    state.draining = false;
    checkRejections(state);
  };
  step();
}

function checkRejections(state: VmState): void {
  if (state.rejections.size === 0 || state.disposed) return;
  const [json] = state.rejections.values();
  state.rejections.clear();
  if (json === undefined) return;
  if (state.phase === 'running') {
    controlCall(state, 'reject', (vm) => [vm.newString(json)]);
    return;
  }
  const { message } = JSON.parse(json) as { message: string };
  terminate(state, state.phase === 'load' ? `Loading the module failed: ${message}` : `Hook failed: ${message}`);
}

function newState(vmId: number): VmState {
  const state: VmState = {
    id: vmId,
    phase: 'load',
    rejections: new Map(),
    draining: false,
    interrupted: false,
    interruptedByHost: false,
    pausedMs: 0,
    lastReportAt: 0,
    disposed: false,
    sendTokens: SEND_BURST,
    sendRefilledAt: Date.now(),
    droppedSends: 0,
  };
  vms.set(vmId, state);
  return state;
}

function installPrelude(vm: QuickJS, state: VmState): void {
  for (const [name, fn] of Object.entries(hostFunctions(state))) {
    const handle = vm.newFunction(name, fn);
    vm.setProp(vm.global, name, handle);
    handle.dispose();
  }
  vm.evalCode(MONITOR_PRELUDE, 'monitor-prelude.js').dispose();
}

function exportProblem(namespace: JSValueHandle): string | undefined {
  for (const name of namespace.keys()) {
    if (!HOST_EXPORTS.has(name)) return `Unknown export "${name}": a monitor exports only default, onError, and onStop`;
    const value = namespace.getProp(name);
    const isFunction = value.isFunction;
    value.dispose();
    if (!isFunction) return `The ${name === 'default' ? 'default export' : name} export must be a function`;
  }
  const main = namespace.getProp('default');
  const missing = main.isUndefined;
  main.dispose();
  return missing ? 'The module needs a default export: the function that runs the monitor' : undefined;
}

async function create(vmId: number, code: string): Promise<void> {
  const state = newState(vmId);
  try {
    const vm = await QuickJS.create(vmOptions(state));
    state.vm = vm;
    installPrelude(vm, state);
    setDeadline(state, 'Loading the module');
    sliceStart = performance.now();
    enterGuest(vmId);
    let evaluated: JSValueHandle;
    try {
      evaluated = vm.evalCode(code, 'monitor.js', EvalFlags.TYPE_MODULE);
    } finally {
      Atomics.store(computing, 0, 0);
      Atomics.compareExchange(control, 1, vmId, 0);
    }
    const loaded = vm.resolvePromise(evaluated);
    drain(state);
    const result = await loaded;
    if (state.disposed) return;
    if ('error' in result) {
      const { message } = JSON.parse(errorJson(vm, result.error)) as { message: string };
      throw new Error(message);
    }
    const problem = exportProblem(result.value);
    if (problem) throw new Error(problem);
    controlCall(state, 'setExports', () => [result.value]);
    controlCall(state, 'ready', () => []);
    if (state.disposed) return;
    clearDeadline(state);
    state.phase = 'ready';
    post({ type: 'created', vmId });
  } catch (error) {
    if (state.disposed) return;
    dispose(state);
    const message = state.interrupted ? deadlineMessage(state) : error instanceof Error ? error.message : String(error);
    post({ type: 'createFailed', vmId, error: message });
  }
}

async function restore(vmId: number, snapshot: Uint8Array): Promise<void> {
  const state = newState(vmId);
  try {
    const vm = await QuickJS.restore(QuickJS.deserializeSnapshot(gunzipSync(snapshot)), vmOptions(state));
    state.vm = vm;
    for (const [name, fn] of Object.entries(hostFunctions(state))) vm.registerHostCallback(name, fn);
    state.phase = 'running';
    post({ type: 'created', vmId });
  } catch (error) {
    dispose(state);
    post({ type: 'createFailed', vmId, error: error instanceof Error ? error.message : String(error) });
  }
}

function takeSnapshot(state: VmState): void {
  if (!state.vm || state.draining || state.phase !== 'running') {
    post({ type: 'snapshotFailed', vmId: state.id, error: 'The monitor is not parked on a host call' });
    return;
  }
  const bytes = Uint8Array.from(gzipSync(QuickJS.serializeSnapshot(state.vm.snapshot())));
  post({ type: 'snapshotted', vmId: state.id, snapshot: bytes }, [bytes.buffer]);
}

function handle(request: MonitorWorkerRequest): void {
  if (request.type === 'create') {
    void create(request.vmId, request.code);
    return;
  }
  if (request.type === 'restore') {
    void restore(request.vmId, request.snapshot);
    return;
  }
  const state = vms.get(request.vmId);
  if (!state) {
    if (request.type === 'stop') post({ type: 'stopped', vmId: request.vmId });
    return;
  }
  switch (request.type) {
    case 'start':
      state.phase = 'running';
      controlCall(state, 'start', (vm) => [vm.newString(request.defaultSummary)]);
      break;
    case 'settle':
      controlCall(state, 'settle', (vm) => [
        vm.newNumber(request.callId),
        request.ok ? vm.true : vm.false,
        request.json === undefined ? vm.undefined : vm.newString(request.json),
      ]);
      break;
    case 'stop':
      controlCall(state, 'stop', (vm) => [vm.newString(request.reason)]);
      break;
    case 'snapshot':
      takeSnapshot(state);
      break;
    case 'dispose':
      dispose(state);
      break;
  }
}

async function reportGlobals(): Promise<void> {
  const state = newState(-1);
  const vm = await QuickJS.create(vmOptions(state));
  state.vm = vm;
  installPrelude(vm, state);
  const names = vm.evalCode('Object.getOwnPropertyNames(globalThis)');
  post({ type: 'globals', names: (vm.dump(names) as string[]).filter((name) => !name.startsWith('__monitor')) });
  names.dispose();
  dispose(state);
}

port.on('message', handle);
await reportGlobals();
