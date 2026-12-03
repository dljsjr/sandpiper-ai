export type OnePasswordOutcome = { readonly domain: 'onepassword'; readonly cause: string } & (
  | { readonly kind: 'startup-failed'; readonly level: 'error' }
  | { readonly kind: 'refresh-failed'; readonly level: 'warning' }
);

export function renderOnePasswordOutcome(outcome: OnePasswordOutcome): string {
  switch (outcome.kind) {
    case 'startup-failed':
      return outcome.cause;
    case 'refresh-failed':
      return `Could not refresh the 1Password Environment; keeping the current values. ${outcome.cause}`;
  }
}
