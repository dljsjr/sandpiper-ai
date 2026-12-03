/**
 * llms.txt discovery: find the index for language models that covers a page.
 * Framework-independent — no pi imports.
 */

import type { Host } from '../../../packages/core/src/host.js';
import { isMarkdownMediaType, mediaType } from './media-types.js';
import type { LlmsTxtProbeResult } from './types.js';

const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
// An llms.txt covers the pages under its directory, so it sits near the top of a tree.
const MAX_CANDIDATES = 4;
type DiscoveryHost = Pick<Host, 'fetch' | 'now'>;

function checkedAt(host: Pick<Host, 'now'>): string {
  return new Date(host.now()).toISOString();
}

/**
 * The llms.txt location of each directory above the page, most specific first.
 * A deep page keeps the root and the directories nearest to it.
 */
export function llmsTxtCandidates(pageUrl: string): readonly string[] {
  const page = new URL(pageUrl);
  const segments = page.pathname.split('/').slice(1, -1);
  const directories = ['/', ...segments.map((_, index) => `/${segments.slice(0, index + 1).join('/')}/`)];

  return directories
    .slice(0, MAX_CANDIDATES)
    .reverse()
    .map((directory) => new URL(`${directory}llms.txt`, page.origin).toString());
}

function unknownResult(url: string, reason: string, host: DiscoveryHost): LlmsTxtProbeResult {
  return {
    checked: true,
    exists: null,
    status: 'unknown',
    url,
    checkedAt: checkedAt(host),
    reason,
  };
}

function resultFromResponse(response: Response, url: string, host: DiscoveryHost): LlmsTxtProbeResult {
  if (response.status >= 200 && response.status < 300) {
    // An llms.txt file is Markdown. Some servers answer every path with a 200 HTML page.
    const isMarkdown = isMarkdownMediaType(mediaType(response.headers.get('content-type')));
    return {
      checked: true,
      exists: isMarkdown,
      status: isMarkdown ? 'found' : 'missing',
      url,
      checkedAt: checkedAt(host),
      statusCode: response.status,
      ...(isMarkdown ? {} : { reason: 'not-markdown' }),
    };
  }

  if (response.status === 404 || response.status === 410) {
    return {
      checked: true,
      exists: false,
      status: 'missing',
      url,
      checkedAt: checkedAt(host),
      statusCode: response.status,
    };
  }

  if (response.status === 405) {
    const allow = response.headers.get('allow') ?? undefined;
    return {
      checked: true,
      exists: null,
      status: 'unknown',
      url,
      checkedAt: checkedAt(host),
      statusCode: response.status,
      reason: 'head-not-allowed',
      ...(allow === undefined ? {} : { allow }),
    };
  }

  return {
    checked: true,
    exists: null,
    status: 'unknown',
    url,
    checkedAt: checkedAt(host),
    statusCode: response.status,
    reason: 'unexpected-status',
  };
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function probe(url: string, host: DiscoveryHost, timeoutMs: number): Promise<LlmsTxtProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await host.fetch(url, { method: 'HEAD', redirect: 'follow', signal: controller.signal });
    return resultFromResponse(response, url, host);
  } catch (error) {
    return unknownResult(url, errorReason(error), host);
  } finally {
    clearTimeout(timer);
  }
}

/** A file the page itself named as its llms.txt. Taken as found without a request. */
export function declaredLlmsTxt(url: string, host: Pick<Host, 'now'>): LlmsTxtProbeResult {
  return { checked: false, exists: true, status: 'found', url, checkedAt: checkedAt(host) };
}

export function createLlmsTxtDiscovery(host: DiscoveryHost, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  // Keep one answer per location, even for sites that resist automated requests.
  const cache = new Map<string, Promise<LlmsTxtProbeResult>>();

  function cachedProbe(url: string): Promise<LlmsTxtProbeResult> {
    const cached = cache.get(url);
    if (cached !== undefined) return cached;

    const pending = probe(url, host, timeoutMs);
    cache.set(url, pending);
    return pending;
  }

  return async (pageUrl: string): Promise<LlmsTxtProbeResult> => {
    let candidates: readonly string[];
    try {
      candidates = llmsTxtCandidates(pageUrl);
    } catch (error) {
      return unknownResult(pageUrl, `invalid-url: ${errorReason(error)}`, host);
    }

    const results = await Promise.all(candidates.map(cachedProbe));
    return (
      results.find((result) => result.exists === true) ??
      results.at(-1) ??
      unknownResult(pageUrl, 'no-candidates', host)
    );
  };
}
