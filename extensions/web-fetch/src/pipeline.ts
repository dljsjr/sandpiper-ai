/**
 * End-to-end pipeline: fetch → extract → convert.
 * Framework-independent — no pi imports.
 */

import type { Host } from '../../../packages/core/src/host.js';
import { htmlToMarkdown } from './convert.js';
import { extractContent, extractDocumentMetadata, extractLinksFromHtml, extractLinksFromMarkdown } from './extract.js';
import {
  createWebFetchFilter,
  type MarkdownFilterObject,
  markdownHeadingSection,
  markdownSlugSection,
  type WebFetchFilter,
} from './filters.js';
import { htmlFragmentHeading, htmlFragmentSection, urlFragment } from './fragments.js';
import {
  findLlmsTxtLink,
  findMarkdownAlternate,
  findPageLinks,
  type LinkRelation,
  parseHtmlLinks,
  parseLinkHeader,
} from './link-relations.js';
import { createLlmsTxtDiscovery, declaredLlmsTxt } from './llms-txt.js';
import { isMarkdownMediaType } from './media-types.js';
import type {
  FetchAdapter,
  FetchResult,
  LlmsTxtProbeResult,
  WebFetchContent,
  WebFetchFilterSpec,
  WebFetchResult,
} from './types.js';

export interface PipelineOptions {
  /** Targeted extraction filter. */
  readonly filter?: WebFetchFilterSpec;
  /** Whether to extract and return page links. */
  readonly followLinks?: boolean;
  /** The adapter renders the page in a browser. Keep that page: do not swap in the site's Markdown version. */
  readonly render?: boolean;
  /** Aborting it stops the page requests. */
  readonly signal?: AbortSignal;
  /** Override llms.txt discovery for tests or specialized callers. */
  readonly probeLlmsTxt?: (url: string) => Promise<LlmsTxtProbeResult>;
}

function noMatch(url: string, filter: WebFetchFilterSpec) {
  return { domain: 'web-fetch', kind: 'filter-no-match', level: 'info', url, filter } as const;
}

async function applyMarkdownFilter(
  markdown: string,
  result: WebFetchContent,
  filter: MarkdownFilterObject,
  filterSpec: WebFetchFilterSpec,
  options?: PipelineOptions,
): Promise<WebFetchResult> {
  const filtered = await filter.filterMarkdown(markdown, { url: result.url });
  if (!filtered.details.matched) {
    return {
      ...result,
      content: undefined,
      diagnostic: noMatch(result.url, filterSpec),
      filter: filtered.details,
      ...(options?.followLinks ? { links: [] } : {}),
    };
  }
  return {
    ...result,
    content: filtered.content,
    filter: filtered.details,
    ...(options?.followLinks ? { links: extractLinksFromMarkdown(filtered.content) } : {}),
  };
}

function declaredRelations(fetchResult: FetchResult, isText: boolean): readonly LinkRelation[] {
  if (fetchResult.statusCode >= 400) return [];

  return [
    ...parseLinkHeader(fetchResult.linkHeader, fetchResult.url),
    ...(isText ? [] : parseHtmlLinks(fetchResult.body, fetchResult.url)),
  ];
}

// A body that is already text. Parsing it as HTML would collapse its line structure.
function isTextResponse(fetchResult: FetchResult): fetchResult is FetchResult & { readonly contentType: string } {
  return isMarkdownMediaType(fetchResult.contentType);
}

/** The Markdown version a page advertises, or nothing when it cannot be fetched as text. */
async function fetchMarkdownAlternate(
  adapter: FetchAdapter,
  url: string,
  signal: AbortSignal | undefined,
): Promise<FetchResult | undefined> {
  try {
    const alternate = await adapter.fetch(url, { signal });
    return alternate.statusCode < 400 && isTextResponse(alternate) ? alternate : undefined;
  } catch {
    return undefined;
  }
}

/** The result narrowed to the section a URL fragment names, or the whole result marked unmatched. */
function fragmentResult(result: WebFetchContent, id: string, section: string | undefined): WebFetchContent {
  return section === undefined
    ? { ...result, fragment: { id, matched: false } }
    : { ...result, content: section, fragment: { id, matched: true } };
}

/** Finish a result whose content is already Markdown text. */
async function markdownTextResult(
  result: WebFetchContent,
  filter: WebFetchFilter | undefined,
  options: PipelineOptions | undefined,
): Promise<WebFetchResult> {
  if (filter && options?.filter) {
    return applyMarkdownFilter(result.content, result, filter, options.filter, options);
  }

  return options?.followLinks ? { ...result, links: extractLinksFromMarkdown(result.content) } : result;
}

/**
 * Fetch a URL and return structured content with a markdown body.
 */
export function createFetchPipeline(host: Pick<Host, 'fetch' | 'now'>) {
  const discover = createLlmsTxtDiscovery(host);
  return (adapter: FetchAdapter, url: string, options?: PipelineOptions): Promise<WebFetchResult> =>
    fetchAndExtract(adapter, url, options, options?.probeLlmsTxt ?? discover, host);
}

