import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopBackgroundProcess } from './background-process-capability.js';
import { createNodeHost } from './node-host.js';
import { ManagedProcess, ProcessManager, type ProcessOutputBuffer } from './process-manager.js';
import { recordingOutputBuffers } from './test-output-buffer.js';

interface WaitForOptions {
  readonly timeout?: number;
  readonly interval?: number;
}

async function waitFor(assertion: () => void, options: WaitForOptions = {}): Promise<void> {
  const timeout = options.timeout ?? 1000;
  const interval = options.interval ?? 10;
  const deadline = Date.now() + timeout;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, interval);
    });
  }

  throw lastError instanceof Error ? lastError : new Error(`waitFor timed out after ${timeout}ms`);
}

async function isRunning(pid: number): Promise<boolean> {
  // A killed grandchild may remain a zombie until its new parent reaps it.
  const { stdout } = await createNodeHost().run('ps', ['-o', 'stat=', '-p', String(pid)]);
  const state = stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

async function cleanUpGrandchild(pid: number) {
  if (!(await isRunning(pid))) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
  await vi.waitFor(async () => expect(await isRunning(pid)).toBe(false), { timeout: 2000 });
}

async function withGrandchild(
  pm: ProcessManager,
  script: string,
  run: (grandchildPid: number, child: ManagedProcess) => Promise<void>,
) {
  const proc = pm.spawn({ id: 'family', command: '/bin/sh', args: ['-c', script] });
  async function readPid() {
    return Number((await proc.readStdout()).text);
  }
  try {
    await vi.waitFor(async () => expect(await readPid()).toBeGreaterThan(0), { timeout: 2000 });
    await run(await readPid(), proc);
  } finally {
    proc.kill('SIGKILL');
    const pid = await readPid();
    if (pid > 0) await cleanUpGrandchild(pid);
  }
}

describe('ProcessManager', () => {
  let pm: ProcessManager;
  let buffers: ReturnType<typeof recordingOutputBuffers>;

  beforeEach(() => {
    buffers = recordingOutputBuffers();
    pm = new ProcessManager({ host: createNodeHost(), createOutputBuffer: buffers.create });
  });

  afterEach(() => pm.shutdown());

  // ─── spawn ──────────────────────────────────────────────────────

  describe('spawn', () => {
    it('should spawn a process and return a ManagedProcess', () => {
      const proc = pm.spawn({ id: 'test', command: 'echo', args: ['hello'] });
      expect(proc).toBeInstanceOf(ManagedProcess);
      expect(proc.id).toBe('test');
      expect(proc.pid).toBeDefined();
    });

    it('should throw if a process with the ID is still running', () => {
      pm.spawn({ id: 'test', command: 'sleep', args: ['10'] });
      expect(() => pm.spawn({ id: 'test', command: 'echo' })).toThrow(Error);
    });

    it('should allow reuse of ID after the previous process exited, without an explicit remove', async () => {
      const first = pm.spawn({ id: 'test', command: 'true' });
      await waitFor(() => expect(first.running).toBe(false), { timeout: 2000 });

      const second = pm.spawn({ id: 'test', command: 'echo', args: ['world'] });
      expect(second.id).toBe('test');
      expect(second).not.toBe(first);
    });

    it('should allow reuse of ID after the previous process was killed externally', async () => {
      const first = pm.spawn({ id: 'test', command: 'sleep', args: ['60'] });
      // Simulate a kill delivered outside this process's own kill() call (e.g. `kill -9`
      // from another terminal) — the OS still notifies us via the child's exit event.
      first.kill('SIGKILL');
      await waitFor(() => expect(first.running).toBe(false), { timeout: 2000 });

      const second = pm.spawn({ id: 'test', command: 'echo', args: ['world'] });
      expect(second.id).toBe('test');
    });
  });

  // ─── get ──────────────────────────────────────────────────────

  describe('get', () => {
    it('should return the process by ID', () => {
      pm.spawn({ id: 'test', command: 'sleep', args: ['10'] });
      expect(pm.get('test')).toBeDefined();
      expect(pm.get('test')?.id).toBe('test');
    });

    it('should return undefined for unknown ID', () => {
      expect(pm.get('nonexistent')).toBeUndefined();
    });
  });

  // ─── shutdown ──────────────────────────────────────────────────

  describe('shutdown', () => {
    it('should kill all running processes', async () => {
      const a = pm.spawn({ id: 'a', command: 'sleep', args: ['60'] });
      const b = pm.spawn({ id: 'b', command: 'sleep', args: ['60'] });
      await pm.shutdown();
      expect(a.running).toBe(false);
      expect(b.running).toBe(false);
    });

    it('force-kills a grandchild that inherits SIGTERM immunity', async () => {
      await withGrandchild(pm, 'trap "" TERM; sleep 60 & printf "%s\\n" "$!"; wait', async (pid) => {
        expect(await isRunning(pid)).toBe(true);
        await pm.shutdown();
        await vi.waitFor(async () => expect(await isRunning(pid)).toBe(false), { timeout: 1000 });
      });
    });

    it('returns promptly when the group leader is gone but a grandchild holds the pipes open', async () => {
      await withGrandchild(pm, 'sleep 60 & printf "%s\\n" "$!"; exit 0', async (pid, leader) => {
        const leaderPid = leader.pid;
        if (leaderPid === undefined) throw new Error('Missing leader PID');
        await vi.waitFor(async () => expect(await isRunning(leaderPid)).toBe(false), { timeout: 2000 });
        expect(await isRunning(pid)).toBe(true);

        const started = performance.now();
        await pm.shutdown();

        expect(performance.now() - started).toBeLessThan(2000);
        expect(await isRunning(pid)).toBe(false);
      });
    });

    it('force-kills a real child that ignores SIGTERM', async () => {
      const fixture = mkdtempSync(join(tmpdir(), 'sandpiper-term-'));
      const ready = join(fixture, 'ready');
      const proc = pm.spawn({
        id: 'stubborn',
        command: 'sh',
        args: ['-c', 'trap "" TERM; : > "$1"; exec sleep 30', 'sh', ready],
      });
      try {
        const pid = proc.pid;
        if (pid === undefined) throw new Error('Missing child PID');
        await waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 2000 });

        await pm.shutdown();

        await waitFor(() => expect(proc.running).toBe(false), { timeout: 2000 });
        expect(proc.exitSignal).toBe('SIGKILL');
        expect(createNodeHost().isProcessAlive(pid)).toBe(false);
      } finally {
        proc.kill('SIGKILL');
        rmSync(fixture, { recursive: true, force: true });
      }
    });
  });

  it('stops a grandchild even after the leader and its pipes close', async () => {
    const script = 'sleep 60 </dev/null >/dev/null 2>&1 & printf "%s\\n" "$!"; exit 0';
    await withGrandchild(pm, script, async (pid, leader) => {
      await vi.waitFor(() => {
        expect(buffers.created.map(({ buffer }) => buffer.events)).toEqual([
          ['finish', 'closeTempFile'],
          ['finish', 'closeTempFile'],
        ]);
      });
      expect(await isRunning(pid)).toBe(true);

      const result = await stopBackgroundProcess(pm, { id: leader.id, signal: 'SIGTERM', timeoutMs: 2000 });

      expect(result).toMatchObject({ found: true, wasRunning: true, exited: true, process: { running: false } });
      expect(await isRunning(pid)).toBe(false);
    });
  });

  // ─── output buffering ──────────────────────────────────────────

  describe('output buffering', () => {
    it('writes each stream to the buffer created for that process and stream', async () => {
      const proc = pm.spawn({ id: 'test', command: 'bash', args: ['-c', 'echo out; echo err >&2'] });
      await waitFor(() => expect(proc.running).toBe(false), { timeout: 2000 });

      expect(buffers.created.map(({ processId, stream }) => [processId, stream])).toEqual([
        ['test', 'stdout'],
        ['test', 'stderr'],
      ]);
      expect(await proc.readStdout()).toEqual({ text: 'out', totalLines: 1, totalBytes: 4, truncated: false });
      expect(await proc.readStderr()).toMatchObject({ text: 'err', totalLines: 1 });
    });

    it('keeps blank lines and returns the last N lines when asked for a tail', async () => {
      const proc = pm.spawn({ id: 'test', command: 'bash', args: ['-c', 'echo line1; echo; echo line3'] });
      await waitFor(() => expect(proc.running).toBe(false), { timeout: 2000 });

      expect((await proc.readStdout()).text).toBe('line1\n\nline3');
      expect((await proc.readStdout({ tail: 2 })).text).toBe('\nline3');
    });

    it('starts a fresh buffer for the stream after a read that clears it', async () => {
      const proc = pm.spawn({ id: 'test', command: 'echo', args: ['hello'] });
      await waitFor(() => expect(proc.running).toBe(false), { timeout: 2000 });

      expect((await proc.readStdout({ clear: true })).text).toBe('hello');
      expect(await proc.readStdout()).toMatchObject({ text: '', totalLines: 0 });
      expect(buffers.created.filter(({ stream }) => stream === 'stdout')).toHaveLength(2);
    });

    it('detaches a live stream and waits for the final file result when clearing it', async () => {
      const proc = pm.spawn({ id: 'test', command: 'sleep', args: ['60'] });
      const buffer = buffers.created.find(({ stream }) => stream === 'stdout')?.buffer;
      if (!buffer) throw new Error('Missing stdout buffer');
      const close = Promise.withResolvers<void>();
      let fullOutputFile: ReturnType<ProcessOutputBuffer['snapshot']>['fullOutputFile'] = {
        kind: 'saved',
        path: '/provisional.log',
      };
      vi.spyOn(buffer as ProcessOutputBuffer, 'snapshot').mockImplementation(() => ({
        content: 'retained tail',
        truncation: { truncated: true, totalLines: 3000, totalBytes: 30000 },
        fullOutputFile,
      }));
      vi.spyOn(buffer, 'closeTempFile').mockImplementation(async () => {
        await close.promise;
        fullOutputFile = { kind: 'failed', error: 'no space left' };
      });

      const clearing = proc.readStdout({ clear: true });
      const freshOutput = await proc.readStdout();
      close.resolve();
      expect(freshOutput).toMatchObject({ text: '', totalLines: 0 });

      expect(await clearing).toMatchObject({
        text: 'retained tail',
        fullOutputFile: { kind: 'failed', error: 'no space left' },
      });
    });

    it('reuses the in-flight file close when clearing a stream as the process exits', async () => {
      const proc = pm.spawn({ id: 'test', command: 'echo', args: ['hello'] });
      const buffer = buffers.created.find(({ stream }) => stream === 'stdout')?.buffer;
      if (!buffer) throw new Error('Missing stdout buffer');
      const closeStarted = Promise.withResolvers<void>();
      const closeFinished = Promise.withResolvers<void>();
      const close = vi.spyOn(buffer, 'closeTempFile').mockImplementation(() => {
        closeStarted.resolve();
        return closeFinished.promise;
      });

      await closeStarted.promise;
      const clearing = proc.readStdout({ clear: true });
      closeFinished.resolve();

      expect((await clearing).text).toBe('hello');
      expect(close).toHaveBeenCalledOnce();
      expect(await proc.readStdout()).toMatchObject({ text: '', totalLines: 0 });
    });

    it('finishes both buffers and closes their files before it reports the exit', async () => {
      const proc = pm.spawn({ id: 'test', command: 'true' });
      const eventsAtExit: string[][] = [];
      proc.onExit(() => eventsAtExit.push(...buffers.created.map(({ buffer }) => [...buffer.events])));
      await waitFor(() => expect(eventsAtExit).toHaveLength(2), { timeout: 2000 });

      expect(eventsAtExit).toEqual([
        ['finish', 'closeTempFile'],
        ['finish', 'closeTempFile'],
      ]);
    });
  });

  // ─── exit tracking ─────────────────────────────────────────────

  describe('exit tracking', () => {
    it('should track exit code on success', async () => {
      const proc = pm.spawn({ id: 'test', command: 'true' });
      await waitFor(() => expect(proc.running).toBe(false), { timeout: 2000 });
      expect(proc.exitCode).toBe(0);
    });

    it('should track exit code on failure', async () => {
      const proc = pm.spawn({ id: 'test', command: 'false' });
      await waitFor(() => expect(proc.running).toBe(false), { timeout: 2000 });
      expect(proc.exitCode).toBe(1);
    });

    it('should track exit signal on kill', async () => {
      const proc = pm.spawn({ id: 'test', command: 'sleep', args: ['60'] });
      proc.kill('SIGKILL');
      await waitFor(() => expect(proc.running).toBe(false), { timeout: 2000 });
      expect(proc.exitSignal).toBe('SIGKILL');
    });
  });

  // ─── callbacks ─────────────────────────────────────────────────

  describe('callbacks', () => {
    it('should call onExit handler', async () => {
      const proc = pm.spawn({ id: 'test', command: 'true' });
      const exits: Array<{ code: number | null; signal: string | null }> = [];
      proc.onExit((code, signal) => exits.push({ code, signal }));
      await waitFor(() => expect(exits).toHaveLength(1), { timeout: 2000 });
      expect(exits[0]?.code).toBe(0);
    });

    it('does not call an unsubscribed exit handler when the child closes', async () => {
      const proc = pm.spawn({ id: 'test', command: 'true' });
      const unsubscribed: Array<number | null> = [];
      const subscribed: Array<number | null> = [];
      const unsubscribe = proc.onExit((code) => unsubscribed.push(code));
      proc.onExit((code) => subscribed.push(code));
      unsubscribe();

      await waitFor(() => expect(subscribed).toEqual([0]), { timeout: 2000 });
      expect(unsubscribed).toEqual([]);
    });
  });

  // ─── info ──────────────────────────────────────────────────────

  describe('info', () => {
    it('should return correct info for running process', () => {
      const proc = pm.spawn({ id: 'test', command: 'sleep', args: ['60'] });
      const info = proc.info;
      expect(info.id).toBe('test');
      expect(info.running).toBe(true);
      expect(info.pid).toBeDefined();
      expect(info.exitCode).toBeNull();
    });

    it('should return correct info for exited process', async () => {
      const proc = pm.spawn({ id: 'test', command: 'bash', args: ['-c', 'exit 42'] });
      await waitFor(() => expect(proc.running).toBe(false), { timeout: 2000 });
      const info = proc.info;
      expect(info.running).toBe(false);
      expect(info.exitCode).toBe(42);
    });
  });

  // ─── error handling ────────────────────────────────────────────

  describe('error handling', () => {
    it('should handle spawn failure for nonexistent command', async () => {
      const proc = pm.spawn({ id: 'test', command: 'nonexistent-command-that-does-not-exist' });
      await waitFor(() => expect(proc.running).toBe(false), { timeout: 2000 });
      expect(proc.exitCode).not.toBeNull();
      expect((await proc.readStderr()).text).toContain('spawn error');
    });

    it('should report a spawn failure as one exit, with the code that exitCode reports', async () => {
      const proc = pm.spawn({ id: 'test', command: 'nonexistent-command-that-does-not-exist' });
      const exits: Array<[number | null, string | null]> = [];
      proc.onExit((code, signal) => exits.push([code, signal]));
      await waitFor(() => expect(exits.length).toBeGreaterThan(0), { timeout: 2000 });
      expect(exits).toEqual([[-constants.errno.ENOENT, null]]);
      expect(proc.exitCode).toBe(-constants.errno.ENOENT);
    });
  });
});
