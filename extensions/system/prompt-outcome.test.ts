import { expect, it } from 'vitest';
import { type PromptOutcome, renderPromptOutcome } from './prompt-outcome.js';

it('renders the prompt outcomes', () => {
  const cases: readonly (readonly [PromptOutcome, string])[] = [
    [
      { domain: 'prompt', kind: 'contribution-failed', level: 'error', contributionId: 'extra', cause: 'not ready' },
      'Sandpiper prompt contribution "extra" failed: not ready',
    ],
    [{ domain: 'prompt', kind: 'changed', level: 'warning' }, 'unexpected system prompt change!'],
    [
      { domain: 'prompt', kind: 'changed', level: 'warning', diffPath: '/sandbox/changed.diff' },
      'unexpected system prompt change! Check /sandbox/changed.diff',
    ],
  ];
  for (const [outcome, expected] of cases) expect(renderPromptOutcome(outcome)).toBe(expected);
});
