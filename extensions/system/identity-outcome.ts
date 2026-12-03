interface IdentityFailure {
  readonly domain: 'identity';
  readonly level: 'error';
}

export type IdentityOutcome = IdentityFailure &
  (
    | {
        readonly kind: 'flag-unreadable';
        readonly recovery: 'reload-or-restart';
        readonly flag: string;
        readonly cause: { readonly message: string; readonly code?: string };
      }
    | {
        readonly kind: 'saved-entry-invalid';
        readonly recovery: 'restart-or-replace';
        readonly entryId: string;
      }
  );

export function renderIdentityOutcome(outcome: IdentityOutcome): string {
  const prefix = 'Could not load the Sandpiper identity:';
  switch (outcome.kind) {
    case 'flag-unreadable':
      return `${prefix} ${outcome.cause.message}. Fix the identity file, then run /reload or restart.`;
    case 'saved-entry-invalid':
      return `${prefix} Invalid or unsupported sandpiper:identity session entry. Repair the session entry and restart, or start with a replacement --identity.`;
  }
}
