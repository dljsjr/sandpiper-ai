import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createModelScript,
  type HarnessProcess,
  type ModelScript,
  type ProcessOptions,
} from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE } from '../../packages/core/src/system-notification.js';
import { createMonitorExtension } from './extension-factories.js';

const NOW = Date.parse('2026-12-04T22:00:00Z');
const ID = 'check-build';
const oneShot = {
  toolCall: 'set_reminder',
  arguments: { id: ID, after: '20ms', message: 'Check the build' },
};
const lookup = { toolCall: 'list_monitors', arguments: { id: ID } };

async function open(model: ModelScript, options: ProcessOptions = {}) {
  const box = await testSandbox();
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return testSession(box, model, {
    tools: ['set_reminder', 'list_monitors', 'stop_monitor'],
    ...options,
    extensions: [
      createMonitorExtension({ ...createTestHost({ cwd: box.cwd }).host, now: () => Date.now() }),
      ...(options.extensions ?? []),
    ],
  });
}

function monitorNotices(proc: HarnessProcess) {
  return proc
    .entries()
    .filter(
      (entry) => entry.type === 'custom_message' && entry.customType === SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE,
    );
}

it('schedules a one-shot reminder and wakes an idle agent at its scheduled time', async () => {
  const model = createModelScript(oneShot, { text: 'Scheduled' }, { text: 'Received' });
  const proc = await open(model);
  await proc.prompt('Remind me to check the build.');
  expect(proc.toolResults()[0]).toMatchObject({
    isError: false,
    result: {
      details: {
        domain: 'monitor',
        kind: 'registered',
        monitor: { id: ID, status: 'active', nextRunAtMs: NOW + 20, expiresAtMs: null },
      },
    },
  });
  expect(model.requests).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(20);
  await proc.session.waitForIdle();

  expect(model.requests).toHaveLength(3);
  expect(monitorNotices(proc)).toMatchObject([
    { details: { sourceId: 'monitor', data: { notice1: { id: ID, kind: 'reminder', message: 'Check the build' } } } },
  ]);
});

it('schedules an absolute reminder for tomorrow with no expiry field', async () => {
  const at = '2026-12-05T17:42:00-06:00';
  const model = createModelScript(
    { toolCall: 'set_reminder', arguments: { id: ID, at, message: 'Check the build' } },
    { text: 'Scheduled' },
    { text: 'Received' },
  );
  const proc = await open(model);
  await proc.prompt('Remind me tomorrow at 5:42 PM Central.');

  const tool = getCurrentTools(model.requests[0]?.messages ?? []).find(({ name }) => name === 'set_reminder');
  expect(tool?.parameters).toMatchObject({ required: ['id'], properties: { repeat_for: { type: 'string' } } });
  expect(tool?.parameters).not.toHaveProperty('properties.deadline');
  expect(proc.toolResults()[0]).toMatchObject({
    isError: false,
    result: { details: { kind: 'registered', monitor: { nextRunAtMs: Date.parse(at), expiresAtMs: null } } },
  });
  expect(proc.toolResults()[0]?.result.content[0]).toMatchObject({
    text: expect.stringMatching(/Scheduled for 2026-12-05T23:42:00\.000Z\./),
  });
  await vi.advanceTimersByTimeAsync(Date.parse(at) - NOW - 1);
  expect(monitorNotices(proc)).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  await proc.session.waitForIdle();
  expect(monitorNotices(proc)).toMatchObject([{ details: { data: { notice1: { id: ID, kind: 'reminder' } } } }]);
});

it('steers exactly once at the completed turn boundary when a reminder fires during a run', async () => {
  const model = createModelScript(
    oneShot,
    () => {
      vi.advanceTimersByTime(20);
      return fauxAssistantMessage('Current work done');
    },
    { text: 'Received the reminder' },
  );
  const proc = await open(model);

  await proc.prompt('Schedule a reminder and finish the current work.');

  expect(model.requests).toHaveLength(3);
  expect(monitorNotices(proc)).toMatchObject([
    { details: { data: { notice1: { id: ID, kind: 'reminder', message: 'Check the build' } } } },
  ]);
  expect(model.requests[2]?.messages).toContainEqual(
    expect.objectContaining({
      content: expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('<sandpiper_system_notification') }),
      ]),
    }),
  );
});

it('returns schedule validation failures as tool errors without retaining a reminder', async () => {
  const model = createModelScript(
    { toolCall: 'set_reminder', arguments: { id: ID, after: '10ms', at: '2026-12-04T22:01:00Z' } },
    lookup,
    { text: 'Done' },
  );
  const proc = await open(model);

  await proc.prompt('Schedule a reminder.');

  expect(proc.toolResults()).toMatchObject([
    { isError: true, result: { details: { domain: 'monitor', kind: 'invalid', id: ID } } },
    { isError: true, result: { details: { domain: 'monitor', kind: 'not-found', id: ID } } },
  ]);
});

it.each([
  [{ every: '1m' }, 'every requires repeat_for, the total time to repeat from now'],
  [{ at: '2026-12-05T17:42:00-06:00', repeat_for: '30m' }, 'Omit repeat_for with after or at'],
] as const)('explains which reminder modes use repeat_for (%j)', async (schedule, reason) => {
  const model = createModelScript(
    { toolCall: 'set_reminder', arguments: { id: ID, ...schedule } },
    { text: 'Invalid schedule' },
  );
  const proc = await open(model);
  await proc.prompt('Schedule a reminder.');

  expect(proc.toolResults()).toMatchObject([
    { isError: true, result: { details: { domain: 'monitor', kind: 'invalid', id: ID, reason } } },
  ]);
});

