export const TOOL_SEARCH_TOOL_NAME = 'tool_search';

export interface DeferredToolOutcome {
  readonly domain: 'deferred-tools';
  readonly kind: 'unreachable';
  readonly level: 'warning';
  readonly tools: readonly string[];
}

export function renderDeferredToolOutcome(outcome: DeferredToolOutcome): string {
  return `Deferred tools (${outcome.tools.join(', ')}) are only reachable from the ${TOOL_SEARCH_TOOL_NAME} tool, but it is not available; they cannot be called.`;
}
