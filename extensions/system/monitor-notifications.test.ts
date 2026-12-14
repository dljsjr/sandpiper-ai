import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { SandpiperSystemNotification } from '../../packages/core/src/system-notification.js';
import { createMonitorNotifications, type MonitorUpdate } from './monitor-notifications.js';

let dir: string | undefined;

afterEach(() => {
  vi.useRealTimers();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function setup() {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'monitor-notices-'));
  const sent: SandpiperSystemNotification[] = [];
  const notifications = createMonitorNotifications({ notify: (notice) => sent.push(notice), tmpDir: dir });
  const updates = () =>
    sent.map((notice) => Object.values(notice.data ?? {}).map((update) => (update as { summary?: string }).summary));
  return { sent, notifications, updates };
}

const update = (summary: string, extra: Partial<MonitorUpdate> = {}): MonitorUpdate => ({
  id: 'build',
  kind: 'notify',
  summary,
  atMs: 1,
  ...extra,
});

it('delivers between runs at once, then groups updates within the next second', () => {
  const { sent, notifications, updates } = setup();
  notifications.add(update('one'));
  notifications.add(update('two'));
  notifications.add(update('three'));
  expect(updates()).toEqual([['one']]);
  expect(sent[0]?.triggerTurn).toBe(true);
  vi.advanceTimersByTime(1_000);
  expect(updates()).toEqual([['one'], ['two', 'three']]);
});

it('holds updates during a run and delivers them at the turn boundary', () => {
  const { sent, notifications, updates } = setup();
  notifications.runStarted();
  notifications.add(update('built'));
  notifications.add(update('tests started'));
  vi.advanceTimersByTime(5_000);
  expect(sent).toEqual([]);
  notifications.turnEnded();
  expect(updates()).toEqual([['built', 'tests started']]);
});

it('does not start a turn right after an aborted run', () => {
  const { sent, notifications } = setup();
  notifications.runStarted();
  notifications.add(update('done'));
  notifications.runSettled(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.triggerTurn).toBe(false);
});

it('does not start a turn when the cooldown after an aborted run ends', () => {
  const { sent, notifications } = setup();
  notifications.add(update('first'));
  notifications.runStarted();
  notifications.add(update('during the run'));
  notifications.runSettled(true);
  vi.advanceTimersByTime(1_000);
  expect(sent.map(({ triggerTurn }) => triggerTurn)).toEqual([true, false]);
});

it('delivers late updates without starting a turn', () => {
  const { sent, notifications } = setup();
  notifications.add(update('late'), false);
  expect(sent[0]?.triggerTurn).toBe(false);
});

it('collapses exact repeats and keeps distinct updates in order', () => {
  const { sent, notifications } = setup();
  notifications.runStarted();
  notifications.add(update('still failing'));
  notifications.add(update('still failing'));
  notifications.add(update('fixed'));
  notifications.turnEnded();
  expect(Object.values(sent[0]?.data ?? {})).toMatchObject([
    { summary: 'still failing', count: 2 },
    { summary: 'fixed' },
  ]);
});

it('keeps the newest and final updates inline when a delivery is too large, pointing to the log for the rest', () => {
  const { sent, notifications } = setup();
  notifications.runStarted();
  const big = 'x'.repeat(4_000);
  for (let index = 0; index < 20; index++) notifications.add(update(`step ${index} ${big}`));
  notifications.add(update('finished', { kind: 'completed' }));
  notifications.turnEnded();
  const shown = Object.values(sent[0]?.data ?? {}) as {
    summary: string;
    earlierUpdatesOmitted?: number;
    log?: string;
  }[];
  expect(shown.at(-1)?.summary).toBe('finished');
  expect(shown.length).toBeLessThan(21);
  expect(shown[0]?.summary).not.toMatch(/^step 0 /);
  const omitted = shown.find((entry) => entry.earlierUpdatesOmitted);
  expect(omitted?.earlierUpdatesOmitted).toBe(21 - shown.length);
  const log = readFileSync(omitted?.log as string, 'utf8')
    .trim()
    .split('\n');
  expect(log).toHaveLength(21);
});

it('records console output in the log without delivering it', () => {
  const { sent, notifications } = setup();
  notifications.log('build', 'compiling');
  expect(sent).toEqual([]);
  const file = notifications.logFile('build') as string;
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ id: 'build', kind: 'log', text: 'compiling' });
});
