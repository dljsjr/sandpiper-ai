import { beforeEach, describe, expect, it } from 'vitest';
import { createFetchFixture } from '../../../devtools/testing/test-host.js';
import { createLlmsTxtDiscovery, declaredLlmsTxt, llmsTxtCandidates } from './llms-txt.js';

type Mode = 'found' | 'found-as-markdown' | 'html-page' | 'untyped' | 'method-not-allowed' | 'server-error';

const baseUrl = 'https://llms.test';
let files: Map<string, Mode>;
let holdUntilConcurrent: number;
let held: (() => void)[];
let discoverLlmsTxt: ReturnType<typeof createLlmsTxtDiscovery>;
let requests: Request[];
let offline: boolean;

function respond(mode: Mode | undefined): Response {
  switch (mode) {
    case 'found':
      return new Response(null, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    case 'found-as-markdown':
      return new Response(null, { headers: { 'Content-Type': 'text/markdown' } });
    case 'html-page':
      return new Response(null, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    case 'untyped':
      return new Response(null, { status: 204 });
    case 'method-not-allowed':
      return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    case 'server-error':
      return new Response(null, { status: 500 });
    case undefined:
      return new Response(null, { status: 404 });
  }
}

beforeEach(() => {
  files = new Map([['/llms.txt', 'found']]);
  holdUntilConcurrent = 0;
  held = [];
  offline = false;
  const fixture = createFetchFixture((request) => {
    if (offline) throw new Error('fixture offline');
    const mode = files.get(new URL(request.url).pathname);
    if (holdUntilConcurrent === 0) return respond(mode);

    return new Promise((resolve) => {
      held.push(() => resolve(respond(mode)));
      if (held.length >= holdUntilConcurrent) {
        for (const release of held.splice(0)) release();
      }
    });
  });
  requests = fixture.requests;
  discoverLlmsTxt = createLlmsTxtDiscovery({ ...fixture, now: () => 0 }, 50);
});

describe('llmsTxtCandidates', () => {
  it('lists the llms.txt location of each directory above the page, most specific first', () => {
    expect(llmsTxtCandidates('https://example.com/docs/guide/page.html?x=1#top')).toEqual([
      'https://example.com/docs/guide/llms.txt',
      'https://example.com/docs/llms.txt',
      'https://example.com/llms.txt',
    ]);
  });

  it('treats a path that ends with a slash as a directory', () => {
    expect(llmsTxtCandidates('https://example.com/docs/')).toEqual([
      'https://example.com/docs/llms.txt',
      'https://example.com/llms.txt',
    ]);
    expect(llmsTxtCandidates('https://example.com')).toEqual(['https://example.com/llms.txt']);
  });

  it('keeps the root and the three directories nearest to it for a deep page', () => {
    expect(llmsTxtCandidates('https://example.com/a/b/c/d/e/page')).toEqual([
      'https://example.com/a/b/c/llms.txt',
      'https://example.com/a/b/llms.txt',
      'https://example.com/a/llms.txt',
      'https://example.com/llms.txt',
    ]);
  });
});

describe('discoverLlmsTxt', () => {
  it('finds llms.txt at the site root with HEAD requests only', async () => {
    const result = await discoverLlmsTxt(`${baseUrl}/docs/page`);

    expect(result).toMatchObject({
      checked: true,
      exists: true,
      status: 'found',
      statusCode: 200,
      url: `${baseUrl}/llms.txt`,
    });
    expect(requests.every(({ method }) => method === 'HEAD')).toBe(true);
  });

  it('accepts an answer served as Markdown', async () => {
    files = new Map([['/llms.txt', 'found-as-markdown']]);

    const result = await discoverLlmsTxt(`${baseUrl}/page`);

    expect(result).toMatchObject({ status: 'found', url: `${baseUrl}/llms.txt` });
  });

  it.each([
    ['an HTML page', 'html-page'],
    ['an answer with no media type', 'untyped'],
  ] as const)('does not accept %s as an llms.txt file', async (_name, mode) => {
    files.set('/docs/llms.txt', mode);

    const result = await discoverLlmsTxt(`${baseUrl}/docs/page`);

    expect(result).toMatchObject({ status: 'found', url: `${baseUrl}/llms.txt` });
  });

  it('reports a location that answers with something other than Markdown as missing', async () => {
    files = new Map([['/llms.txt', 'html-page']]);

    const result = await discoverLlmsTxt(`${baseUrl}/page`);

    expect(result).toMatchObject({
      checked: true,
      exists: false,
      status: 'missing',
      statusCode: 200,
      reason: 'not-markdown',
      url: `${baseUrl}/llms.txt`,
    });
  });

  it('prefers the most specific llms.txt above the page', async () => {
    files.set('/docs/llms.txt', 'found');

    const result = await discoverLlmsTxt(`${baseUrl}/docs/guide/page.html`);

    expect(result).toMatchObject({ status: 'found', url: `${baseUrl}/docs/llms.txt` });
  });

  it('finds a path-scoped llms.txt when the root has none', async () => {
    files = new Map([['/docs/llms.txt', 'found']]);

    const result = await discoverLlmsTxt(`${baseUrl}/docs/tutorials/by_example.html`);

    expect(result).toMatchObject({ status: 'found', url: `${baseUrl}/docs/llms.txt` });
  });

  it('probes each location once per process', async () => {
    await discoverLlmsTxt(`${baseUrl}/docs/a.html`);
    await discoverLlmsTxt(`${baseUrl}/docs/b.html`);
    await discoverLlmsTxt(`${baseUrl}/api/c.html`);

    expect(requests.map(({ url }) => new URL(url).pathname).sort()).toEqual([
      '/api/llms.txt',
      '/docs/llms.txt',
      '/llms.txt',
    ]);
  });

  it('probes the locations at the same time', async () => {
    files.set('/a/b/llms.txt', 'found');
    holdUntilConcurrent = 3;

    const result = await discoverLlmsTxt(`${baseUrl}/a/b/page`);

    expect(result).toMatchObject({ status: 'found', url: `${baseUrl}/a/b/llms.txt` });
  });

  it('reports missing when no location has the file', async () => {
    files = new Map();

    const result = await discoverLlmsTxt(`${baseUrl}/docs/page`);

    expect(result).toMatchObject({
      checked: true,
      exists: false,
      status: 'missing',
      statusCode: 404,
      url: `${baseUrl}/llms.txt`,
    });
    expect(requests.every(({ method }) => method === 'HEAD')).toBe(true);
  });

  it('reports unknown on 405 without falling back to GET', async () => {
    files = new Map([['/llms.txt', 'method-not-allowed']]);

    const result = await discoverLlmsTxt(`${baseUrl}/docs/page`);

    expect(result).toMatchObject({
      checked: true,
      exists: null,
      status: 'unknown',
      statusCode: 405,
      reason: 'head-not-allowed',
      allow: 'GET',
      url: `${baseUrl}/llms.txt`,
    });
    expect(requests.every(({ method }) => method === 'HEAD')).toBe(true);
  });

  it('reports unknown instead of throwing when the probe fails, and does not retry', async () => {
    offline = true;
    const result = await discoverLlmsTxt(`${baseUrl}/docs/page`);
    const again = await discoverLlmsTxt(`${baseUrl}/docs/page`);

    expect(result.checked).toBe(true);
    expect(result.exists).toBeNull();
    expect(result.status).toBe('unknown');
    expect(result.reason).toBeDefined();
    expect(again).toBe(result);
    expect(requests).toHaveLength(2);
  });

  it('reports unknown for unexpected non-404 failures', async () => {
    files = new Map([['/llms.txt', 'server-error']]);

    const result = await discoverLlmsTxt(`${baseUrl}/docs/page`);

    expect(result).toMatchObject({
      checked: true,
      exists: null,
      status: 'unknown',
      statusCode: 500,
      reason: 'unexpected-status',
    });
  });
});

describe('declaredLlmsTxt', () => {
  it('reports a file the page declared as found without a request', () => {
    expect(
      declaredLlmsTxt('https://example.com/docs/llms.txt', { now: () => Date.parse('2026-11-11T00:00:00Z') }),
    ).toEqual({
      checked: false,
      exists: true,
      status: 'found',
      url: 'https://example.com/docs/llms.txt',
      checkedAt: '2026-11-11T00:00:00.000Z',
    });
  });
});
