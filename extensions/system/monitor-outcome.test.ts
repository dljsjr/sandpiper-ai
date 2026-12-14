import { expect, it } from 'vitest';
import { type MonitorToolOutcome, renderMonitorToolOutcome } from './monitor-outcome.js';

it('shows a script monitor’s recent updates with their data, its log, and its poll failures', () => {
  const notice = { id: 'build', kind: 'completed' as const, summary: 'Ready', data: { exit: 0 }, atMs: 5 };
  const text = renderMonitorToolOutcome({
    domain: 'monitor',
    kind: 'details',
    monitor: {
      id: 'build',
      type: 'script',
      status: 'completed',
      registeredAtMs: 1,
      expiresAtMs: null,
      lastNotice: notice,
      failuresInRow: 2,
      lastFailure: 'HTTP 502',
      throttledMs: 0,
      liveProcesses: 0,
      history: [notice],
      logFile: '/tmp/build.jsonl',
    },
  });
  expect(text).toContain('"build" | script | completed | no expiry');
  expect(text).toContain('poll failures 2');
  expect(text).toContain('Last poll failure: "HTTP 502"');
  expect(text).toContain('Log of every update and console line: /tmp/build.jsonl');
  expect(text).toContain('completed at 1970-01-01T00:00:00.005Z: "Ready" {"exit":0}');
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
