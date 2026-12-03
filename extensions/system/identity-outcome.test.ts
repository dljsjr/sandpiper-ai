import { expect, it } from 'vitest';
import { renderIdentityOutcome } from './identity-outcome.js';

it('renders identity failures with the recovery action for each kind', () => {
  expect([
    renderIdentityOutcome({
      domain: 'identity',
      kind: 'flag-unreadable',
      level: 'error',
      recovery: 'reload-or-restart',
      flag: '/sandbox/identity.md',
      cause: { message: 'ELOOP: symbolic link loop', code: 'ELOOP' },
    }),
    renderIdentityOutcome({
      domain: 'identity',
      kind: 'saved-entry-invalid',
      level: 'error',
      recovery: 'restart-or-replace',
      entryId: 'bad',
    }),
  ]).toEqual([
    'Could not load the Sandpiper identity: ELOOP: symbolic link loop. Fix the identity file, then run /reload or restart.',
    'Could not load the Sandpiper identity: Invalid or unsupported sandpiper:identity session entry. Repair the session entry and restart, or start with a replacement --identity.',
  ]);
});
