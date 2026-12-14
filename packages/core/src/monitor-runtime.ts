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

/** How long a request may wait for a worker before the VM computing in it is interrupted. */
const ATTENTION_MS = 2_000;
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
    await Promise.all(slots.map(({ worker }) => worker.terminate()));
  }

  /** @internal */
  request(vmId: number, request: MonitorWorkerRequest): void {
    const record = this.records.get(vmId);
    if (!record || record.ended) return;
    record.slot.worker.postMessage(request);
  }

  /** @internal */
  stop(vmId: number, reason: string): Promise<string | undefined> {
    const record = this.records.get(vmId);
    if (!record || record.ended) return Promise.resolve(undefined);
    if (record.stopped) return record.stopped.promise;
    const stopped = Promise.withResolvers<string | undefined>();
    record.stopped = stopped;
    record.slot.worker.postMessage({ type: 'stop', vmId, reason } satisfies MonitorWorkerRequest);
    this.attend(record, vmId, true, stopped.promise);
    return stopped.promise;
  }

  /** @internal */
  snapshot(vmId: number): Promise<Uint8Array> {
    const record = this.records.get(vmId);
    if (!record || record.ended) return Promise.reject(new Error('The monitor VM has ended'));
    if (record.snapshot) return record.snapshot.promise;
    const snapshot = Promise.withResolvers<Uint8Array>();
    record.snapshot = snapshot;
    record.slot.worker.postMessage({ type: 'snapshot', vmId } satisfies MonitorWorkerRequest);
    this.attend(record, vmId, false, snapshot.promise);
    return snapshot.promise;
  }

  /** @internal */
  dispose(vmId: number): void {
    const record = this.records.get(vmId);
    if (!record) return;
    this.records.delete(vmId);
    record.slot.vms--;
    if (!record.ended) {
      this.interruptIfComputing(record.slot, vmId);
      record.slot.worker.postMessage({ type: 'dispose', vmId } satisfies MonitorWorkerRequest);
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
   * A worker answers messages only between guest computations. Interrupt a VM that keeps its worker
   * busy past ATTENTION_MS, and replace a worker that still has not answered by WORKER_DEADLINE_MS.
   */
  private attend(record: VmRecord, vmId: number, targetMayStop: boolean, done: Promise<unknown>): void {
    if (targetMayStop) this.interruptIfComputing(record.slot, vmId);
    let settled = false;
    const finish = () => {
      settled = true;
      clearTimeout(attention);
      clearTimeout(deadline);
    };
    done.then(finish, finish);
    const attention = setTimeout(() => {
      if (settled) return;
      const busy = Atomics.load(record.slot.control, 0);
      if (busy !== 0) this.interruptIfComputing(record.slot, busy);
    }, ATTENTION_MS);
    const deadline = setTimeout(() => {
      if (!settled) this.workerFailed(record.slot, new Error('The monitor worker stopped responding'));
    }, WORKER_DEADLINE_MS);
    attention.unref();
    deadline.unref();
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
    slot.worker.postMessage(message, message.type === 'restore' ? [message.snapshot.buffer as ArrayBuffer] : []);
    await record.created?.promise;
    return new MonitorVm(this, vmId);
  }

  private ensureWorkers(): void {
    if (this.slots.length > 0 || this.closed) return;
    const count = this.options.workers ?? 2;
    for (let index = 0; index < count; index++) this.slots.push(this.startWorker());
  }

  private startWorker(): WorkerSlot {
    const shared = new SharedArrayBuffer(8);
    const data: MonitorWorkerData = { ...(this.options.config ?? DEFAULT_MONITOR_WORKER_CONFIG), control: shared };
    const worker = new Worker(this.options.workerPath ?? monitorWorkerPath(), { workerData: data });
    // Monitors must not keep the process alive; Pi's shutdown stops them.
    worker.unref();
    const slot: WorkerSlot = { worker, control: new Int32Array(shared), vms: 0 };
    worker.on('message', (event: MonitorWorkerEvent) => this.receive(event));
    worker.on('error', (error: unknown) =>
      this.workerFailed(slot, error instanceof Error ? error : new Error(String(error))),
    );
    worker.on('exit', () => this.workerFailed(slot, new Error('The monitor worker exited')));
    return slot;
  }

  /** Fail the worker's VMs and replace it, so new monitors never land on a dead worker. */
  private workerFailed(slot: WorkerSlot, error: Error): void {
    const index = this.slots.indexOf(slot);
    if (index < 0) return;
    if (!this.closed) this.slots[index] = this.startWorker();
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
