import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
  MonitorScriptOutcome,
  MonitorWorkerConfig,
  MonitorWorkerData,
  MonitorWorkerEvent,
  MonitorWorkerRequest,
} from './monitor-worker-protocol.js';

/** How long a VM may compute without returning to its worker while the worker is needed. */
const ATTENTION_MS = 2_000;
const WATCHDOG_INTERVAL_MS = 250;
/** How long a request may wait at all before the worker is replaced. */
const WORKER_DEADLINE_MS = 20_000;

export type { MonitorScriptOutcome } from './monitor-worker-protocol.js';

export const DEFAULT_MONITOR_WORKER_CONFIG: MonitorWorkerConfig = {
  sliceMs: 100,
  pauseMs: 100,
  phaseDeadlineMs: 10_000,
  memoryLimitBytes: 64 * 1024 * 1024,
};

/**
 * The worker file next to the built output, or next to this source file. Code splitting can place
 * this module in `dist/chunks/`, so the worker is not resolved relative to `import.meta.url`.
 */
export function monitorWorkerPath(moduleUrl: string = import.meta.url): string {
  const file = fileURLToPath(moduleUrl);
  const dir = dirname(file);
  if (basename(dir) === 'dist') return join(dir, 'monitor-worker.js');
  if (basename(dir) === 'chunks' && basename(dirname(dir)) === 'dist') return join(dirname(dir), 'monitor-worker.js');
  return join(dir, 'monitor-worker.ts');
}

export interface MonitorVmListener {
  /** The script awaits a host call; answer it with `settle()`. */
  call(callId: number, name: string, args: readonly unknown[]): void;
  /** The script sent a fire-and-forget message, such as `notify()`. */
  send(name: string, args: readonly unknown[]): void;
  /** The script ended on its own. */
  outcome(outcome: MonitorScriptOutcome): void;
  /** Total pause time the CPU throttle has imposed so far. */
  throttled(pausedMs: number): void;
}

export type MonitorCallResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly name?: string; readonly message: string } };

interface WorkerSlot {
  readonly worker: Worker;
  readonly control: Int32Array;
  vms: number;
  /** Set once the worker reported the global names, which proves it loaded. */
  ready: boolean;
  /** The computation the watchdog last saw, identified by VM and entry count, and since when. */
  busyVm: number;
  busyEntry: number;
  busySince: number;
  /** When the main thread last posted to this worker. */
  requestedAt: number;
  watchdog?: ReturnType<typeof setInterval>;
}

interface VmRecord {
  readonly slot: WorkerSlot;
  readonly listener: MonitorVmListener;
  created?: PromiseWithResolvers<void>;
  stopped?: PromiseWithResolvers<string | undefined>;
  snapshot?: PromiseWithResolvers<Uint8Array>;
  ended: boolean;
}

export class MonitorVm {
  constructor(
    private readonly runtime: MonitorRuntime,
    readonly vmId: number,
  ) {}

  start(defaultSummary: string): void {
    this.runtime.request(this.vmId, { type: 'start', vmId: this.vmId, defaultSummary });
  }

  settle(callId: number, result: MonitorCallResult): void {
    const json = result.ok
      ? result.value === undefined
        ? undefined
        : JSON.stringify(result.value)
      : JSON.stringify({ name: result.error.name ?? 'Error', message: result.error.message });
    this.runtime.request(this.vmId, { type: 'settle', vmId: this.vmId, callId, ok: result.ok, json });
  }

  /** Run `onStop`, if the script has one, and resolve with the error it reported. */
  stop(reason: string): Promise<string | undefined> {
    return this.runtime.stop(this.vmId, reason);
  }

  /** A gzipped snapshot of the VM, valid while it is parked on host calls. */
  snapshot(): Promise<Uint8Array> {
    return this.runtime.snapshot(this.vmId);
  }

  dispose(): void {
    this.runtime.dispose(this.vmId);
  }
}

export interface MonitorRuntimeOptions {
  readonly workers?: number;
  readonly config?: MonitorWorkerConfig;
  readonly workerPath?: string;
}

/** A small pool of worker threads, each hosting many monitor VMs. */
export class MonitorRuntime {
  private readonly slots: WorkerSlot[] = [];
  private readonly records = new Map<number, VmRecord>();
  private readonly globals = Promise.withResolvers<ReadonlySet<string>>();
  private nextVmId = 0;
  private closed = false;
  private startFailure: Error | undefined;

  constructor(private readonly options: MonitorRuntimeOptions = {}) {}

  /** Names the agent's script can use without declaring them: JavaScript built-ins and the monitor API. */
  globalNames(): Promise<ReadonlySet<string>> {
    this.ensureWorkers();
    return this.globals.promise;
  }

