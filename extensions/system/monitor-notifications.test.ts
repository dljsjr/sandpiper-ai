import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SandpiperSystemNotification } from '../../packages/core/src/system-notification.js';
import { createMonitorNotifications } from './monitor-notifications.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function open() {
  const notices: SandpiperSystemNotification[] = [];
  let idle = true;
  const delivery = createMonitorNotifications(
    (notice) => notices.push(notice),
    () => idle,
  );
  return {
    delivery: {
      ...delivery,
      setBusy(value: boolean) {
        idle = !value;
      },
      send(notice: Omit<Parameters<typeof delivery.send>[0], 'atMs' | 'scheduledAtMs'>) {
        delivery.send({ ...notice, atMs: 100, scheduledAtMs: 99 });
      },
    },
    notices,
  };
}

it('steers an idle agent immediately and keeps reminder text in the data', () => {
  const { delivery, notices } = open();
  delivery.send({ id: 'env-refresh', kind: 'reminder', message: 'Check the refresh.' });
  expect(notices).toMatchObject([
    {
      sourceId: 'monitor',
      deliverAs: 'steer',
      triggerTurn: true,
      data: { notice1: { id: 'env-refresh', kind: 'reminder', message: 'Check the refresh.', count: 1 } },
    },
  ]);
  delivery.close();
});

it('merges busy notifications by ID, without waiting for the agent to become idle', () => {
  const { delivery, notices } = open();
  delivery.setBusy(true);
  delivery.send({ id: 'first', kind: 'reminder' });
  delivery.send({ id: 'second', kind: 'reminder' });
  delivery.send({ id: 'first', kind: 'reminder' });
  delivery.send({ id: 'first', kind: 'expired' });
  vi.advanceTimersByTime(10_000);
  expect(notices).toHaveLength(0);
  delivery.turnEnded();
  expect(notices.map((notice) => notice.data)).toMatchObject([
    {
      notice1: { id: 'first', kind: 'reminder', count: 2 },
      notice2: { id: 'second', kind: 'reminder', count: 1 },
      notice3: { id: 'first', kind: 'expired', count: 1 },
    },
  ]);
  delivery.close();
});

it('rate limits even across busy/idle transitions and forgets cancelled or replaced IDs', () => {
  const { delivery, notices } = open();
  delivery.send({ id: 'original', kind: 'reminder' });
  delivery.setBusy(true);
  delivery.send({ id: 'cancelled', kind: 'reminder' });
  delivery.discard('cancelled');
  delivery.setBusy(false);
  delivery.send({ id: 'next', kind: 'reminder' });
  vi.advanceTimersByTime(999);
  expect(notices).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(notices[1]?.data).toEqual({
    notice1: { id: 'next', kind: 'reminder', count: 1, atMs: 100, scheduledAtMs: 99 },
  });
  delivery.close();
});

it('coalesces interim updates but delivers large results intact across byte-limited batches', () => {
  const { delivery, notices } = open();
  delivery.setBusy(true);
  delivery.send({ id: 'build', kind: 'notify', dataJson: '"starting"' });
  delivery.send({ id: 'build', kind: 'notify', dataJson: '{"status":"ready"}' });
  const dataJson = JSON.stringify('é'.repeat(6_000));
  delivery.send({ id: 'build', kind: 'completed', dataJson });
  delivery.send({ id: 'test', kind: 'completed', dataJson });
  delivery.turnEnded();
  expect(notices[0]?.data).toEqual({
    notice1: { id: 'build', kind: 'notify', count: 2, atMs: 100, scheduledAtMs: 99, dataJson: '{"status":"ready"}' },
    notice2: { id: 'build', kind: 'completed', count: 1, atMs: 100, scheduledAtMs: 99, dataJson },
  });
  delivery.setBusy(false);
  vi.advanceTimersByTime(1_000);
  expect(notices[1]?.data).toMatchObject({ notice1: { id: 'test', dataJson } });
  delivery.close();
});

it('counts overflow and drains retained IDs in bounded batches', () => {
  const { delivery, notices } = open();
  delivery.setBusy(true);
  for (let i = 0; i < 150; i++) delivery.send({ id: String(i), kind: 'reminder' });
  delivery.setBusy(false);
  vi.advanceTimersByTime(1_000);
  expect(notices[0]?.data).toMatchObject({ omitted: 22, notice8: { id: '7' } });
  expect(notices[0]?.data).not.toHaveProperty('notice9');
  vi.advanceTimersByTime(20_000);
  expect(notices).toHaveLength(16);
  expect(notices.at(-1)?.data).toMatchObject({ notice8: { id: '127' } });
  delivery.close();
});

it('preserves a terminal wake over interim updates when the delivery queue is full', () => {
  const { delivery, notices } = open();
  delivery.setBusy(true);
  for (let i = 0; i < 64; i++) {
    delivery.send({ id: String(i), kind: 'notify' });
    delivery.send({ id: String(i), kind: 'expired' });
  }
  delivery.send({ id: 'fresh', kind: 'completed', message: 'Built' });
  delivery.setBusy(false);
  vi.advanceTimersByTime(20_000);
  const events = notices.flatMap((notice) => Object.values(notice.data ?? {}));
  expect(events).toContainEqual(expect.objectContaining({ id: 'fresh', message: 'Built' }));
  expect(events).toContainEqual(expect.objectContaining({ id: '0', kind: 'expired' }));
  expect(events).not.toContainEqual(expect.objectContaining({ id: '0', kind: 'notify' }));
  expect(notices[0]?.data?.omitted).toBe(1);
  delivery.close();
});

it('waits for idle after manual compaction without needing a turn-end event', () => {
  const { delivery, notices } = open();
  delivery.setBusy(true);
  delivery.send({ id: 'during-compaction', kind: 'reminder' });
  vi.advanceTimersByTime(4_000);
  expect(notices).toHaveLength(0);
  delivery.setBusy(false);
  vi.advanceTimersByTime(1_000);
  expect(notices[0]?.data).toMatchObject({ notice1: { id: 'during-compaction' } });
  delivery.close();
});

it('drops queued and late notifications on session shutdown', () => {
  const { delivery, notices } = open();
  delivery.setBusy(true);
  delivery.send({ id: 'old-session', kind: 'reminder' });
  delivery.close();
  delivery.close();
  delivery.send({ id: 'late', kind: 'expired' });
  vi.runAllTimers();
  expect(notices).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});
