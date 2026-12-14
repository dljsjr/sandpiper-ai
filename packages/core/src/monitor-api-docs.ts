interface ApiEntry {
  readonly summary: string;
  readonly declaration: string;
}

/** The monitor script API, in the compact TypeScript that `monitor_api` returns. */
export const MONITOR_API: Readonly<Record<string, ApiEntry>> = {
  spawn: {
    summary: 'Start a process and get its lines and exit',
    declaration: `/** Starts a managed process and returns at once. The process stops when the monitor ends.
 * Iterate \`lines\` (stdout and stderr, merged) with \`for await\`; \`break\` stops following without stopping the process.
 * If the process cannot start, iterating \`lines\` ends and \`exit\` rejects. At most 8 processes run at once. */
declare function spawn(command: string, args?: string[], options?: { cwd?: string }): {
  lines: AsyncIterable<string>;
  exit: Promise<{ code: number | null; signal: string | null; interrupted?: true }>;
  kill(signal?: string): void;
};`,
  },
  exec: {
    summary: 'Run a command to completion',
    declaration: `/** Runs a command directly, without a shell; use exec('sh', ['-c', '…']) for one. Nonzero exit codes resolve normally.
 * stdout and stderr keep their last 256 KiB; when longer, the full output is in stdoutFile / stderrFile.
 * No default timeout. At timeoutMs the process group is killed and the result has timedOut: true and signal 'SIGKILL'. */
declare function exec(command: string, args?: string[], options?: { timeoutMs?: number; cwd?: string }): Promise<{
  stdout: string; stderr: string; exitCode: number | null; signal?: string; timedOut?: true;
  truncated?: true; stdoutFile?: string; stderrFile?: string;
}>;`,
  },
  http: {
    summary: 'Make an HTTP request',
    declaration: `/** HTTP(S) only; redirects are not followed. The body is UTF-8 text of at most 256 KiB (JSON.parse it for JSON).
 * Pass credentials as { env: 'TOKEN', prefix: 'Bearer ' }, never as literals. Default timeout 10 s, at most 600 s. */
declare function http(url: string, options?: {
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
  headers?: Record<string, string | { env: string; prefix?: string }>;
  body?: string; timeoutMs?: number;
}): Promise<{ status: number; body: string }>;`,
  },
  read: {
    summary: 'Read a text file',
    declaration: `/** Reads a regular UTF-8 file of at most 256 KiB, relative to the monitor's working directory. */
declare function read(path: string): Promise<string>;`,
  },
  follow: {
    summary: 'Read lines appended to a file',
    declaration: `/** New lines appended to a file, like tail -f, starting from its end when iteration begins.
 * Follows the path across truncation and rotation. \`break\` stops following. */
declare function follow(path: string): AsyncIterable<string>;`,
  },
  stream: {
    summary: 'Read server-sent events',
    declaration: `/** Events from a server-sent events (SSE) endpoint. Reconnects with the last event ID; ends after repeated failures. */
declare function stream(url: string, options?: { headers?: Record<string, string | { env: string; prefix?: string }> }):
  AsyncIterable<{ event: string; id: string; data: string }>;`,
  },
  sleep: {
    summary: 'Wait for a duration',
    declaration: `/** Durations are milliseconds or an integer with ms, s, m, h, or d, such as '5m'. At most 30 days. */
declare function sleep(duration: number | string): Promise<void>;`,
  },
  poll: {
    summary: 'Call a function on an interval until it returns a value',
    declaration: `/** Calls fn, waits \`interval\` (at least 1 s), and repeats until fn returns something other than undefined.
 * By default, three failures in a row throw the last error. onError decides instead: return 'retry', or fail(…)/done(…) to end the monitor. */
declare function poll<T>(interval: number | string, fn: () => T | undefined | Promise<T | undefined>, options?: {
  onError?(error: Error, context: { failures: number }): 'retry' | Outcome | Promise<'retry' | Outcome>;
}): Promise<T>;`,
  },
  notify: {
    summary: 'Send an update without ending the monitor',
    declaration: `/** Queues an update for the agent and returns at once. Updates arrive in order; a busy agent gets them at its next turn.
 * summary: at most 1,024 characters. data: JSON of at most 16 KiB. Notify only when something changed. */
declare function notify(summary: string, data?: unknown): void;`,
  },
  done: {
    summary: 'Mark a completed outcome',
    declaration: `/** Return done(…) from the default export or onError to complete with a summary and data. */
declare function done(summary: string, data?: unknown): Outcome;`,
  },
  fail: {
    summary: 'Mark a failed outcome',
    declaration: `/** Return fail(…) from the default export or onError to end the monitor as failed. A returned fail() does not call onError. */
declare function fail(summary: string, data?: unknown): Outcome;`,
  },
  console: {
    summary: 'Write to the monitor log without notifying',
    declaration: `/** console.log/info/warn/error/debug append to the monitor's log, which list_monitors names. They never wake the agent. */
declare const console: { log(...values: unknown[]): void };`,
  },
};

