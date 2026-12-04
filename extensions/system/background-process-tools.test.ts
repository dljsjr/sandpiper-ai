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

function scriptChild(fake: ReturnType<typeof createTestHost>, pid: number, ignoresTerm = false) {
  const child = createTestChild(pid);
  fake.child(request.command, request.args, {
    ...child.process,
    kill(signal) {
      const accepted = child.process.kill(signal);
      if (signal !== 'SIGTERM' || !ignoresTerm) queueMicrotask(() => child.close(null, signal));
      return accepted;
    },
  });
  return child;
}

async function open(model: ReturnType<typeof createModelScript>, { ignoresTerm = false } = {}) {
  const box = await testSandbox();
  const fake = createTestHost({ env: { EXPORTED_TOKEN: 'fixture' } });
  const child = scriptChild(fake, 42, ignoresTerm);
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
    {
      command: request.command,
      args: request.args,
      options: { cwd: box.cwd, env: { EXPORTED_TOKEN: 'updated' }, processGroup: true },
    },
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
    const { proc, child } = await open(model, { ignoresTerm: true });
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

it('gives a TERM-ignoring child five seconds before force-killing it at shutdown', async () => {
  const model = createModelScript(start, { text: 'done' });
  const { proc, child } = await open(model, { ignoresTerm: true });
  await proc.prompt('run');

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let disposed = false;
    const disposal = proc.dispose().then(() => {
      disposed = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(child.signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(child.signals).toEqual(['SIGTERM']);
    expect(disposed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    await disposal;
  } finally {
    vi.useRealTimers();
  }
});

it('force-kills a child synchronously if the CLI exits during the grace period', async () => {
  const model = createModelScript(start, { text: 'done' });
  const { proc, fake, child } = await open(model, { ignoresTerm: true });
  await proc.prompt('run');

  const disposal = proc.dispose();
  await vi.waitFor(() => expect(child.signals).toEqual(['SIGTERM']));
  fake.exit();
  expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  await disposal;
});

it.each(['new', 'reload'] as const)('/%s forgets old processes and lets their IDs be reused', async (transition) => {
  const model = createModelScript(start, { text: 'started' });
  const { proc, fake } = await open(model);
  scriptChild(fake, 43);
  await proc.prompt('start');

  if (transition === 'new') await proc.newSession();
  else await proc.reload();
  expect(fake.exitHandlerCount).toBe(0);

  model.enqueue({ toolCall: CHECK, arguments: { id: request.id } }, start, { text: 'started again' });
  await proc.prompt('start again');

  expect(proc.toolResults().slice(-2)).toMatchObject([
    { isError: true, result: { details: { domain: 'background-process', kind: 'not-found', id: request.id } } },
    { isError: false, result: { details: { id: request.id, pid: 43, status: 'running' } } },
  ]);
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
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const printing = runPrint(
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
    await vi.waitFor(() => expect(child.signals).toEqual(['SIGTERM']));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect((await printing).exitCode).toBe(0);
  } finally {
    vi.useRealTimers();
  }

  child.close(null, 'SIGKILL');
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
