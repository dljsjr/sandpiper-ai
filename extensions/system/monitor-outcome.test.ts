import { expect, it } from 'vitest';
import { type MonitorToolOutcome, renderMonitorToolOutcome } from './monitor-outcome.js';

it('includes the result payload and dropped-event count in the text the agent reads', () => {
  const notice = {
    id: 'build',
    kind: 'completed' as const,
    dropped: 4,
    atMs: 5,
    scheduledAtMs: 3,
    message: 'Ready',
    dataJson: '{"exit":0}',
  };
  const text = renderMonitorToolOutcome({
    domain: 'monitor',
    kind: 'details',
    monitor: {
      id: 'build',
      type: 'script',
      trigger: { kind: 'source', type: 'process' },
      registeredAtMs: 1,
      deadlineAtMs: 10,
      nextRunAtMs: null,
      status: 'completed',
      lastResult: notice,
      failuresInRow: 0,
      history: [notice],
    },
  });
  expect(text).toContain('source process');
  expect(text).toContain('(dropped events: 4): "Ready" {"exit":0}');
});

const failures: readonly MonitorToolOutcome[] = [
  { domain: 'monitor', kind: 'invalid', id: 'build', reason: 'A reminder with this id is already active' },
  { domain: 'monitor', kind: 'not-found', id: 'build' },
];

it.each(failures)('names the reminder and stop tool for a $kind failure with a known ID', (outcome) => {
  const message = renderMonitorToolOutcome(outcome);
  expect(message).toContain('"build"');
  expect(message).toContain('stop_monitor');
});