  create(code: string, listener: MonitorVmListener): Promise<MonitorVm> {
    return this.add(listener, (vmId) => ({ type: 'create', vmId, code }));
  }

  restore(snapshot: Uint8Array, listener: MonitorVmListener): Promise<MonitorVm> {
    return this.add(listener, (vmId) => ({ type: 'restore', vmId, snapshot }));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const record of this.records.values()) this.end(record, 'Monitor runtime closed');
    this.records.clear();
    const slots = this.slots.splice(0);
    for (const slot of slots) clearInterval(slot.watchdog);
    await Promise.all(slots.map(({ worker }) => worker.terminate()));
  }

  /** @internal */
  request(vmId: number, request: MonitorWorkerRequest): void {
    const record = this.records.get(vmId);
    if (!record || record.ended) return;
    this.post(record.slot, request);
  }

  private post(slot: WorkerSlot, request: MonitorWorkerRequest, transfer: ArrayBuffer[] = []): void {
    slot.requestedAt = Date.now();
    slot.worker.postMessage(request, transfer);
  }

  /** @internal */
  stop(vmId: number, reason: string): Promise<string | undefined> {
    const record = this.records.get(vmId);
    if (!record || record.ended) return Promise.resolve(undefined);
    if (record.stopped) return record.stopped.promise;
    const stopped = Promise.withResolvers<string | undefined>();
    record.stopped = stopped;
    this.post(record.slot, { type: 'stop', vmId, reason });
    this.deadline(record.slot, stopped.promise);
    return stopped.promise;
  }

  /** @internal */
  snapshot(vmId: number): Promise<Uint8Array> {
    const record = this.records.get(vmId);
    if (!record || record.ended) return Promise.reject(new Error('The monitor VM has ended'));
    if (record.snapshot) return record.snapshot.promise;
    const snapshot = Promise.withResolvers<Uint8Array>();
    record.snapshot = snapshot;
    this.post(record.slot, { type: 'snapshot', vmId });
    this.deadline(record.slot, snapshot.promise);
    return snapshot.promise;
  }

  /** @internal */
  dispose(vmId: number): void {
    const record = this.records.get(vmId);
    if (!record) return;
    this.records.delete(vmId);
    record.slot.vms--;
    if (!record.ended) {
      // A disposed VM runs no hooks, so it can be interrupted at once.
      this.interruptIfComputing(record.slot, vmId);
      this.post(record.slot, { type: 'dispose', vmId });
    }
    this.settleWaiters(record, 'The monitor VM was disposed');
    record.ended = true;
  }

  private interruptIfComputing(slot: WorkerSlot, vmId: number): void {
    if (Atomics.load(slot.control, 0) !== vmId) return;
    Atomics.store(slot.control, 1, vmId);
    Atomics.notify(slot.control, 1);
  }

  /**
   * A worker answers messages only between guest computations, and a synchronous loop never returns.
   * When a VM computes for ATTENTION_MS while its worker is needed, by other VMs or by a request, the
   * watchdog interrupts it.
   */
  private watch(slot: WorkerSlot): void {
    const busy = Atomics.load(slot.control, 0);
    const entry = Atomics.load(slot.control, 2);
    const now = Date.now();
    // A VM that awaits often runs many short computations; only one computation lasting 2 s counts.
    if (busy === 0 || busy !== slot.busyVm || entry !== slot.busyEntry) {
      slot.busyVm = busy;
      slot.busyEntry = entry;
      slot.busySince = now;
      return;
    }
    const needed = slot.vms > 1 || slot.requestedAt >= slot.busySince;
    if (needed && now - slot.busySince >= ATTENTION_MS) this.interruptIfComputing(slot, busy);
  }

  /** Replace a worker that leaves a stop or snapshot unanswered. */
  private deadline(slot: WorkerSlot, done: Promise<unknown>): void {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) this.workerFailed(slot, new Error('The monitor worker stopped responding'));
    }, WORKER_DEADLINE_MS);
    timer.unref();
    const finish = () => {
      settled = true;
      clearTimeout(timer);
    };
    done.then(finish, finish);
  }

  private settleWaiters(record: VmRecord, message: string): void {
    const error = new Error(message);
    record.snapshot?.reject(error);
    record.snapshot = undefined;
    record.stopped?.resolve(message);
  }

  private async add(listener: MonitorVmListener, request: (vmId: number) => MonitorWorkerRequest): Promise<MonitorVm> {
    if (this.closed) throw new Error('Monitor runtime closed');
    this.ensureWorkers();
    const slot = this.slots.reduce((best, candidate) => (candidate.vms < best.vms ? candidate : best));
    const vmId = ++this.nextVmId;
    const record: VmRecord = { slot, listener, created: Promise.withResolvers(), ended: false };
    slot.vms++;
    this.records.set(vmId, record);
    const message = request(vmId);
    this.post(slot, message, message.type === 'restore' ? [message.snapshot.buffer as ArrayBuffer] : []);
    await record.created?.promise;
    return new MonitorVm(this, vmId);
  }

  private ensureWorkers(): void {
    if (this.startFailure) throw new Error(`The monitor worker could not start: ${this.startFailure.message}`);
    if (this.slots.length > 0 || this.closed) return;
    const count = this.options.workers ?? 2;
    for (let index = 0; index < count; index++) this.slots.push(this.startWorker());
  }

  private startWorker(): WorkerSlot {
    const shared = new SharedArrayBuffer(12);
    const data: MonitorWorkerData = { ...(this.options.config ?? DEFAULT_MONITOR_WORKER_CONFIG), control: shared };
    const worker = new Worker(this.options.workerPath ?? monitorWorkerPath(), { workerData: data });
    // Monitors must not keep the process alive; Pi's shutdown stops them.
    worker.unref();
    const slot: WorkerSlot = {
      worker,
      control: new Int32Array(shared),
      vms: 0,
      ready: false,
      busyVm: 0,
      busyEntry: 0,
      busySince: 0,
      requestedAt: 0,
    };
    slot.watchdog = setInterval(() => this.watch(slot), WATCHDOG_INTERVAL_MS);
    slot.watchdog.unref();
    worker.on('message', (event: MonitorWorkerEvent) => {
      if (event.type === 'globals') slot.ready = true;
      this.receive(event);
    });
    worker.on('error', (error: unknown) =>
      this.workerFailed(slot, error instanceof Error ? error : new Error(String(error))),
    );
    worker.on('exit', () => this.workerFailed(slot, new Error('The monitor worker exited')));
    return slot;
  }

  /**
   * Fail the worker's VMs and replace it, so new monitors never land on a dead worker. A worker that
   * never loaded is not replaced: it would fail the same way, in a tight loop.
   */
  private workerFailed(slot: WorkerSlot, error: Error): void {
    const index = this.slots.indexOf(slot);
    if (index < 0) return;
    clearInterval(slot.watchdog);
    if (!slot.ready) {
      this.startFailure ??= error;
      this.globals.reject(new Error(`The monitor worker could not start: ${error.message}`));
      // Nothing else awaits globals when no monitor has started yet.
      this.globals.promise.catch(() => undefined);
    }
    if (!this.closed && slot.ready) this.slots[index] = this.startWorker();
    else this.slots.splice(index, 1);
    void slot.worker.terminate();
    for (const [vmId, record] of this.records) {
      if (record.slot !== slot) continue;
      this.records.delete(vmId);
      this.end(record, `Monitor worker failed: ${error.message}`);
    }
  }

  private end(record: VmRecord, message: string): void {
    if (record.ended) return;
    record.ended = true;
    record.created?.reject(new Error(message));
    this.settleWaiters(record, message);
    if (!record.created) record.listener.outcome({ kind: 'failed', summary: message });
  }

  private receive(event: MonitorWorkerEvent): void {
    if (event.type === 'globals') {
      this.globals.resolve(new Set(event.names));
      return;
    }
    const record = this.records.get(event.vmId);
    if (!record) return;
    switch (event.type) {
      case 'created':
        record.created?.resolve();
        record.created = undefined;
        break;
      case 'createFailed':
        this.records.delete(event.vmId);
        record.slot.vms--;
        record.ended = true;
        record.created?.reject(new Error(event.error));
        break;
      case 'call':
        record.listener.call(event.callId, event.name, event.args);
        break;
      case 'send':
        record.listener.send(event.name, event.args);
        break;
      case 'outcome':
        record.stopped?.resolve(undefined);
        record.listener.outcome(event.outcome);
        break;
      case 'stopped':
        record.stopped?.resolve(event.error);
        break;
      case 'snapshotted':
        record.snapshot?.resolve(event.snapshot);
        record.snapshot = undefined;
        break;
      case 'snapshotFailed':
        record.snapshot?.reject(new Error(event.error));
        record.snapshot = undefined;
        break;
      case 'throttled':
        record.listener.throttled(event.pausedMs);
        break;
    }
  }
}

/** Snapshots restore only into the QuickJS build that wrote them. */
export const MONITOR_SNAPSHOT_FORMAT = `quickjs-wasi@${(createRequire(import.meta.url)('quickjs-wasi/package.json') as { version: string }).version}`;
