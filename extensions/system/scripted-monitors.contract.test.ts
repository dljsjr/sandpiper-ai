import { once } from 'node:events';
import { createServer } from 'node:http';
import { getCurrentTools } from '@earendil-works/pi-ai';
import { createToolSearchExtension } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createModelScript, type HarnessProcess, type ModelScript } from '../../devtools/testing/session-harness.js';
import { createTestChild, createTestHost } from '../../devtools/testing/test-host.js';
import { createTestReporter } from '../../devtools/testing/test-reporter.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE } from '../../packages/core/src/system-notification.js';
import { registerDeferredToolHooks } from './deferred-tools.js';
import { createMonitorExtension } from './extension-factories.js';

const lookup = (id: string) => ({ toolCall: 'list_monitors', arguments: { id } });

interface SessionOptions {
  readonly discoverTools?: boolean;
  readonly now?: () => number;
}

async function open(model: ModelScript, { discoverTools = false, now }: SessionOptions = {}) {
  const box = await testSandbox();
  const fixture = createTestHost({ cwd: box.cwd });
  const monitor = createMonitorExtension({ ...fixture.host, now: now ?? fixture.host.now });
  const { reporter } = createTestReporter();
  const proc = await testSession(box, model, {
    tools: discoverTools ? undefined : ['start_monitor', 'list_monitors', 'stop_monitor'],
    extensions: discoverTools
      ? [monitor, createToolSearchExtension(), (pi) => registerDeferredToolHooks(pi, reporter)]
      : [monitor],
  });
  return { proc, fixture };
}

function monitorNotices(proc: HarnessProcess) {
  return proc
    .entries()
    .filter(
      (entry) => entry.type === 'custom_message' && entry.customType === SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE,
    );
}

async function waitForLookup(proc: HarnessProcess) {
  await vi.waitFor(() => expect(proc.toolResults().at(-1)?.toolName).toBe('list_monitors'), { timeout: 6_000 });
  await proc.session.waitForIdle();
  return proc.toolResults().at(-1);
}

it('shows the reminder guideline immediately and the monitor guideline only after discovery', async () => {
  const model = createModelScript(
    { toolCall: 'tool_search', arguments: { query: 'start_monitor' } },
    { text: 'Found the monitor tool' },
  );
  const { proc } = await open(model, { discoverTools: true });
  await proc.prompt('Find the scripted monitor tool.');

  const reminderRule = 'Use set_reminder instead of sleeping when you only need a timed wakeup.';
  const monitorRule =
    'In start_monitor handlers, return quiet() for unchanged input and done() when monitoring should stop.';
  const [initial, discovered] = model.requests;
  expect(initial?.systemPrompt).toContain(reminderRule);
  expect(initial?.systemPrompt).not.toContain(monitorRule);
  expect(discovered?.systemPrompt).toContain(monitorRule);
  const tool = getCurrentTools(discovered?.messages ?? []).find(({ name }) => name === 'start_monitor');
  expect(tool?.parameters).toMatchObject({
    required: expect.arrayContaining(['expires_after']),
    properties: { expires_after: { description: expect.stringContaining('Total monitor lifetime from now') } },
  });
  expect(tool?.parameters).not.toHaveProperty('properties.deadline');
});

