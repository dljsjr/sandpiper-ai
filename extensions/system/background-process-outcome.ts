export type BackgroundProcessOutcome = { readonly domain: 'background-process'; readonly level: 'error' } & (
  | { readonly kind: 'start-failed'; readonly id: string; readonly cause: string }
  | { readonly kind: 'not-found'; readonly id: string }
  | {
      readonly kind: 'stop-timed-out';
      readonly id: string;
      readonly signal: NodeJS.Signals;
      readonly timeoutMs: number;
    }
);

export function renderBackgroundProcessOutcome(outcome: BackgroundProcessOutcome): string {
  switch (outcome.kind) {
    case 'start-failed':
      return `Failed to start background process: ${outcome.cause}`;
    case 'not-found':
      return `No background process found with ID "${outcome.id}".`;
    case 'stop-timed-out':
      return `Sent ${outcome.signal} to background process "${outcome.id}", but it is still running after ${outcome.timeoutMs / 1000} seconds. Call stop_background_process again with signal SIGKILL to force it.`;
  }
}
