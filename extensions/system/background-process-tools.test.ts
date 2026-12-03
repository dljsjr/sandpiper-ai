import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { createModelScript, runPrint } from '../../devtools/testing/session-harness.js';
import { createTestChild, createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { ProcessManager, type ProcessOutput } from '../../packages/core/src/process-manager.js';
import {
  SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE,
  type SandpiperSystemNotification,
  sendSystemNotification,
} from '../../packages/core/src/system-notification.js';
import { recordingOutputBuffers } from '../../packages/core/src/test-output-buffer.js';
import { formatStreamOutput, registerBackgroundProcessTools } from './background-process-tools.js';
import { createBackgroundProcessExtension } from './neutral-capability-extension.js';

const START = 'start_background_process';
const CHECK = 'check_background_process';
const STOP = 'stop_background_process';
const request = { id: 'dev-server', command: 'server', args: ['--dev'] };

async function open(model: ReturnType<typeof createModelScript>, { exitsOnSignal = true } = {}) {
  const box = await testSandbox();
  const fake = createTestHost({ env: { EXPORTED_TOKEN: 'fixture' } });
  const child = createTestChild(42);
  fake.child(request.command, request.args, {
    ...child.process,
    kill(signal) {
      const accepted = child.process.kill(signal);
      if (exitsOnSignal) queueMicrotask(() => child.close(null, signal));
      return accepted;
    },
  });
  const buffers = recordingOutputBuffers();
  const proc = await testSession(box, model, {
    extensions: [createBackgroundProcessExtension({ host: fake.host, createOutputBuffer: buffers.create })],
    tools: [START, CHECK, STOP],
  });
  return { box, fake, child, buffers, proc };
}

const start = { toolCall: START, arguments: request };

it('starts the child in the session directory with the current exported environment', async () => {
  const model = createModelScript(start, { text: 'started' });
  const { box, fake, proc } = await open(model);
  fake.host.env.EXPORTED_TOKEN = 'updated';
  await proc.prompt('start');

  expect(model.requests[0]?.toolNames).toEqual(expect.arrayContaining([START, CHECK, STOP]));
  expect(fake.spawns).toEqual([
    { command: request.command, args: request.args, options: { cwd: box.cwd, env: { EXPORTED_TOKEN: 'updated' } } },
  ]);
  expect(proc.toolResults()[0]).toMatchObject({
    isError: false,
    result: { details: { id: request.id, pid: 42, status: 'running' } },
  });
});

it('wakes the agent on exit after closing the output buffers', async () => {
  const model = createModelScript(start, { text: 'started' });
  const { child, buffers, proc } = await open(model);
  await proc.prompt('start');
  model.enqueue(({ index }) => fauxAssistantMessage(`read event ${index}`));
  child.output('stdout', 'fixture line\n');
  child.close(0);
  await vi.waitFor(() => expect(model.requests).toHaveLength(3));
  await proc.session.waitForIdle();

  const notices = proc.entries().filter((entry) => entry.type === 'custom_message');
  expect(notices).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        customType: SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE,
        details: expect.objectContaining({
          sourceId: 'background_process',
          data: { process: { id: request.id, exitCode: 0, exitSignal: null } },
        }),
      }),
    ]),
  );
  expect(buffers.created.map(({ buffer }) => buffer.events)).toEqual([
    ['finish', 'closeTempFile'],
    ['finish', 'closeTempFile'],
  ]);
});

it('reports duplicate starts and missing lookups as tool errors', async () => {
  const model = createModelScript(
    start,
    start,
    { toolCall: CHECK, arguments: { id: 'missing' } },
    { toolCall: STOP, arguments: { id: 'missing' } },
    { text: 'done' },
  );
  const { proc, fake } = await open(model);
  await proc.prompt('run');

  expect(proc.toolResults().map(({ isError }) => isError)).toEqual([false, true, true, true]);
  expect(fake.spawns).toHaveLength(1);
  expect(
    proc
      .toolResults()
      .slice(1)
      .map(({ result }) => result.details),
  ).toMatchObject([
    { domain: 'background-process', kind: 'start-failed', id: request.id, level: 'error' },
    { domain: 'background-process', kind: 'not-found', id: 'missing', level: 'error' },
    { domain: 'background-process', kind: 'not-found', id: 'missing', level: 'error' },
  ]);
});

