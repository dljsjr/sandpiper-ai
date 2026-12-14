import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFetchFixture } from '../../../devtools/testing/test-host.js';
import { SimpleFetchAdapter } from './fetch.js';
import { createFetchPipeline } from './pipeline.js';
import { type FetchAdapter, type LlmsTxtProbeResult, WebFetchFilterType } from './types.js';

const TARGETED_PAGE = `
<html>
<head><title>Target Test</title><meta name="description" content="Targeted extraction fixture"></head>
<body>
  <main>
    <section class="intro"><h2>Intro</h2><p>Intro content should be ignored.</p></section>
    <section id="api">
      <h2>API</h2>
      <p>Only API content should be returned.</p>
      <a href="/api/ref">API Reference</a>
    </section>
    <section class="appendix"><h2>Appendix</h2><p>Ignored appendix content.</p></section>
  </main>
</body>
</html>
`;

const SECTION_PAGE = `
<html>
<head><title>Section Test</title><meta name="author" content="Section Author"></head>
<body>
  <article>
    <h1>Section Test Article</h1>
    <p>Opening material should be ignored by a markdown section filter. This paragraph gives
    readability enough content to treat the document as an article-like page.</p>
    <h2>Overview</h2>
    <p>Overview content should be ignored when selecting configuration.</p>
    <p>See the <a href="/overview">overview guide</a>.</p>
    <h2>Configuration</h2>
    <p>Configuration content should be returned by the section filter.</p>
    <p>See the <a href="/config/reference">configuration reference</a> for details.</p>
    <h3>Advanced Configuration</h3>
    <p>Nested advanced configuration content should stay inside the selected section.</p>
    <h2><a href="#turbo-query"><code>turbo query</code> is now stable</a></h2>
    <p>Linked heading content should be selectable using plain heading text.</p>
    <h2>Reference</h2>
    <p>Reference content should not be returned by the section filter.</p>
    <p>See the <a href="/reference">reference guide</a>.</p>
  </article>
</body>
</html>
`;

const ARTICLE_PAGE = `
<html>
<head><title>Pipeline Test</title>
<meta name="author" content="Test Author">
</head>
<body>
  <nav><a href="/">Home</a><a href="/about">About</a></nav>
  <article>
    <h1>Pipeline Test Article</h1>
    <p>This is a test article with enough content for readability to extract.
    The article discusses important topics that are relevant to the reader.
    Multiple paragraphs ensure the content density is high enough.</p>
    <p>Second paragraph continues the discussion with additional details.
    It includes a <a href="https://example.com/docs">documentation link</a>
    and some <code>inline code</code> examples.</p>
    <p>Third paragraph wraps up the article content with final thoughts
    and conclusions about the subject matter discussed above.</p>
    <pre><code class="language-javascript">console.log("hello");</code></pre>
  </article>
  <footer><p>Footer content</p></footer>
</body>
</html>
`;

const RAW_CHANGELOG = [
  '# Changelog',
  '',
  'All notable changes are listed here.',
  '',
  '## [0.80.10] - 2026-07-01',
  '',
  '- Later release.',
  '',
  '## [0.80.1] - 2026-06-23',
  '',
  '- Fixed the   spacing bug.',
  '- See the [migration guide](https://example.com/migrate).',
  '',
  '```sh',
  '# not a heading',
  'bun   install',
  '```',
  '',
  '## [0.80.0] - 2026-06-01',
  '',
  '- First release.',
  '',
  '[0.80.10]: https://example.com/v0.80.10',
  '[0.80.1]: https://example.com/v0.80.1',
  '[0.80.0]: https://example.com/v0.80.0',
  '',
].join('\n');

