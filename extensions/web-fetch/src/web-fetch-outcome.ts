export type WebFetchOutcome = {
  readonly domain: 'web-fetch';
  readonly level: 'error';
  readonly url: string;
} & (
  | { readonly kind: 'fetch-failed'; readonly cause: string }
  | { readonly kind: 'renderer-unavailable' }
  | { readonly kind: 'renderer-ambiguous'; readonly loaded: readonly string[] }
  | { readonly kind: 'renderer-unknown'; readonly renderer: string; readonly loaded: readonly string[] }
);

export function renderWebFetchOutcome(outcome: WebFetchOutcome): string {
  const prefix = `Failed to fetch ${outcome.url}:`;
  switch (outcome.kind) {
    case 'fetch-failed':
      return `${prefix} ${outcome.cause}`;
    case 'renderer-unavailable':
      return `${prefix} rendering is not available because no renderer is loaded`;
    case 'renderer-ambiguous':
      return `${prefix} several renderers are loaded. Set renderer to one of: ${outcome.loaded.join(', ')}`;
    case 'renderer-unknown':
      return `${prefix} renderer "${outcome.renderer}" is not loaded. Loaded: ${outcome.loaded.join(', ')}`;
  }
}
