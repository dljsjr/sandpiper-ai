import { expect, it } from 'vitest';
import { type GitHubOutcome, renderGitHubOutcome } from './github-outcome.js';

it('renders the github outcomes', () => {
  const cases: readonly (readonly [GitHubOutcome, string])[] = [
    [
      {
        domain: 'github',
        kind: 'activation-failed',
        level: 'error',
        slug: undefined,
        cause: 'Check the identity file.',
        rollbackCleanupFailed: false,
        keyCleanupFailed: false,
      },
      'GitHub identity could not start: Check the identity file. Git and gh will use their normal credentials.',
    ],
    [
      { domain: 'github', kind: 'token-expired', level: 'error', slug: 'my-app', keyCleanupFailed: true },
      'GitHub identity "my-app" stopped: The GitHub App token expired. Git and gh will use their normal credentials. Could not remove the temporary GitHub signing key.',
    ],
    [
      { domain: 'github', kind: 'token-refresh-failed', level: 'warning' },
      'Could not refresh the GitHub App token. Sandpiper will retry in one minute.',
    ],
    [
      { domain: 'github', kind: 'key-cleanup-failed', level: 'warning' },
      'Could not remove the temporary GitHub signing key.',
    ],
  ];
  for (const [outcome, expected] of cases) expect(renderGitHubOutcome(outcome)).toBe(expected);
});