const ALTERNATE_MARKDOWN = [
  '# Target Guide',
  '',
  'Intro   text.',
  '',
  '## API',
  '',
  'The site wrote this Markdown.',
  '',
].join('\n');
const FRAGMENT_PAGE = `
<html>
<head><title>Fragment Test</title></head>
<body>
  <nav><a href="#configuration">Configuration</a></nav>
  <main>
    <h1>Fragment Test</h1>
    <h2>Overview</h2>
    <p>Overview content stays out.</p>
    <h2 id="configuration">Configuration</h2>
    <p>Configuration content comes back.</p>
    <h3>Advanced</h3>
    <p>Advanced content stays inside the section.</p>
    <h2>Reference</h2>
    <p>Reference content stays out.</p>
    <h3>spawnSync()<a class="mark" href="#spawn-sync" id="spawn-sync">#</a></h3>
    <p>Spawn content comes back.</p>
    <h3>exec()</h3>
    <p>Exec content stays out.</p>
    <div class="markdown-heading"><h3>Install</h3><a id="user-content-install" class="anchor" href="#install"></a></div>
    <p>Install content comes back.</p>
    <h3>Build</h3>
    <p>Build content stays out.</p>
    <details><summary><section id="method.split"><span class="since">1.0.0</span><h4>pub fn split</h4></section></summary>
      <div class="docblock"><p>Splits the string.</p></div></details>
    <details><summary><section id="method.join"><span class="since">1.3.0</span><h4>pub fn join</h4></section></summary>
      <div class="docblock"><p>Joins the strings.</p></div></details>
    <dl class="py function">
      <dt id="asyncio.create_task">asyncio.create_task(coro)</dt>
      <dd><p>Wraps the coroutine.</p></dd>
      <dt id="asyncio.sleep">asyncio.sleep(delay)</dt>
      <dd><p>Blocks for delay seconds.</p></dd>
    </dl>
    <a name="legacy"></a>
    <h2>Legacy</h2>
    <p>Legacy content comes back.</p>
    <h2>Last</h2>
    <p>Last content.</p>
  </main>
  <footer><p>Footer content stays out.</p></footer>
</body>
</html>
`;

function missingLlmsTxt(url: string): LlmsTxtProbeResult {
  return { checked: true, exists: false, status: 'missing', url, checkedAt: '2026-11-11T00:00:00.000Z' };
}

const baseUrl = 'https://pipeline.test';

function reply(body: string, type = 'text/html', headers: Record<string, string> = {}, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': type, ...headers } });
}

function respond(request: Request): Response {
  const path = new URL(request.url).pathname;
  switch (path) {
    case '/llms.txt':
      return reply('', 'text/plain');
    case '/article':
      return reply(ARTICLE_PAGE);
    case '/targeted':
      return reply(TARGETED_PAGE);
    case '/sections':
      return reply(SECTION_PAGE);
    case '/CHANGELOG.md':
      return reply(RAW_CHANGELOG, 'text/plain; charset=utf-8');
    case '/declared-header':
      return reply(ARTICLE_PAGE, 'text/html', { Link: '</docs/llms.txt>; rel="describedby"' });
    case '/page-links':
      return reply(
        ARTICLE_PAGE.replace(
          '<head>',
          '<head><link rel="canonical" href="https://docs.example.com/guide/page"><link rel="prev" href="/guide/intro" title="Intro"><link rel="next" href="/guide/next">',
        ),
        'text/html',
        {
          Link: '</guide/>; rel="up", </.well-known/skills/index.json>; rel="service-meta"',
        },
      );
    case '/declared-link':
      return reply(ARTICLE_PAGE.replace('<head>', '<head><link rel="describedby" href="/guide/llms.txt">'));
    case '/negotiated':
      return request.headers.get('accept')?.startsWith('text/markdown')
        ? reply('# Negotiated\n\nMarkdown from the server.', 'text/markdown')
        : reply(TARGETED_PAGE);
    case '/alt/page.md':
      return reply(ALTERNATE_MARKDOWN, 'text/markdown; charset=utf-8');
    case '/advertised-link':
    case '/advertised-broken': {
      const target = path === '/advertised-broken' ? '/alt/missing.md' : '/alt/page.md';
      return reply(
        TARGETED_PAGE.replace('<head>', `<head><link rel="alternate" type="text/markdown" href="${target}">`),
      );
    }
    case '/fragments':
      return reply(FRAGMENT_PAGE);
    case '/advertised-ids':
      return reply(
        '<html><head><title>Ids</title><link rel="alternate" type="text/markdown" href="/alt/page.md"></head>' +
          '<body><h2 id="intro-text">Target Guide</h2><p>Intro.</p><h2 id="sec-api">API</h2><p>API.</p></body></html>',
      );
    case '/advertised-header':
      return reply(TARGETED_PAGE, 'text/html', { Link: '</alt/page.md>; rel="alternate"; type="text/markdown"' });
    case '/alt/missing.md':
      return reply('<html><body>Soft not-found page</body></html>');
    case '/error':
      return reply('<html><body>Internal Server Error</body></html>', 'text/html', {}, 500);
    case '/minimal':
      return reply('<html><body><p>Tiny page</p></body></html>');
    default:
      return new Response(null, { status: 404 });
  }
}

