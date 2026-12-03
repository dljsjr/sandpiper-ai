import { expect, it } from 'vitest';
import { type BackgroundProcessOutcome, renderBackgroundProcessOutcome } from './background-process-outcome.js';

it('renders the background-process outcomes', () => {
  const cases: readonly (readonly [BackgroundProcessOutcome, string])[] = [
    [
      { domain: 'background-process', kind: 'start-failed', level: 'error', id: 'serve', cause: 'duplicate ID' },
      'Failed to start background process: duplicate ID',
    ],
    [
      { domain: 'background-process', kind: 'not-found', level: 'error', id: 'serve' },
      'No background process found with ID "serve".',
    ],
    [
      {
        domain: 'background-process',
        kind: 'stop-timed-out',
        level: 'error',
        id: 'serve',
        signal: 'SIGTERM',
        timeoutMs: 5000,
      },
      'Sent SIGTERM to background process "serve", but it is still running after 5 seconds. Call stop_background_process again with signal SIGKILL to force it.',
    ],
  ];
  for (const [outcome, expected] of cases) expect(renderBackgroundProcessOutcome(outcome)).toBe(expected);
});
