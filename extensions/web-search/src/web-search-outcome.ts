export interface WebSearchOutcome {
  readonly domain: 'web-search';
  readonly kind: 'search-failed';
  readonly level: 'error';
  readonly query: string;
  readonly provider: string;
  readonly cause: string;
}

export function renderWebSearchOutcome(outcome: WebSearchOutcome): string {
  return `Search failed for "${outcome.query}": ${outcome.cause}`;
}
