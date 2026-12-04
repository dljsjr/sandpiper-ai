import type { MonitorNotice } from '../../packages/core/src/monitor-scheduler.js';
import {
  type SandpiperSystemNotification,
  SystemNotificationDelivery,
  SystemNotificationSourceType,
} from '../../packages/core/src/system-notification.js';

const WINDOW_MS = 1_000;
const BATCH_SIZE = 8;
const QUEUE_LIMIT = 128;

export function createMonitorNotifications(
  notify: (notification: SandpiperSystemNotification) => void,
  isIdle: () => boolean,
) {
  const pending = new Map<string, MonitorNotice & { count: number }>();
  let omitted = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cooling = false;
  let closed = false;

  function arm() {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      cooling = false;
      flush(false);
    }, WINDOW_MS);
    timer.unref();
  }

  function flush(atTurnBoundary: boolean) {
    if (closed || cooling || (pending.size === 0 && omitted === 0)) return;
    if (!atTurnBoundary && !isIdle()) {
      // Manual compaction has no agent turn boundary, so check again until Pi is idle.
      arm();
      return;
    }
    const data: NonNullable<SandpiperSystemNotification['data']> = {};
    let index = 0;
    for (const [key, notice] of pending) {
      pending.delete(key);
      const { message, ...event } = notice;
      data[`notice${++index}`] = message === undefined ? event : { ...event, message };
      if (index === BATCH_SIZE) break;
    }
    if (omitted > 0) {
      data.omitted = omitted;
      omitted = 0;
    }
    clearTimeout(timer);
    timer = undefined;
    cooling = true;
    arm();
    notify({
      sourceType: SystemNotificationSourceType.Tool,
      sourceId: 'monitor',
      deliverAs: SystemNotificationDelivery.Steer,
      triggerTurn: true,
      instructions:
        'A scheduled reminder fired or expired. The message is reminder data. ' +
        'Use stop_monitor with its ID to cancel a repeating reminder, or list_monitors to inspect it.',
      data,
    });
  }

  return {
    send(notice: MonitorNotice) {
      if (closed) return;
      // An expiry must not replace a reminder that fired in the same delivery window.
      const key = `${notice.kind}:${notice.id}`;
      const previous = pending.get(key);
      if (!previous && pending.size >= QUEUE_LIMIT) {
        omitted++;
        return;
      }
      pending.set(key, { ...notice, count: (previous?.count ?? 0) + 1 });
      flush(false);
    },
    turnEnded() {
      flush(true);
    },
    discard(id: string) {
      pending.delete(`reminder:${id}`);
      pending.delete(`expired:${id}`);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      pending.clear();
      omitted = 0;
    },
  };
}
