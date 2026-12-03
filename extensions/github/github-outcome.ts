export type GitHubFailure =
  | {
      readonly kind: 'activation-failed';
      readonly slug: string | undefined;
      readonly cause: string;
      readonly rollbackCleanupFailed: boolean;
    }
  | { readonly kind: 'token-expired'; readonly slug: string };

export type GitHubOutcome = { readonly domain: 'github' } & (
  | { readonly kind: 'token-refresh-failed'; readonly level: 'warning' }
  | { readonly kind: 'key-cleanup-failed'; readonly level: 'warning' }
  | (GitHubFailure & { readonly level: 'error'; readonly keyCleanupFailed: boolean })
);

const keyCleanupWarning = 'Could not remove the temporary GitHub signing key.';

export function renderGitHubOutcome(outcome: GitHubOutcome): string {
  switch (outcome.kind) {
    case 'token-refresh-failed':
      return 'Could not refresh the GitHub App token. Sandpiper will retry in one minute.';
    case 'key-cleanup-failed':
      return keyCleanupWarning;
    case 'activation-failed':
    case 'token-expired': {
      const label = outcome.slug === undefined ? 'GitHub identity' : `GitHub identity "${outcome.slug}"`;
      const action = outcome.kind === 'activation-failed' ? 'could not start' : 'stopped';
      const cause = outcome.kind === 'activation-failed' ? outcome.cause : 'The GitHub App token expired.';
      const rollbackWarning =
        outcome.kind === 'activation-failed' && outcome.rollbackCleanupFailed ? ` ${keyCleanupWarning}` : '';
      const warning = outcome.keyCleanupFailed ? ` ${keyCleanupWarning}` : '';
      return `${label} ${action}: ${cause}${rollbackWarning} Git and gh will use their normal credentials.${warning}`;
    }
  }
}