async function fetchAndExtract(
  adapter: FetchAdapter,
  url: string,
  options: PipelineOptions | undefined,
  discover: (url: string) => Promise<LlmsTxtProbeResult>,
  host: Pick<Host, 'now'>,
): Promise<WebFetchResult> {
  const filter = createWebFetchFilter(options?.filter);
  // An explicit filter says which part of the page to read, so it wins over the fragment.
  const fragment = filter ? undefined : urlFragment(url);
  const needsHtml = options?.render === true;
  // Start discovery with the page request, so the page rarely waits for it.
  const earlyDiscovery = discover(url);
  const fetchResult = await adapter.fetch(url, { htmlOnly: needsHtml, signal: options?.signal });
  const isText = isTextResponse(fetchResult);
  const relations = declaredRelations(fetchResult, isText);
  const declared = findLlmsTxtLink(relations);
  const alternateUrl = isText || needsHtml ? undefined : findMarkdownAlternate(relations, fetchResult.url);
  const [llmsTxt, alternate] = await Promise.all([
    declared !== undefined
      ? declaredLlmsTxt(declared, host)
      : fetchResult.url === url
        ? earlyDiscovery
        : discover(fetchResult.url),
    alternateUrl === undefined ? undefined : fetchMarkdownAlternate(adapter, alternateUrl, options?.signal),
  ]);
  // The Markdown version request turns its failures into a fallback to the page, an abort included.
  options?.signal?.throwIfAborted();

  const result = await pageResult(
    fetchResult,
    isText ? fetchResult.contentType : undefined,
    alternate,
    llmsTxt,
    filter,
    fragment,
    options,
  );
  const pageLinks = findPageLinks(relations, fetchResult.url);
  return pageLinks ? { ...result, pageLinks } : result;
}

/** The page's content and metadata, read from whichever version of the page was fetched. */
async function pageResult(
  fetchResult: FetchResult,
  textMediaType: string | undefined,
  alternate: FetchResult | undefined,
  llmsTxt: LlmsTxtProbeResult,
  filter: WebFetchFilter | undefined,
  fragment: string | undefined,
  options: PipelineOptions | undefined,
): Promise<WebFetchResult> {
  if (fetchResult.statusCode >= 400) {
    return {
      url: fetchResult.url,
      title: '',
      excerpt: '',
      byline: '',
      siteName: '',
      diagnostic: {
        domain: 'web-fetch',
        kind: 'http-error',
        level: 'error',
        url: fetchResult.url,
        statusCode: fetchResult.statusCode,
      },
      llmsTxt,
    };
  }

  if (textMediaType !== undefined) {
    const result = {
      url: fetchResult.url,
      title: '',
      excerpt: '',
      byline: '',
      siteName: '',
      content: fetchResult.body,
      llmsTxt,
    };
    const narrowed =
      fragment === undefined ? result : fragmentResult(result, fragment, markdownSlugSection(result.content, fragment));
    return markdownTextResult(narrowed, filter, options);
  }

  if (alternate) {
    const metadata = extractDocumentMetadata(fetchResult.body, fetchResult.url);
    const result = {
      url: fetchResult.url,
      ...metadata,
      content: alternate.body,
      llmsTxt,
      markdownSource: alternate.url,
    };
    if (fragment === undefined) return markdownTextResult(result, filter, options);
    // The page's ids need not be the Markdown's heading slugs, so fall back to the text of the heading with that id.
    const heading = htmlFragmentHeading(fetchResult.body, fetchResult.url, fragment);
    const section =
      markdownSlugSection(result.content, fragment) ??
      (heading && markdownHeadingSection(result.content, heading.text, heading.depth));
    return markdownTextResult(fragmentResult(result, fragment, section), filter, options);
  }

  const section = fragment === undefined ? undefined : htmlFragmentSection(fetchResult.body, fetchResult.url, fragment);
  if (fragment !== undefined && section !== undefined) {
    const metadata = extractDocumentMetadata(fetchResult.body, fetchResult.url);
    return {
      url: fetchResult.url,
      ...metadata,
      content: htmlToMarkdown(section),
      llmsTxt,
      fragment: { id: fragment, matched: true },
      ...(options?.followLinks ? { links: extractLinksFromHtml(section, fetchResult.url) } : {}),
    };
  }
  const unmatched = fragment === undefined ? {} : { fragment: { id: fragment, matched: false } };

  const extracted = extractContent(fetchResult.body, fetchResult.url);

  if (!extracted) {
    // Readability couldn't parse — fall back to raw HTML conversion
    const markdown = htmlToMarkdown(fetchResult.body);
    const result = {
      url: fetchResult.url,
      title: '',
      excerpt: '',
      byline: '',
      siteName: '',
      content: markdown,
      llmsTxt,
      ...unmatched,
    };
    if (filter && options?.filter) {
      return applyMarkdownFilter(markdown, result, filter, options.filter, options);
    }

    return result;
  }

  const markdown = htmlToMarkdown(extracted.html);

  const result = {
    url: fetchResult.url,
    title: extracted.title,
    excerpt: extracted.excerpt,
    byline: extracted.byline,
    siteName: extracted.siteName,
    content: markdown,
    llmsTxt,
    ...unmatched,
    ...(options?.followLinks ? { links: extracted.links } : {}),
  };
  if (filter && options?.filter) {
    return applyMarkdownFilter(markdown, result, filter, options.filter, options);
  }

  return result;
}
