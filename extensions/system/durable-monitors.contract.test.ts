import { readFile, writeFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { createModelScript, type HarnessProcess, type ScriptStep } from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE } from '../../packages/core/src/system-notification.js';
import { createMonitorExtension } from './extension-factories.js';
import type { MonitorToolOutcome } from './monitor-outcome.js';

const list = (): ScriptStep => ({ toolCall: 'list_monitors', arguments: {} });

async function open(...steps: ScriptStep[]) {
  return openSession('memory', ...steps);
}

async function openSession(session: 'memory' | 'new-file', ...steps: ScriptStep[]) {
  const box = await testSandbox();
  const fixture = createTestHost({ cwd: box.cwd });
  const model = createModelScript(...steps);
  const proc = await testSession(box, model, {
    mode: 'rpc',
    session,
    tools: ['set_reminder', 'start_monitor', 'list_monitors', 'stop_monitor'],
    extensions: [createMonitorExtension(fixture.host)],
  });
  return { proc, fixture, model };
}

function monitorNotices(proc: HarnessProcess) {
  return proc
    .entries()
    .filter(
      (entry) => entry.type === 'custom_message' && entry.customType === SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE,
    );
}

function listedIds(proc: HarnessProcess) {
  const details: MonitorToolOutcome | undefined = proc.toolResults().at(-1)?.result.details;
  if (details?.kind !== 'listed') throw new Error('Expected the last tool call to list monitors');
  return details.monitors.filter(({ status }) => status === 'active' || status === 'running').map(({ id }) => id);
}

function leafId(proc: HarnessProcess) {
  const leaf = proc.branch().at(-1);
  if (!leaf) throw new Error('Expected a session entry');
  return leaf.id;
}

it('restores a pending reminder after the session reloads', async () => {
  const { proc } = await open(
    { toolCall: 'set_reminder', arguments: { id: 'tea', after: '5m', message: 'Tea' } },
    { text: 'Scheduled' },
    list(),
    { text: 'Listed' },
  );
  await proc.prompt('Remind me about tea.');

  await proc.reload();
  await proc.prompt('What is pending?');

  expect(listedIds(proc)).toEqual(['tea']);
});

const probe = (code = 'export default async () => { await sleep("1h"); };'): ScriptStep => ({
  toolCall: 'start_monitor',
  arguments: { id: 'probe', code },
});

function results(proc: HarnessProcess) {
  return proc
    .entries()
    .flatMap((entry) =>
      entry.type === 'custom' && entry.customType === 'sandpiper:monitor-result' ? [entry.data] : [],
    );
}

it('resumes a scripted monitor from its snapshot after the session reloads, with its state intact', async () => {
  const { proc } = await openSession(
    'new-file',
    probe(`let count = 0;
      export default async () => { count = 41; await sleep(200); count++; return 'count ' + count; };`),
    { text: 'Watching' },
    list(),
    { text: 'Listed' },
  );
  await proc.prompt('Watch it.');

  await proc.reload();
  await proc.prompt('What is pending?');

  expect(listedIds(proc)).toEqual(['probe']);
  await vi.waitFor(() =>
    expect(results(proc)).toMatchObject([{ id: 'probe', status: 'completed', summary: 'count 42' }]),
  );
});

it('resumes a scripted monitor in a fork of the session', async () => {
  const { proc } = await openSession(
    'new-file',
    probe(`let count = 0;
      export default async () => { count = 6; await sleep(300); count++; return 'forked count ' + count; };`),
    { text: 'Watching' },
    list(),
    { text: 'Listed' },
  );
  await proc.prompt('Watch it.');

  await proc.fork(leafId(proc), 'at');
  await proc.prompt('What is pending?');

  expect(listedIds(proc)).toEqual(['probe']);
  await vi.waitFor(() => expect(results(proc)).toMatchObject([{ status: 'completed', summary: 'forked count 7' }]));
});

it('does not announce a stop the agent asked for after the session restarts', async () => {
  const { proc } = await openSession(
    'new-file',
    probe(),
    { text: 'Watching' },
    { toolCall: 'stop_monitor', arguments: { id: 'probe' } },
    { text: 'Stopped' },
    { text: 'Back' },
  );
  await proc.prompt('Watch it.');
  await proc.prompt('Stop it.');
  expect(results(proc)).toMatchObject([{ id: 'probe', status: 'stopped' }]);

  await proc.reload();
  await proc.prompt('Anything new?');

  expect(monitorNotices(proc)).toEqual([]);
});

it('keeps resuming a scripted monitor across repeated reloads', async () => {
  const { proc } = await openSession('new-file', probe(), { text: 'Watching' }, list(), { text: 'Listed' });
  await proc.prompt('Watch it.');
  await proc.reload();
  await proc.reload();
  await proc.prompt('What is pending?');
  expect(listedIds(proc)).toEqual(['probe']);
});

it('withdraws a scripted monitor on a branch from before it and resumes it on returning', async () => {
  const { proc } = await open({ text: 'Hello' }, probe(), { text: 'Watching' }, list(), { text: 'Listed' }, list(), {
    text: 'Listed',
  });
  await proc.prompt('Hello.');
  const before = leafId(proc);
  await proc.prompt('Watch it.');
  const after = leafId(proc);

  await proc.navigateTree(before);
  await proc.prompt('What is pending?');
  expect(listedIds(proc)).toEqual([]);

  await proc.navigateTree(after);
  await proc.prompt('What is pending now?');
  expect(listedIds(proc)).toEqual(['probe']);
});

