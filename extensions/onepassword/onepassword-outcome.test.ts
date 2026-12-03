import { expect, it } from 'vitest';
import { type OnePasswordOutcome, renderOnePasswordOutcome } from './onepassword-outcome.js';

it('renders the onepassword outcomes', () => {
  const cases: readonly (readonly [OnePasswordOutcome, string])[] = [
    [
      { domain: 'onepassword', kind: 'startup-failed', level: 'error', cause: 'Keychain item not found.' },
      'Keychain item not found.',
    ],
    [
      { domain: 'onepassword', kind: 'refresh-failed', level: 'warning', cause: 'Service unavailable.' },
      'Could not refresh the 1Password Environment; keeping the current values. Service unavailable.',
    ],
  ];
  for (const [outcome, expected] of cases) expect(renderOnePasswordOutcome(outcome)).toBe(expected);
});