describe('fetchAndExtract', () => {
  let fetchAndExtract: ReturnType<typeof createFetchPipeline>;
  let adapter: SimpleFetchAdapter;

  beforeEach(() => {
    const fixture = createFetchFixture(respond);
    fetchAndExtract = createFetchPipeline({ ...fixture, now: () => 0 });
    adapter = new SimpleFetchAdapter(fixture);
  });

  it('should fetch and return markdown content from an article page', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/article`);
    // Readability extracts from <title> tag, not <h1>
    expect(result.title).toBe('Pipeline Test');
    expect(result.content).toContain('test article');
    // Should be markdown, not HTML
    expect(result.content).not.toContain('<p>');
    expect(result.content).not.toContain('<article>');
    // Should contain the code block
    expect(result.content).toContain('console.log');
  });

  it('should strip navigation and footer content', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/article`);
    expect(result.content).not.toContain('Footer content');
  });

  it('reports the page links declared in link elements and the Link header', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/page-links`);

    expect(result.pageLinks).toEqual({
      canonical: { url: 'https://docs.example.com/guide/page' },
      prev: { url: `${baseUrl}/guide/intro`, title: 'Intro' },
      next: { url: `${baseUrl}/guide/next` },
      up: { url: `${baseUrl}/guide/` },
      agentSkills: { url: `${baseUrl}/.well-known/skills/index.json` },
    });
  });

  it('reports no page links for a page that declares none', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/article`);

    expect(result.pageLinks).toBeUndefined();
  });

  it('should include llms.txt probe metadata', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/article`);

    expect(result.llmsTxt).toMatchObject({
      checked: true,
      exists: true,
      status: 'found',
      statusCode: 200,
      url: `${baseUrl}/llms.txt`,
    });
  });

  it.each([
    ['Link header', '/declared-header', '/docs/llms.txt'],
    ['link element', '/declared-link', '/guide/llms.txt'],
  ])('should take the llms.txt a page declares in a %s as found', async (_name, path, declared) => {
    const result = await fetchAndExtract(adapter, `${baseUrl}${path}`);

    expect(result.llmsTxt).toMatchObject({
      checked: false,
      exists: true,
      status: 'found',
      url: `${baseUrl}${declared}`,
    });
  });

  it('should start llms.txt discovery before the page fetch completes', async () => {
    let discoveryStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      discoveryStarted = resolve;
    });
    const waitingAdapter: FetchAdapter = {
      fetch: async (url) => {
        await started;
        return { url, statusCode: 200, body: ARTICLE_PAGE, contentType: 'text/html' };
      },
    };
    const probeLlmsTxt = vi.fn(async (url: string) => {
      discoveryStarted();
      return missingLlmsTxt(url);
    });

    const result = await fetchAndExtract(waitingAdapter, 'https://example.com/docs/page', { probeLlmsTxt });

    expect(result.title).toBe('Pipeline Test');
    expect(probeLlmsTxt).toHaveBeenCalledTimes(1);
  });

  it('should discover llms.txt again from the final URL after a redirect', async () => {
    const redirectingAdapter: FetchAdapter = {
      fetch: async () => ({
        url: 'https://new.example/docs/page',
        statusCode: 200,
        body: ARTICLE_PAGE,
        contentType: 'text/html',
      }),
    };
    const probeLlmsTxt = vi.fn(async (url: string) => missingLlmsTxt(url));

    const result = await fetchAndExtract(redirectingAdapter, 'https://old.example/page', { probeLlmsTxt });

    expect(probeLlmsTxt.mock.calls.map(([url]) => url)).toEqual([
      'https://old.example/page',
      'https://new.example/docs/page',
    ]);
    expect(result.llmsTxt?.url).toBe('https://new.example/docs/page');
  });

  it('should return the Markdown a server sends when asked for it', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/negotiated`);

    expect(result.content).toBe('# Negotiated\n\nMarkdown from the server.');
  });

  it.each([
    ['link element', '/advertised-link'],
    ['Link header', '/advertised-header'],
  ])('should return the Markdown version a page advertises in a %s', async (_name, path) => {
    const result = await fetchAndExtract(adapter, `${baseUrl}${path}`);

    expect(result.content).toBe(ALTERNATE_MARKDOWN);
    expect(result.url).toBe(`${baseUrl}${path}`);
    expect(result.title).toBe('Target Test');
    expect(result.excerpt).toBe('Targeted extraction fixture');
    expect(result.markdownSource).toBe(`${baseUrl}/alt/page.md`);
  });

  it('should apply a Markdown section filter to the advertised Markdown version', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/advertised-link`, {
      filter: { type: WebFetchFilterType.MarkdownSection, heading: 'API' },
    });

    expect(result.content).toBe('## API\n\nThe site wrote this Markdown.');
    expect(result.markdownSource).toBe(`${baseUrl}/alt/page.md`);
  });

  it('should convert the HTML page when the advertised Markdown version is not Markdown', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/advertised-broken`);

    expect(result.content).toContain('Only API content should be returned.');
    expect(result.content).not.toContain('Soft not-found page');
    expect(result.markdownSource).toBeUndefined();
  });

  it('should keep the rendered page instead of the advertised Markdown version when rendering', async () => {
    const fetch = vi.fn(async (url: string) => ({
      url,
      statusCode: 200,
      contentType: 'text/html',
      body: TARGETED_PAGE.replace('<head>', '<head><link rel="alternate" type="text/markdown" href="/page.md">'),
    }));

    const result = await fetchAndExtract({ fetch }, 'https://example.com/page', {
      render: true,
      probeLlmsTxt: async (url) => missingLlmsTxt(url),
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://example.com/page', { htmlOnly: true });
    expect(result.content).toContain('Only API content should be returned.');
    expect(result.markdownSource).toBeUndefined();
  });

  it("should pass the caller's signal to the page request and the Markdown version request", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async (url: string) =>
      url.endsWith('.md')
        ? { url, statusCode: 200, contentType: 'text/markdown', body: ALTERNATE_MARKDOWN }
        : {
            url,
            statusCode: 200,
            contentType: 'text/html',
            body: TARGETED_PAGE.replace('<head>', '<head><link rel="alternate" type="text/markdown" href="/page.md">'),
          },
    );

    await fetchAndExtract({ fetch }, 'https://example.com/page', {
      signal: controller.signal,
      probeLlmsTxt: async (url) => missingLlmsTxt(url),
    });

    expect(fetch.mock.calls).toEqual([
      ['https://example.com/page', { htmlOnly: false, signal: controller.signal }],
      ['https://example.com/page.md', { signal: controller.signal }],
    ]);
  });

  it('should stop instead of using the HTML page when the caller aborts the Markdown version request', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('.md')) {
        controller.abort();
        controller.signal.throwIfAborted();
      }
      return {
        url,
        statusCode: 200,
        contentType: 'text/html',
        body: TARGETED_PAGE.replace('<head>', '<head><link rel="alternate" type="text/markdown" href="/page.md">'),
      };
    });

    await expect(
      fetchAndExtract({ fetch }, 'https://example.com/page', {
        signal: controller.signal,
        probeLlmsTxt: async (url) => missingLlmsTxt(url),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('should extract links when followLinks is true', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/article`, { followLinks: true });
    expect(result.links).toBeDefined();
    expect(result.links?.length).toBeGreaterThan(0);
    const docLink = result.links?.find((l) => l.href.includes('example.com/docs'));
    expect(docLink).toBeDefined();
  });

  it('should apply a Markdown section filter after markdown conversion', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/sections`, {
      filter: { type: WebFetchFilterType.MarkdownSection, heading: 'Configuration' },
    });

    expect(result.title).toBe('Section Test');
    expect(result.content).toContain('## Configuration');
    expect(result.content).toContain('Configuration content should be returned by the section filter.');
    expect(result.content).toContain('Nested advanced configuration content should stay inside the selected section.');
    expect(result.content).not.toContain('Overview content should be ignored');
    expect(result.content).not.toContain('Reference content should not be returned');
    expect(result.filter).toEqual({ type: WebFetchFilterType.MarkdownSection, matched: true, matchCount: 1 });
  });

  it('should extract links from the selected Markdown section when followLinks is true', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/sections`, {
      followLinks: true,
      filter: { type: WebFetchFilterType.MarkdownSection, heading: 'Configuration' },
    });

    expect(result.links).toEqual([{ text: 'configuration reference', href: `${baseUrl}/config/reference` }]);
  });

  it('should match Markdown section headings after stripping link and code markup', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/sections`, {
      filter: { type: WebFetchFilterType.MarkdownSection, heading: 'turbo query is now stable' },
    });

    expect(result.content).toContain('Linked heading content should be selectable using plain heading text.');
    expect(result.content).not.toContain('Configuration content should be returned');
    expect(result.filter).toEqual({ type: WebFetchFilterType.MarkdownSection, matched: true, matchCount: 1 });
  });

  it('should return a non-fatal message when a Markdown section matches nothing', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/sections`, {
      filter: { type: WebFetchFilterType.MarkdownSection, heading: 'Missing Section' },
    });

    expect(result.diagnostic).toMatchObject({
      kind: 'filter-no-match',
      level: 'info',
      filter: { heading: 'Missing Section' },
    });
    expect(result.filter).toEqual({ type: WebFetchFilterType.MarkdownSection, matched: false, matchCount: 0 });
  });

  it('should return a plain-text Markdown document unchanged', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/CHANGELOG.md`);

    expect(result.content).toBe(RAW_CHANGELOG);
    expect(result.title).toBe('');
  });

  it('should apply a Markdown section filter to a plain-text Markdown document', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/CHANGELOG.md`, {
      filter: { type: WebFetchFilterType.MarkdownSection, heading: '[0.80.0] - 2026-06-01' },
    });

    expect(result.content).toBe(
      [
        '## [0.80.0] - 2026-06-01',
        '',
        '- First release.',
        '',
        '[0.80.10]: https://example.com/v0.80.10',
        '[0.80.1]: https://example.com/v0.80.1',
        '[0.80.0]: https://example.com/v0.80.0',
      ].join('\n'),
    );
    expect(result.filter).toEqual({ type: WebFetchFilterType.MarkdownSection, matched: true, matchCount: 1 });
  });

  it('should find a changelog release by its version in a plain-text Markdown document', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/CHANGELOG.md`, {
      filter: { type: WebFetchFilterType.MarkdownSection, heading: '0.80.1' },
    });

    expect(result.content).toBe(
      [
        '## [0.80.1] - 2026-06-23',
        '',
        '- Fixed the   spacing bug.',
        '- See the [migration guide](https://example.com/migrate).',
        '',
        '```sh',
        '# not a heading',
        'bun   install',
        '```',
      ].join('\n'),
    );
    expect(result.filter).toEqual({ type: WebFetchFilterType.MarkdownSection, matched: true, matchCount: 1 });
  });

  it('should extract links from a plain-text Markdown document when followLinks is true', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/CHANGELOG.md`, { followLinks: true });

    expect(result.links).toEqual([{ text: 'migration guide', href: 'https://example.com/migrate' }]);
  });

  describe('a URL fragment', () => {
    it.each([
      ['a heading id', 'configuration', 'Configuration content comes back.', ['Advanced content stays inside']],
      ['an id inside a heading', 'spawn-sync', 'Spawn content comes back.', []],
      ['an empty anchor before a heading', 'legacy', 'Legacy content comes back.', []],
      ['a section that holds only its heading', 'method.split', 'Splits the string.', ['1.0.0']],
      ['an empty anchor after a heading', 'install', 'Install content comes back.', []],
      ['a definition term', 'asyncio.create_task', 'Wraps the coroutine.', []],
    ])('returns the section that %s starts', async (_name, id, wanted, alsoWanted) => {
      const result = await fetchAndExtract(adapter, `${baseUrl}/fragments#${id}`);

      expect(result.content).toContain(wanted);
      for (const text of alsoWanted) expect(result.content).toContain(text);
      for (const text of [
        'Overview content stays out.',
        'Reference content stays out.',
        'Exec content stays out.',
        'Joins the strings.',
        'Build content stays out.',
        '1.3.0',
        'Blocks for delay seconds.',
        'Footer content stays out.',
      ]) {
        expect(result.content).not.toContain(text);
      }
      expect(result.fragment).toEqual({ id, matched: true });
      expect(result.title).toBe('Fragment Test');
    });

    it('returns the whole page when no element has the id', async () => {
      const result = await fetchAndExtract(adapter, `${baseUrl}/fragments#L10-L20`);

      expect(result.content).toContain('Overview content stays out.');
      expect(result.fragment).toEqual({ id: 'L10-L20', matched: false });
    });

    it('lets an explicit Markdown section filter win over the fragment', async () => {
      const result = await fetchAndExtract(adapter, `${baseUrl}/fragments#configuration`, {
        filter: { type: WebFetchFilterType.MarkdownSection, heading: 'Last' },
      });

      expect(result.content).toContain('Last content.');
      expect(result.fragment).toBeUndefined();
    });

    it('extracts links from the section when followLinks is true', async () => {
      const result = await fetchAndExtract(adapter, `${baseUrl}/fragments#spawn-sync`, { followLinks: true });

      expect(result.links).toEqual([{ text: '#', href: '#spawn-sync' }]);
    });

    it('matches a heading slug in a plain-text Markdown document', async () => {
      const result = await fetchAndExtract(adapter, `${baseUrl}/CHANGELOG.md#0801---2026-06-23`);

      expect(result.content?.startsWith('## [0.80.1] - 2026-06-23')).toBe(true);
      expect(result.content).not.toContain('First release.');
      expect(result.fragment).toEqual({ id: '0801---2026-06-23', matched: true });
    });

    it('matches a heading slug in the advertised Markdown version', async () => {
      const result = await fetchAndExtract(adapter, `${baseUrl}/advertised-link#api`);

      expect(result.content).toBe('## API\n\nThe site wrote this Markdown.');
      expect(result.fragment).toEqual({ id: 'api', matched: true });
    });

    it("finds the advertised Markdown section by the text of the page's heading with that id", async () => {
      const result = await fetchAndExtract(adapter, `${baseUrl}/advertised-ids#sec-api`);

      expect(result.content).toBe('## API\n\nThe site wrote this Markdown.');
      expect(result.markdownSource).toBe(`${baseUrl}/alt/page.md`);
    });
  });

  it('should not include links when followLinks is false/undefined', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/article`);
    expect(result.links).toBeUndefined();
  });

  it('should return error message for HTTP errors', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/error`);
    expect(result.diagnostic).toEqual({
      domain: 'web-fetch',
      kind: 'http-error',
      level: 'error',
      url: `${baseUrl}/error`,
      statusCode: 500,
    });
  });

  it('should fall back to raw conversion when readability fails', async () => {
    const result = await fetchAndExtract(adapter, `${baseUrl}/minimal`);
    // Should still return something — the turndown fallback
    expect(result.content?.length).toBeGreaterThan(0);
  });
});