it('carries a pending reminder into a fork of the session', async () => {
  const { proc } = await openSession(
    'new-file',
    { toolCall: 'set_reminder', arguments: { id: 'tea', after: '5m' } },
    { text: 'Scheduled' },
    list(),
    { text: 'Listed' },
  );
  await proc.prompt('Remind me about tea.');

  await proc.fork(leafId(proc), 'at');
  await proc.prompt('What is pending?');

  expect(listedIds(proc)).toEqual(['tea']);
});

it('skips a monitor whose snapshot cannot be used instead of running it again', async () => {
  const { proc } = await openSession('new-file', probe(), { text: 'Watching' }, list(), { text: 'Listed' });
  await proc.prompt('Watch it.');
  const file = proc.sessionFile();
  if (!file) throw new Error('Expected a session file');
  // Leaving the session snapshots the monitor into it; the new session has no monitors to snapshot.
  await proc.newSession();
  await writeFile(file, (await readFile(file, 'utf8')).replaceAll('"format":"quickjs-wasi@', '"format":"other@'));

  await proc.switchSession(file);
  await proc.prompt('What is pending?');

  expect(listedIds(proc)).toEqual([]);
  expect(proc.ui).toContainEqual({
    kind: 'notify',
    level: 'warning',
    message: 'Could not restore monitor probe: its snapshot was written by another QuickJS version',
  });
});

it('warns the user when the saved monitors cannot be read', async () => {
  const { proc } = await openSession(
    'new-file',
    { toolCall: 'set_reminder', arguments: { id: 'tea', after: '5m' } },
    { text: 'Scheduled' },
  );
  await proc.prompt('Remind me about tea.');
  const file = proc.sessionFile();
  if (!file) throw new Error('Expected a session file');
  await writeFile(file, (await readFile(file, 'utf8')).replace('"version":2', '"version":99'));

  await proc.switchSession(file);

  expect(proc.ui).toContainEqual({
    kind: 'notify',
    level: 'warning',
    message: 'Could not restore reminders or monitors: their saved state is not readable',
  });
});

it('withdraws a reminder on a branch from before it and restores it on returning', async () => {
  const { proc } = await open(
    { text: 'Hello' },
    { toolCall: 'set_reminder', arguments: { id: 'tea', after: '5m' } },
    { text: 'Scheduled' },
    list(),
    { text: 'Listed' },
    list(),
    { text: 'Listed' },
  );
  await proc.prompt('Hello.');
  const beforeReminder = leafId(proc);
  await proc.prompt('Remind me about tea.');
  const afterReminder = leafId(proc);

  await proc.navigateTree(beforeReminder);
  await proc.prompt('What is pending?');
  expect(listedIds(proc)).toEqual([]);

  await proc.navigateTree(afterReminder);
  await proc.prompt('What is pending now?');
  expect(listedIds(proc)).toEqual(['tea']);
});

it('delivers a reminder that came due while withdrawn on return, without starting a turn', async () => {
  const { proc, fixture, model } = await open(
    { text: 'Hello' },
    { toolCall: 'set_reminder', arguments: { id: 'tea', after: '20ms' } },
    { text: 'Scheduled' },
  );
  await proc.prompt('Hello.');
  const beforeReminder = leafId(proc);
  await proc.prompt('Remind me about tea.');
  const afterReminder = leafId(proc);
  await proc.navigateTree(beforeReminder);
  fixture.setTime(60_000);
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(monitorNotices(proc)).toEqual([]);

  await proc.navigateTree(afterReminder);

  await vi.waitFor(() =>
    expect(monitorNotices(proc)).toMatchObject([
      { details: { data: { update1: { id: 'tea', kind: 'reminder', scheduledAtMs: 20, atMs: 60_000 } } } },
    ]),
  );
  expect(model.requests).toHaveLength(3);
});

it('warns the user instead of restoring a reminder that expired while withdrawn', async () => {
  const { proc, fixture } = await open(
    { text: 'Hello' },
    { toolCall: 'set_reminder', arguments: { id: 'stretch', every: '1m', repeat_for: '5m' } },
    { text: 'Scheduled' },
    list(),
    { text: 'Listed' },
  );
  await proc.prompt('Hello.');
  const beforeReminder = leafId(proc);
  await proc.prompt('Remind me to stretch.');
  const afterReminder = leafId(proc);
  await proc.navigateTree(beforeReminder);
  fixture.setTime(10 * 60_000);

  await proc.navigateTree(afterReminder);
  await proc.prompt('What is pending?');

  expect(listedIds(proc)).toEqual([]);
  expect(monitorNotices(proc)).toEqual([]);
  expect(proc.ui).toContainEqual({
    kind: 'notify',
    level: 'warning',
    message: 'Could not restore reminder stretch: it expired while inactive',
  });
});

it('warns about a monitor it cannot restore only once per runtime', async () => {
  const { proc, fixture } = await open(
    { text: 'Hello' },
    { toolCall: 'set_reminder', arguments: { id: 'stretch', every: '1m', repeat_for: '5m' } },
    { text: 'Scheduled' },
  );
  await proc.prompt('Hello.');
  const beforeReminder = leafId(proc);
  await proc.prompt('Remind me to stretch.');
  const afterReminder = leafId(proc);
  await proc.navigateTree(beforeReminder);
  fixture.setTime(10 * 60_000);

  await proc.navigateTree(afterReminder);
  await proc.navigateTree(beforeReminder);
  await proc.navigateTree(afterReminder);

  expect(proc.ui.filter((event) => event.kind === 'notify')).toHaveLength(1);
});
