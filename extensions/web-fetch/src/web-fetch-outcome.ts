import { type WebFetchFilterSpec, WebFetchFilterType } from './types.js';

interface WebFetchScope {
  readonly domain: 'web-fetch';
  readonly url: string;
}

export type WebFetchPageDiagnostic = WebFetchScope &
  (
    | { readonly kind: 'http-error'; readonly level: 'error'; readonly statusCode: number }
    | { readonly kind: 'filter-no-match'; readonly level: 'info'; readonly filter: WebFetchFilterSpec }
    | { readonly kind: 'invalid-selector'; readonly level: 'error'; readonly selector: string; readonly cause: string }
    | { readonly kind: 'expected-html'; readonly level: 'error'; readonly contentType: string }
  );

export type WebFetchOutcome =
  | WebFetchPageDiagnostic
  | (WebFetchScope & { readonly level: 'error' } & (
        | { readonly kind: 'fetch-failed'; readonly cause: string }
        | { readonly kind: 'renderer-unavailable' }
        | { readonly kind: 'renderer-ambiguous'; readonly loaded: readonly string[] }
        | { readonly kind: 'renderer-unknown'; readonly renderer: string; readonly loaded: readonly string[] }
      ));

export function renderWebFetchOutcome(outcome: WebFetchOutcome): string {
  const prefix = `Failed to fetch ${outcome.url}:`;
  switch (outcome.kind) {
    case 'http-error':
      return `HTTP error: ${outcome.statusCode}`;
    case 'filter-no-match':
      return outcome.filter.type === WebFetchFilterType.CssSelector
        ? `No content matched CSS selector: ${outcome.filter.selector}`
        : `No content matched Markdown section: ${outcome.filter.heading}`;
    case 'invalid-selector':
      return `CSS selector filter failed: ${outcome.cause}`;
    case 'expected-html':
      return `CSS selector filter failed: the response is ${outcome.contentType}, not HTML`;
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