const TOPICS: Readonly<Record<string, string>> = {
  module: `// A monitor is an ES module.
// - export default: the function that runs the monitor (required; it may be anonymous).
// - export function onError(error): optional; handles an error that escapes the default export.
// - export function onStop(reason): optional; runs when stop_monitor or expires_after stops it.
// No other exports and no imports. Top-level code may only declare things: the API is unavailable while the module loads.
// The module, onError, and onStop each have 10 seconds. The default export has no time limit.`,
  outcomes: `// The default export's return value decides how the monitor ends:
// nothing → completed with a default summary; a string → completed with it;
// { summary, data? } or done(…) → completed; fail(…) → failed, without calling onError; anything else → failed.
// onError(error): return nothing → failed with the error; fail(…) → failed with your summary;
// a string, { summary, data? }, or done(…) → completed. A throw in any hook fails the monitor.
// A rejection that nothing awaits counts as an error that escaped the default export.`,
  hooks: `export default async function () { /* … */ }
export function onError(error) { return fail('Deploy check failed: ' + error.message); }
export function onStop(reason) { notify('Stopped: ' + reason); }`,
  limits: `// Each VM has a 64 MiB heap. A script that computes without awaiting is paused for part of each second, not stopped.
// exec, spawn, http, and read are delayed when a monitor keeps calling them back to back; waits are never delayed.
// At most 8 processes per monitor and 32 running monitors. Updates reach the agent at most once per second.
// Processes run in their own process group and stop when the monitor ends. macOS and Linux only.
// After a session restart, a monitor resumes where it was waiting. sleep, follow, stream, read, and GET or HEAD requests
// continue; exec, other HTTP methods, and spawned processes report that they were interrupted.`,
  examples: `// Wait for a server, then run tests against it.
export default async function () {
  const server = spawn('npm', ['run', 'dev']);
  for await (const line of server.lines) if (line.includes('Listening on')) break;
  notify('Server is up, running tests');
  const tests = await exec('npm', ['test']);
  server.kill();
  return tests.exitCode === 0 ? 'Tests passed' : fail('Tests failed', { tail: tests.stdout.slice(-2000) });
}

// Poll CI until it finishes.
export default async function () {
  const run = await poll('2m', async () => {
    const r = await exec('gh', ['run', 'view', '123', '--json', 'status,conclusion']);
    const { status, conclusion } = JSON.parse(r.stdout);
    if (status === 'completed') return conclusion;
  });
  return run === 'success' ? 'CI passed' : fail('CI finished: ' + run);
}`,
};

/** One line per function, for the start_monitor description. */
export function monitorApiIndex(): string {
  return Object.entries(MONITOR_API)
    .map(([name, { summary }]) => `${name}: ${summary}`)
    .join('\n');
}

export function monitorApiSignature(name: string): string | undefined {
  return MONITOR_API[name]?.declaration;
}

/** Answer a `monitor_api` query: names, topics, or free text. */
export function lookupMonitorApi(query: string | readonly string[] | undefined): string {
  if (query === undefined || (Array.isArray(query) && query.length === 0)) {
    return `${monitorApiIndex()}\n\nTopics: ${Object.keys(TOPICS).join(', ')}`;
  }
  const terms = typeof query === 'string' ? [query] : query;
  const answers: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    const key = term.toLowerCase();
    const entry = Object.hasOwn(MONITOR_API, term)
      ? MONITOR_API[term]
      : Object.hasOwn(MONITOR_API, key)
        ? MONITOR_API[key]
        : undefined;
    const topic = Object.hasOwn(TOPICS, key) ? TOPICS[key] : undefined;
    if (entry) answers.push(entry.declaration);
    else if (topic) answers.push(topic);
    else {
      const words = key.split(/\s+/).filter(Boolean);
      const matches = [
        ...Object.values(MONITOR_API).map(({ declaration }) => declaration),
        ...Object.values(TOPICS),
      ].filter((text) => words.every((word: string) => text.toLowerCase().includes(word)));
      answers.push(
        matches.length > 0
          ? matches.slice(0, 3).join('\n\n')
          : `// No match for "${term}". Try: ${Object.keys(MONITOR_API).join(', ')}, ${Object.keys(TOPICS).join(', ')}.`,
      );
    }
  }
  return answers.join('\n\n');
}
