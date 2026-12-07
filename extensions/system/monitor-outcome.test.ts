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
      expiresAtMs: 10,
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

it('reports a rejected schedule without telling the agent to cancel it', () => {
  const outcome: MonitorToolOutcome = {
    domain: 'monitor',
    kind: 'invalid',
    id: 'build',
    reason: 'Omit repeat_for with after or at',
  };
  expect(renderMonitorToolOutcome(outcome)).toBe('"build": Omit repeat_for with after or at');
});

it('names the reminder and stop tool when a reminder is not found', () => {
  const outcome: MonitorToolOutcome = { domain: 'monitor', kind: 'not-found', id: 'build' };
  const message = renderMonitorToolOutcome(outcome);
  expect(message).toContain('"build"');
  expect(message).toContain('stop_monitor');
});
