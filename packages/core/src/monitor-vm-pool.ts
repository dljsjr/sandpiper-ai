interface Admission {
  readonly grant: () => void;
}

/** Monitor runs reserve a slot before loading the VM, and transfer it to the worker until actual exit. */
class MonitorWorkerPool {
  private active = 0;
  private readonly waiting: Admission[] = [];

  constructor(
    private readonly limit: number,
    private readonly backlog: number,
  ) {}

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.active < this.limit) return Promise.resolve(this.reserve());
    if (this.waiting.length >= this.backlog) return Promise.reject(new Error('Too many monitor runs are queued'));
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const index = this.waiting.indexOf(admission);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(signal.reason);
      };
      const admission = {
        grant: () => {
          signal.removeEventListener('abort', cancel);
          resolve(this.reserve());
        },
      };
      this.waiting.push(admission);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  private reserve(): () => void {
    this.active += 1;
    return () => {
      this.active -= 1;
      this.waiting.shift()?.grant();
    };
  }
}

const workers = new MonitorWorkerPool(4, 64);

export async function withMonitorWorker<T>(
  signal: AbortSignal,
  run: (acquireWorker: () => () => void) => Promise<T>,
): Promise<T> {
  const release = await workers.acquire(AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
  let transferred = false;
  let ended = false;
  try {
    signal.throwIfAborted();
    return await run(() => {
      signal.throwIfAborted();
      // Wasm compilation is asynchronous. A timed-out or cancelled run must not launch a worker later.
      if (ended || transferred) throw new Error('Monitor run cannot start a worker after completion');
      transferred = true;
      return release;
    });
  } finally {
    ended = true;
    if (!transferred) release();
  }
}