it('reports a requested stop itself without a second exit notification', async () => {
  const model = createModelScript(start, { toolCall: STOP, arguments: { id: request.id } }, { text: 'done' });
  const { proc, child } = await open(model);
  await proc.prompt('run');

  expect(child.signals).toEqual(['SIGTERM']);
  expect(proc.toolResults()[1]).toMatchObject({
    isError: false,
    result: { details: { id: request.id, running: false, exitSignal: 'SIGTERM' } },
  });
  expect(model.requests).toHaveLength(3);
  expect(
    proc
      .entries()
      .some(
        (entry) => entry.type === 'custom_message' && entry.customType === SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE,
      ),
  ).toBe(false);
});

it('reports a stop timeout as a tool failure', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const model = createModelScript(start, { toolCall: STOP, arguments: { id: request.id } }, { text: 'done' });
    const { proc, child } = await open(model, { exitsOnSignal: false });
    const turn = proc.prompt('run');
    await vi.waitFor(() => expect(child.signals).toEqual(['SIGTERM']));
    await vi.advanceTimersByTimeAsync(5_000);
    await turn;
    expect(proc.toolResults()[1]).toMatchObject({
      isError: true,
      result: {
        details: {
          domain: 'background-process',
          kind: 'stop-timed-out',
          level: 'error',
          id: request.id,
          signal: 'SIGTERM',
          timeoutMs: 5_000,
        },
      },
    });
    child.close(null, 'SIGTERM');
  } finally {
    vi.useRealTimers();
  }
});

it('kills the owned child on session shutdown', async () => {
  const { proc, child } = await open(createModelScript(start, { text: 'done' }));
  await proc.prompt('run');
  await proc.dispose();
  expect(child.signals).toEqual(['SIGTERM']);
});

it('does not notify the print session when the child exits after disposal', async () => {
  const box = await testSandbox();
  const fake = createTestHost();
  const child = createTestChild(42);
  fake.child(request.command, request.args, child.process);
  const buffers = recordingOutputBuffers();
  const processManager = new ProcessManager({ host: fake.host, createOutputBuffer: buffers.create });
  const model = createModelScript(start, { text: 'done' });
  const notices: SandpiperSystemNotification[] = [];
  let sessionManager: ExtensionContext['sessionManager'] | undefined;
  const result = await runPrint(
    box,
    model,
    {
      extensions: [
        {
          name: 'background-process',
          factory(pi) {
            registerBackgroundProcessTools(pi, processManager, (notice) => {
              notices.push(notice);
              sendSystemNotification(pi, notice);
            });
            pi.on('session_start', (_event, ctx) => {
              sessionManager = ctx.sessionManager;
            });
          },
        },
      ],
      tools: [START],
    },
    { initialMessage: 'run' },
  );
  expect(result.exitCode).toBe(0);
  expect(child.signals).toEqual(['SIGTERM']);

  child.close(null, 'SIGTERM');
  // Give the asynchronous exit handlers a turn to run.
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(buffers.created.map(({ buffer }) => buffer.events)).toEqual([
    ['finish', 'closeTempFile'],
    ['finish', 'closeTempFile'],
  ]);
  expect(notices).toEqual([]);
  expect(model.requests).toHaveLength(2);
  expect(
    sessionManager
      ?.getEntries()
      .filter(
        (entry) => entry.type === 'custom_message' && entry.customType === SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE,
      ),
  ).toEqual([]);
});

describe('rendering truncated background process output', () => {
  it('shows the retained range and whether the whole stream was saved', () => {
    const output: ProcessOutput = { text: 'last line', totalLines: 3_000, totalBytes: 27_889, truncated: true };
    expect(
      formatStreamOutput('STDOUT', { ...output, fullOutputFile: { kind: 'saved', path: '/fixture/full.log' } }),
    ).toContain('last line\n\n[Showing lines 3000-3000 of 3000. Full output: /fixture/full.log]');
    expect(
      formatStreamOutput('STDOUT', { ...output, fullOutputFile: { kind: 'failed', error: 'fixture failure' } }),
    ).toContain('last line\n\n[Showing lines 3000-3000 of 3000. Could not save the full output: fixture failure]');
  });
});
