import { expect, it } from 'vitest';
import { renderWebSearchOutcome } from './web-search-outcome.js';

it('renders the query and the cause of a failed search', () => {
  expect(
    renderWebSearchOutcome({
      domain: 'web-search',
      kind: 'search-failed',
      level: 'error',
      query: 'fixture query',
      provider: 'fixture',
      cause: 'network down',
    }),
  ).toBe('Search failed for "fixture query": network down');
});
