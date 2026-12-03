import { expect, it } from 'vitest';
import { type DeferredToolOutcome, renderDeferredToolOutcome } from './deferred-tool-outcome.js';

it('renders the deferred-tools outcomes', () => {
  const cases: readonly (readonly [DeferredToolOutcome, string])[] = [
    [
      { domain: 'deferred-tools', kind: 'unreachable', level: 'warning', tools: ['web_fetch', 'web_search'] },
      'Deferred tools (web_fetch, web_search) are only reachable from the tool_search tool, but it is not available; they cannot be called.',
    ],
  ];
  for (const [outcome, expected] of cases) expect(renderDeferredToolOutcome(outcome)).toBe(expected);
});