it('rejects a duplicate active ID and retains the original reminder', async () => {
  const model = createModelScript(
    oneShot,
    { toolCall: 'set_reminder', arguments: { id: ID, after: '2s', message: 'Replacement' } },
    lookup,
    { text: 'Done' },
  );
  const proc = await open(model);

  await proc.prompt('Schedule two reminders with the same ID.');

  expect(proc.toolResults().slice(1)).toMatchObject([
    { isError: true, result: { details: { domain: 'monitor', kind: 'invalid', id: ID } } },
    { isError: false, result: { details: { kind: 'details', monitor: { id: ID, message: 'Check the build' } } } },
  ]);
});

it('discards all occurrences of a repeating reminder canceled within a long-running tool', async () => {
  const fixture: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: 'cancel_after_work',
      label: 'Cancel after work',
      description: 'Simulate work and cancel its periodic reminder.',
      parameters: Type.Object({}),
      async execute(_callId, _input, signal, _onUpdate, ctx) {
        await vi.advanceTimersByTimeAsync(3_000);
        const stopped = await ctx.executeTool('stop_monitor', { id: ID }, { signal });
        return stopped.result;
      },
    });
  };
  const model = createModelScript(
    { toolCall: 'set_reminder', arguments: { id: ID, every: '1s', repeat_for: '4s' } },
    { toolCall: 'cancel_after_work' },
    lookup,
    { text: 'Canceled' },
  );
  const proc = await open(model, {
    extensions: [fixture],
    tools: ['set_reminder', 'list_monitors', 'stop_monitor', 'cancel_after_work'],
  });

  await proc.prompt('Schedule a reminder for the work and then cancel it.');
  await vi.advanceTimersByTimeAsync(4_000);
  await proc.session.waitForIdle();

  expect(monitorNotices(proc)).toEqual([]);
  expect(proc.toolResults().find((event) => event.toolName === 'cancel_after_work')).toMatchObject({
    isError: false,
    result: { details: { domain: 'monitor', kind: 'stopped', monitor: { id: ID } } },
  });
  expect(proc.toolResults().at(-1)).toMatchObject({
    isError: false,
    result: {
      details: {
        domain: 'monitor',
        kind: 'details',
        monitor: {
          id: ID,
          status: 'stopped',
          history: [1_000, 2_000, 3_000].map((delay) => ({ kind: 'reminder', atMs: NOW + delay })),
        },
      },
    },
  });
});

it('discards a queued one-shot notification when its completed ID is reused', async () => {
  const model = createModelScript(
    oneShot,
    () => {
      vi.advanceTimersByTime(20);
      return fauxAssistantMessage(fauxToolCall('set_reminder', { id: ID, after: '2s', message: 'Replacement' }), {
        stopReason: 'toolUse',
      });
    },
    { text: 'Replaced' },
    { text: 'Received' },
  );
  const proc = await open(model);

  await proc.prompt('Schedule and replace the reminder.');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(monitorNotices(proc)).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  await proc.session.waitForIdle();

  expect(monitorNotices(proc)).toMatchObject([
    { details: { data: { notice1: { id: ID, kind: 'reminder', message: 'Replacement' } } } },
  ]);
});

it('holds a reminder that fires during manual compaction until the session is idle', async () => {
  const fixture: ExtensionFactory = (pi) => {
    pi.on('session_before_compact', async ({ preparation }) => {
      await vi.advanceTimersByTimeAsync(2_000);
      const { firstKeptEntryId, tokensBefore } = preparation;
      return { compaction: { summary: 'Compacted', firstKeptEntryId, tokensBefore } };
    });
  };
  const model = createModelScript(oneShot, { text: 'Scheduled' }, { text: 'Ready to compact' }, { text: 'Received' });
  const proc = await open(model, { extensions: [fixture], settings: { compaction: { keepRecentTokens: 10 } } });
  await proc.prompt('Schedule a reminder. '.repeat(30));
  await proc.prompt('Prepare for compaction. '.repeat(30));

  await proc.compact();
  expect(model.requests).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(2_000);
  await proc.session.waitForIdle();

  expect(model.requests).toHaveLength(4);
  expect(monitorNotices(proc)).toMatchObject([{ details: { data: { notice1: { id: ID, kind: 'reminder' } } } }]);
});

it('/new cancels the old scheduler and permits its IDs in the new runtime', async () => {
  const model = createModelScript(oneShot, { text: 'Scheduled' });
  const proc = await open(model);
  await proc.prompt('Schedule a reminder.');

  await proc.newSession();
  await vi.advanceTimersByTimeAsync(1_000);
  await proc.session.waitForIdle();
  expect(monitorNotices(proc)).toEqual([]);

  model.enqueue(lookup, oneShot, { text: 'Scheduled again' });
  await proc.prompt('Find the old reminder and schedule a new one.');
  expect(proc.toolResults().slice(-2)).toMatchObject([
    { isError: true, result: { details: { domain: 'monitor', kind: 'not-found', id: ID } } },
    { isError: false, result: { details: { domain: 'monitor', kind: 'registered', monitor: { id: ID } } } },
  ]);
});

it('/reload replaces the old scheduler with one that delivers the saved reminder once', async () => {
  const model = createModelScript(oneShot, { text: 'Scheduled' }, { text: 'Reminded' });
  const proc = await open(model);
  await proc.prompt('Schedule a reminder.');

  await proc.reload();
  await vi.advanceTimersByTimeAsync(1_000);
  await proc.session.waitForIdle();

  expect(monitorNotices(proc)).toMatchObject([{ details: { data: { notice1: { id: ID, kind: 'reminder' } } } }]);
});
