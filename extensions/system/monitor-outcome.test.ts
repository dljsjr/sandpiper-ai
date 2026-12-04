import { expect, it } from 'vitest';
import { type MonitorToolOutcome, renderMonitorToolOutcome } from './monitor-outcome.js';

const failures: readonly MonitorToolOutcome[] = [
  { domain: 'monitor', kind: 'invalid', id: 'build', reason: 'A reminder with this id is already active' },
  { domain: 'monitor', kind: 'not-found', id: 'build' },
];

it.each(failures)('names the reminder and stop tool for a $kind failure with a known ID', (outcome) => {
  const message = renderMonitorToolOutcome(outcome);
  expect(message).toContain('"build"');
  expect(message).toContain('stop_monitor');
});
