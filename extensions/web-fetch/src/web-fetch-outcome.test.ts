import { expect, it } from 'vitest';
import { renderWebFetchOutcome, type WebFetchOutcome } from './web-fetch-outcome.js';

it('renders each fetch failure with its URL and a cause or a recovery step', () => {
  const common = { domain: 'web-fetch', level: 'error', url: 'https://example.com/app' } as const;
  const loaded = ['lightpanda', 'obscura'];
  const cases: readonly (readonly [WebFetchOutcome, string])[] = [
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
