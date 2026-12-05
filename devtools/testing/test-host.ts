import { expect, onTestFinished } from 'vitest';
import type { Host, RunOptions, RunResult, SpawnedProcess, SpawnOptions } from '../../packages/core/src/host.js';

type HostValues = Pick<Host, 'env' | 'argv' | 'cwd' | 'platform' | 'pid' | 'uid' | 'homeDir' | 'tmpDir'>;

type UnscriptedCall =
  | { readonly kind: 'run' | 'spawn'; readonly command: string; readonly args: readonly string[] }
  | { readonly kind: 'fetch'; readonly method: string; readonly url: string };

interface TestHostOptions extends Partial<HostValues> {
  readonly now?: number;
  readonly alivePids?: readonly number[];
  readonly expectedUnscripted?: readonly UnscriptedCall[];
}

interface CommandCall<Options> {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: Options;
}

type CommandResponse =
  | Partial<RunResult>
  | ((call: CommandCall<RunOptions>) => Partial<RunResult> | Promise<Partial<RunResult>>);
type FetchResponse = (request: Request) => Response | Promise<Response>;

export function createFetchFixture(respond: FetchResponse) {
  const requests: Request[] = [];
  const fetch: Host['fetch'] = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    request.signal.throwIfAborted();
    const response = await respond(request);
    // Response's constructor has no URL argument. Match the wire response API for unredirected fixtures.
    if (!response.url) Object.defineProperty(response, 'url', { value: request.url });
    return response;
  };
  return { fetch, requests };
}

function commandTable<T>() {
  const table = new Map<string, T[]>();
  const key = (command: string, args: readonly string[]) => JSON.stringify([command, args]);
  return {
    add(command: string, args: readonly string[], response: T) {
      const name = key(command, args);
      const queue = table.get(name) ?? [];
      queue.push(response);
      table.set(name, queue);
    },
    take(command: string, args: readonly string[]): T | undefined {
      return table.get(key(command, args))?.shift();
    },
  };
}

export function createTestHost(options: TestHostOptions = {}) {
  const { env, now = 0, alivePids = [], expectedUnscripted = [], ...values } = options;
  const unscripted: UnscriptedCall[] = [];
  // A consumer may catch the immediate failure, so assert independently after cleanup.
  onTestFinished(() => expect(unscripted).toEqual(expectedUnscripted));

  function rejectUnscripted(call: UnscriptedCall): never {
    unscripted.push(call);
    throw new Error(`Unscripted Host call: ${JSON.stringify(call)}`);
  }
  const commands: CommandCall<RunOptions>[] = [];
  const spawns: CommandCall<SpawnOptions>[] = [];
  const handlers = new Set<() => void>();
  const runTable = commandTable<CommandResponse>();
  const spawnTable = commandTable<SpawnedProcess>();
  const routes = new Map<string, FetchResponse>();
  const { fetch, requests } = createFetchFixture((request) => {
    const route = routes.get(request.url);
    if (!route) rejectUnscripted({ kind: 'fetch', method: request.method, url: request.url });
    return route(request);
  });
  let time = now;
  let exitCode: number | undefined;
  let title: string | undefined;

  const host: Host = {
    argv: [],
    cwd: '/sandbox/project',
    platform: 'linux',
    pid: 1,
    uid: 1_000,
    homeDir: '/sandbox/home',
    tmpDir: '/sandbox/tmp',
    ...values,
    env: { ...env },
    now: () => time,
    fetch,
    async run(command, args, options = {}) {
      const call = {
        command,
        args: [...args],
        options: { ...options, ...(options.env && { env: { ...options.env } }) },
      };
      commands.push(call);
      options.signal?.throwIfAborted();
      const response = runTable.take(command, args);
      if (response === undefined) rejectUnscripted({ kind: 'run', command, args: [...args] });
      const result = typeof response === 'function' ? await response(call) : response;
      options.signal?.throwIfAborted();
      return { exitCode: 0, signal: null, stdout: '', stderr: '', ...result };
    },
    spawn(command, args, options) {
      spawns.push({
        command,
        args: [...args],
        options: { ...options, ...(options.env && { env: { ...options.env } }) },
      });
      return spawnTable.take(command, args) ?? rejectUnscripted({ kind: 'spawn', command, args: [...args] });
    },
    isProcessAlive: (pid) => pid === host.pid || alivePids.includes(pid),
    onExit(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    setExitCode(code) {
      exitCode = code;
    },
    setTitle(value) {
      title = value;
    },
  };

  return {
    host,
    commands,
    spawns,
    requests,
    unscripted,
    get exitCode() {
      return exitCode;
    },
    get exitHandlerCount() {
      return handlers.size;
    },
    get title() {
      return title;
    },
    command: runTable.add,
    child: spawnTable.add,
    route(url: string, response: FetchResponse) {
      routes.set(new URL(url).href, response);
    },
    setTime(value: number) {
      time = value;
    },
    exit() {
      for (const handler of handlers) {
        handlers.delete(handler);
        handler();
      }
    },
  };
}

export function createTestChild(pid: number | undefined) {
  const listeners = {
    spawn: [] as Array<() => void>,
    exit: [] as Array<(code: number | null, signal: NodeJS.Signals | null) => void>,
    close: [] as Array<(code: number | null, signal: NodeJS.Signals | null) => void>,
    error: [] as Array<(error: Error) => void>,
    stdout: [] as Array<(data: Buffer) => void>,
    stderr: [] as Array<(data: Buffer) => void>,
  };
  const signals: NodeJS.Signals[] = [];
  let referenced = true;
  let disposed = false;
  let stdioClosed = false;
  let alive = pid !== undefined;
  const child: SpawnedProcess = {
    pid,
    onOutput: (stream, handler) => {
      listeners[stream].push(handler);
    },
    onSpawn: (handler) => {
      listeners.spawn.push(handler);
    },
    onExit: (handler) => {
      listeners.exit.push(handler);
    },
    onClose: (handler) => {
      listeners.close.push(handler);
    },
    onError: (handler) => {
      listeners.error.push(handler);
    },
    isAlive: () => alive && !disposed,
    kill: (signal) => {
      if (!alive || disposed) return false;
      signals.push(signal);
      return true;
    },
    closeStdio: () => {
      stdioClosed = true;
    },
    dispose: () => {
      disposed = true;
      stdioClosed = true;
    },
    unref: () => {
      referenced = false;
    },
  };
  return {
    process: child,
    signals,
    get disposed() {
      return disposed;
    },
    get stdioClosed() {
      return stdioClosed;
    },
    get referenced() {
      return referenced;
    },
    start() {
      for (const handler of listeners.spawn.splice(0)) handler();
    },
    output(stream: 'stdout' | 'stderr', data: Buffer | string) {
      const chunk = typeof data === 'string' ? Buffer.from(data) : data;
      for (const handler of listeners[stream]) handler(chunk);
    },
    error(error: Error) {
      for (const handler of listeners.error) handler(error);
    },
    close(code: number | null, signal: NodeJS.Signals | null = null) {
      if (alive) {
        alive = false;
        for (const handler of listeners.exit.splice(0)) handler(code, signal);
      }
      for (const handler of listeners.close.splice(0)) handler(code, signal);
    },
  };
}
