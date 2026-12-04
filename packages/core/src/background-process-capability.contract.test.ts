import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkBackgroundProcess,
  startBackgroundProcess,
  stopBackgroundProcess,
} from './background-process-capability.js';
import { createNodeHost } from './node-host.js';
import { ProcessManager } from './process-manager.js';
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

describe('background process capability operations', () => {
  let processManager: ProcessManager;

  beforeEach(() => {
    processManager = new ProcessManager({
      host: createNodeHost(),
      createOutputBuffer: recordingOutputBuffers().create,
    });
  });

  afterEach(() => processManager.shutdown());

  it('starts a background process through the package-owned operation', () => {
    const result = startBackgroundProcess(processManager, {
      id: 'server',
      command: 'sleep',
      args: ['60'],
      cwd: '/tmp',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.process.id).toBe('server');
      expect(result.process.running).toBe(true);
      expect(result.process.pid).toBeDefined();
    }
  });

  it('returns a typed start failure and keeps the existing process when a start reuses its ID', () => {
    const original = processManager.spawn({ id: 'server', command: 'sleep', args: ['60'] });

    const result = startBackgroundProcess(processManager, {
      id: 'server',
      command: 'echo',
      args: ['duplicate'],
    });

    expect(result.ok).toBe(false);
    expect(processManager.get('server')).toBe(original);
  });

  it('checks process status and requested output through package-owned logic', async () => {
    const started = processManager.spawn({
      id: 'job',
      command: 'bash',
      args: ['-c', 'echo line1; echo line2; echo err >&2'],
    });
    await waitFor(() => expect(started.running).toBe(false), { timeout: 2000 });

    const result = await checkBackgroundProcess(processManager, {
      id: 'job',
      includeStdout: true,
      includeStderr: true,
      tailLines: 1,
    });

    expect(result.found).toBe(true);
    if (result.found) {
      expect(result.process.running).toBe(false);
      expect(result.stdout).toEqual({ text: 'line2', totalLines: 2, totalBytes: 12, truncated: false });
      expect(result.stderr).toEqual({ text: 'err', totalLines: 1, totalBytes: 4, truncated: false });
    }
  });

  it('reports the status when a clearing check starts, even if the process exits during the close', async () => {
    const buffers = recordingOutputBuffers();
    processManager = new ProcessManager({ host: createNodeHost(), createOutputBuffer: buffers.create });
    const started = processManager.spawn({
      id: 'job',
      command: process.execPath,
      args: [
        '-e',
        `process.on('SIGTERM', () => process.stdout.write('final\\n', () => process.exit(7)));
process.stdout.write('initial\\n');
setInterval(() => {}, 1000);`,
      ],
    });
    const stdout = buffers.created.find(({ stream }) => stream === 'stdout')?.buffer;
    if (!stdout) throw new Error('Missing stdout buffer');
    await waitFor(() => expect(stdout.snapshot().content).toBe('initial\n'), { timeout: 3000 });

    const close = Promise.withResolvers<void>();
    vi.spyOn(stdout, 'closeTempFile').mockReturnValue(close.promise);
    const clearing = checkBackgroundProcess(processManager, { id: 'job', includeStdout: true, clearBuffer: true });
    try {
      started.kill('SIGTERM');
      await waitFor(() => expect(started.running).toBe(false), { timeout: 3000 });
    } finally {
      close.resolve();
    }

    expect(await clearing).toMatchObject({
      process: { running: true, exitCode: null },
      stdout: { text: 'initial' },
    });
    expect(await checkBackgroundProcess(processManager, { id: 'job', includeStdout: true })).toMatchObject({
      process: { running: false, exitCode: 7 },
      stdout: { text: 'final' },
    });
  });

  it('returns a typed miss for an unknown process id', async () => {
    const result = await checkBackgroundProcess(processManager, { id: 'missing' });

    expect(result).toEqual({ found: false, id: 'missing' });
  });

  describe('stopping a process', () => {
    it('signals a running process and reports its exit', async () => {
      processManager.spawn({ id: 'server', command: 'sleep', args: ['60'] });

      const result = await stopBackgroundProcess(processManager, { id: 'server', signal: 'SIGTERM', timeoutMs: 2000 });

      expect(result).toMatchObject({ found: true, wasRunning: true, exited: true });
      if (result.found) expect(result.process).toMatchObject({ running: false, exitSignal: 'SIGTERM' });
    });

    it('reports a process that is still running when the wait ends', async () => {
      const started = processManager.spawn({
        id: 'stubborn',
        command: 'sh',
        args: ['-c', 'trap "" TERM; exec sleep 30'],
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));

        const result = await stopBackgroundProcess(processManager, {
          id: 'stubborn',
          signal: 'SIGTERM',
          timeoutMs: 200,
        });
        expect(result).toMatchObject({ found: true, wasRunning: true, exited: false });
        expect(started.running).toBe(true);
      } finally {
        started.kill('SIGKILL');
      }
    });

    it('reports an already exited process without signalling it', async () => {
      const started = processManager.spawn({ id: 'done', command: 'true' });
      await waitFor(() => expect(started.running).toBe(false), { timeout: 2000 });

      const result = await stopBackgroundProcess(processManager, { id: 'done', signal: 'SIGTERM', timeoutMs: 200 });

      expect(result).toMatchObject({ found: true, wasRunning: false, exited: true });
      if (result.found) expect(result.process.exitCode).toBe(0);
    });

    it('returns a typed miss for an unknown process id', async () => {
      expect(await stopBackgroundProcess(processManager, { id: 'missing', signal: 'SIGTERM', timeoutMs: 200 })).toEqual(
        {
          found: false,
          id: 'missing',
        },
      );
    });
  });
});