it('loads a deferred delayed monitor and performs live I/O only once, after registration', async () => {
  let requests = 0;
  const server = createServer((_request, response) => response.end(String(++requests)));
  onTestFinished(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback server');
  const url = `http://127.0.0.1:${address.port}/counter`;
  const id = 'delayed';
  const model = createModelScript(
    { toolCall: 'tool_search', arguments: { query: 'start_monitor list_monitors' } },
    {
      toolCall: 'start_monitor',
      arguments: {
        id,
        after: '20ms',
        expires_after: '1m',
        code: `on('tick', async () => {
          const response = await http(${JSON.stringify(url)});
          return notify('Counter updated', { count: response.body });
        });`,
      },
    },
    { text: 'Scheduled' },
    lookup(id),
    { text: 'Received' },
  );
  const { proc, fixture } = await open(model, { discoverTools: true });
  fixture.route(url, (request) => fetch(request));

  await proc.prompt('Check the counter after a delay.');

  expect(model.requests[0]?.toolNames).not.toContain('start_monitor');
  expect(model.requests[1]?.toolNames).toContain('start_monitor');
  expect(proc.toolResults().at(-1)).toMatchObject({
    toolName: 'start_monitor',
    isError: false,
    result: { details: { domain: 'monitor', kind: 'registered', monitor: { id, status: 'active', nextRunAtMs: 20 } } },
  });
  expect(requests).toBe(0);
  expect(fixture.requests).toHaveLength(0);

  fixture.setTime(20);
  const notice = { id, kind: 'completed', message: 'Counter updated' };
  expect(await waitForLookup(proc)).toMatchObject({
    isError: false,
    result: { details: { kind: 'details', monitor: { id, status: 'completed', history: [notice] } } },
  });
  expect(requests).toBe(1);
  expect(fixture.requests).toHaveLength(1);
  expect(monitorNotices(proc)).toMatchObject([
    { details: { sourceId: 'monitor', data: { notice1: { ...notice, dataJson: '{"count":"1"}' } } } },
  ]);
});

it('preserves script state across periodic ticks and stops when the handler is done', async () => {
  const id = 'periodic';
  const model = createModelScript(
    {
      toolCall: 'start_monitor',
      arguments: {
        id,
        every: '1s',
        expires_after: '30s',
        code: `on('tick', ({ state }) => {
          state.ticks = (state.ticks ?? 0) + 1;
          return state.ticks === 2 ? done('Two ticks', { ticks: state.ticks }) : quiet();
        });`,
      },
    },
    { text: 'Scheduled' },
    lookup(id),
    { text: 'Received' },
  );
  const { proc } = await open(model, { now: Date.now });
  await proc.prompt('Let me know after two checks.');

  expect(proc.toolResults()[0]).toMatchObject({
    toolName: 'start_monitor',
    isError: false,
    result: { details: { kind: 'registered', monitor: { id, status: 'active' } } },
  });
  const notice = { id, kind: 'completed', message: 'Two ticks' };
  expect(await waitForLookup(proc)).toMatchObject({
    isError: false,
    result: {
      details: {
        kind: 'details',
        monitor: { id, status: 'completed', nextRunAtMs: null, history: [{ kind: 'quiet' }, notice] },
      },
    },
  });
  expect(monitorNotices(proc)).toMatchObject([
    { details: { data: { notice1: { ...notice, dataJson: '{"ticks":2}' } } } },
  ]);
});

it('delivers a batch of process lines and closes the source when the woken agent stops it', async () => {
  const id = 'process-feed';
  const model = createModelScript(
    {
      toolCall: 'start_monitor',
      arguments: {
        id,
        source: { type: 'process', command: 'producer' },
        expires_after: '1m',
        code: `on('event', ({ events }) => {
          const lines = events.map(event => event.line);
          return lines[0] === 'alpha' ? notify('Batch received', lines) : quiet();
        });`,
      },
    },
    { text: 'Listening' },
    { toolCall: 'stop_monitor', arguments: { id } },
    lookup(id),
    { text: 'Stopped' },
  );
  const { proc, fixture } = await open(model);
  const child = createTestChild(42);
  fixture.child('producer', [], child.process);
  await proc.prompt('Watch the process output until a batch arrives.');

  expect(proc.toolResults()[0]).toMatchObject({
    toolName: 'start_monitor',
    isError: false,
    result: { details: { kind: 'registered', monitor: { id, trigger: { kind: 'source', type: 'process' } } } },
  });
  expect(fixture.spawns).toHaveLength(1);
  child.output('stdout', 'begin\nalpha\nbeta\n');

  const notice = { id, kind: 'notify', message: 'Batch received' };
  expect(await waitForLookup(proc)).toMatchObject({
    isError: false,
    result: { details: { kind: 'details', monitor: { id, status: 'stopped', history: [{ kind: 'quiet' }, notice] } } },
  });
  expect(proc.toolResults().find(({ toolName }) => toolName === 'stop_monitor')).toMatchObject({
    isError: false,
    result: { details: { kind: 'stopped', monitor: { id } } },
  });
  expect(monitorNotices(proc)).toMatchObject([
    { details: { data: { notice1: { ...notice, dataJson: '["alpha","beta"]' } } } },
  ]);
  expect(child.signals).toEqual(['SIGKILL']);
  expect(child.disposed).toBe(true);
  expect(fixture.exitHandlerCount).toBe(0);
});

it('reports failed process cleanup to the stop caller without scheduling a wake', async () => {
  const id = 'stuck-source';
  const model = createModelScript(
    {
      toolCall: 'start_monitor',
      arguments: {
        id,
        source: { type: 'process', command: 'producer' },
        expires_after: '1m',
        code: 'on("event", () => quiet())',
      },
    },
    { toolCall: 'stop_monitor', arguments: { id } },
    lookup(id),
    { text: 'Inspected the failure' },
  );
  const { proc, fixture } = await open(model);
  const child = createTestChild(42);
  fixture.child('producer', [], {
    ...child.process,
    kill: () => {
      throw new Error('test kill failure');
    },
  });
  await proc.prompt('Start and stop the monitor.');
  expect(proc.toolResults()).toMatchObject([
    { isError: false },
    { isError: true, result: { details: { kind: 'stop-failed', monitor: { id, status: 'failed' } } } },
    {
      isError: false,
      result: { details: { kind: 'details', monitor: { status: 'failed', lastResult: { kind: 'failure' } } } },
    },
  ]);
  expect(monitorNotices(proc)).toEqual([]);
});

it('rejects a script with the wrong handler before opening its source', async () => {
  const id = 'rejected';
  const model = createModelScript(
    {
      toolCall: 'start_monitor',
      arguments: {
        id,
        source: { type: 'process', command: 'producer' },
        expires_after: '1m',
        code: `on('tick', () => quiet());`,
      },
    },
    lookup(id),
    { text: 'Rejected' },
  );
  const { proc, fixture } = await open(model);
  fixture.child('producer', [], createTestChild(42).process);
  await proc.prompt('Watch the process output.');

  expect(proc.toolResults()).toMatchObject([
    { toolName: 'start_monitor', isError: true, result: { details: { domain: 'monitor', kind: 'invalid', id } } },
    { toolName: 'list_monitors', isError: true, result: { details: { domain: 'monitor', kind: 'not-found', id } } },
  ]);
  expect(fixture.spawns).toEqual([]);
  expect(monitorNotices(proc)).toEqual([]);
});
