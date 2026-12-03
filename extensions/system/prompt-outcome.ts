export type PromptOutcome = { readonly domain: 'prompt' } & (
  | {
      readonly kind: 'contribution-failed';
      readonly level: 'error';
      readonly contributionId: string;
      readonly cause: string;
    }
  | { readonly kind: 'changed'; readonly level: 'warning'; readonly diffPath?: string }
);

export function renderPromptOutcome(outcome: PromptOutcome): string {
  switch (outcome.kind) {
    case 'contribution-failed':
      return `Sandpiper prompt contribution "${outcome.contributionId}" failed: ${outcome.cause}`;
    case 'changed':
      return outcome.diffPath === undefined
        ? 'unexpected system prompt change!'
        : `unexpected system prompt change! Check ${outcome.diffPath}`;
  }
}
