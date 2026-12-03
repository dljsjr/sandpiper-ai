import { expect, it } from 'vitest';
import { WebFetchFilterType } from './types.js';
import { renderWebFetchOutcome, type WebFetchOutcome } from './web-fetch-outcome.js';

it('renders each fetch failure with its URL and a cause or a recovery step', () => {
  const common = { domain: 'web-fetch', level: 'error', url: 'https://example.com/app' } as const;
  const loaded = ['lightpanda', 'obscura'];
  const cases: readonly (readonly [WebFetchOutcome, string])[] = [
    [{ ...common, kind: 'http-error', statusCode: 500 }, 'HTTP error: 500'],
    [
      { ...common, kind: 'invalid-selector', selector: '[', cause: 'Invalid selector' },
      'CSS selector filter failed: Invalid selector',
    ],
    [
      { ...common, kind: 'expected-html', contentType: 'text/plain' },
      'CSS selector filter failed: the response is text/plain, not HTML',
    ],
    [
      {
        ...common,
        level: 'info',
        kind: 'filter-no-match',
        filter: { type: WebFetchFilterType.CssSelector, selector: '#missing' },
      },
      'No content matched CSS selector: #missing',
    ],
    [
      {
        ...common,
        level: 'info',
        kind: 'filter-no-match',
        filter: { type: WebFetchFilterType.MarkdownSection, heading: 'Missing Section' },
      },
      'No content matched Markdown section: Missing Section',
    ],
    [
      { ...common, kind: 'fetch-failed', cause: 'network down' },
      'Failed to fetch https://example.com/app: network down',
    ],
    [
      { ...common, kind: 'renderer-unavailable' },
      'Failed to fetch https://example.com/app: rendering is not available because no renderer is loaded',
    ],
    [
      { ...common, kind: 'renderer-ambiguous', loaded },
      'Failed to fetch https://example.com/app: several renderers are loaded. Set renderer to one of: lightpanda, obscura',
    ],
    [
      { ...common, kind: 'renderer-unknown', renderer: 'chrome', loaded },
      'Failed to fetch https://example.com/app: renderer "chrome" is not loaded. Loaded: lightpanda, obscura',
    ],
  ];
  for (const [outcome, expected] of cases) expect(renderWebFetchOutcome(outcome)).toBe(expected);
});
