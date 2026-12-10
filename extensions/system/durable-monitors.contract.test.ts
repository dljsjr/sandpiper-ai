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
  return details.monitors.filter(({ status }) => status === 'active').map(({ id }) => id);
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

const probe = (code = 'on("tick", quiet);'): ScriptStep => ({
  toolCall: 'start_monitor',
  arguments: { id: 'probe', every: '1m', expires_after: '1h', code },
});

it('restores a scripted monitor from its registering tool call after the session reloads', async () => {
  const { proc } = await open(probe(), { text: 'Watching' }, list(), { text: 'Listed' });
  await proc.prompt('Watch it.');

  await proc.reload();
  await proc.prompt('What is pending?');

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

it('warns the user instead of restoring a scripted monitor whose code changed on disk', async () => {
  const { proc } = await openSession('new-file', probe('on("tick", quiet); // v1'), { text: 'Watching' }, list(), {
    text: 'Listed',
  });
  await proc.prompt('Watch it.');
  const file = proc.sessionFile();
  if (!file) throw new Error('Expected a session file');
  await writeFile(file, (await readFile(file, 'utf8')).replace('// v1', '// v2'));

  await proc.switchSession(file);
  await proc.prompt('What is pending?');

  expect(listedIds(proc)).toEqual([]);
  expect(proc.ui).toContainEqual({
    kind: 'notify',
    level: 'warning',
    message: 'Could not restore script probe: its code changed since registration',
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
  await writeFile(file, (await readFile(file, 'utf8')).replace('"version":1', '"version":99'));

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
      { details: { data: { notice1: { id: 'tea', kind: 'reminder', scheduledAtMs: 20, atMs: 60_000 } } } },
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
