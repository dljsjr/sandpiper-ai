import { describe, expect, it } from 'vitest';
import { createTestHost } from '../../../devtools/testing/test-host.js';
import { SimpleFetchAdapter } from './fetch.js';

const url = 'https://fetch.test/page';

function answer(respond: (request: Request) => Response | Promise<Response>) {
  const fake = createTestHost();
  fake.route(url, respond);
  return { adapter: new SimpleFetchAdapter(fake.host), requests: fake.requests };
}

describe('SimpleFetchAdapter', () => {
  it('returns the resolved URL, content, media type and Link header, and instructs fetch to follow redirects', async () => {
    const finalUrl = 'https://fetch.test/redirected';
    const body = '<html><body><h1>Hello</h1></body></html>';
    const linkHeader = '</docs/llms.txt>; rel="describedby"';
    const { adapter, requests } = answer(() => {
      const response = new Response(body, {
        headers: { 'Content-Type': 'Text/HTML; charset=utf-8', Link: linkHeader },
      });
      Object.defineProperty(response, 'url', { value: finalUrl });
      return response;
    });

    expect(await adapter.fetch(url)).toEqual({
      url: finalUrl,
      statusCode: 200,
      body,
      contentType: 'text/html',
      linkHeader,
    });
    expect(requests[0]?.redirect).toBe('follow');
  });

  it('prefers Markdown by default and does not request it for an HTML-only extraction', async () => {
    const { adapter, requests } = answer(() => new Response(null));
    await adapter.fetch(url);
    await adapter.fetch(url, { htmlOnly: true });
    expect(requests[0]?.headers.get('accept')?.split(',')[0]).toBe('text/markdown');
    expect(requests[1]?.headers.get('accept')?.split(',')[0]).toBe('text/html');
    expect(requests[1]?.headers.get('accept')).not.toContain('text/markdown');
  });

  it('passes the cancellation reason to the underlying fetch', async () => {
    const controller = new AbortController();
    const { adapter, requests } = answer(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const pending = adapter.fetch(url, { signal: controller.signal });
    const reason = new Error('fixture cancellation');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(requests[0]?.signal.aborted).toBe(true);
  });

  it('returns a 404 response with no Link header', async () => {
    const { adapter } = answer(() => new Response('Not found', { status: 404 }));
    expect(await adapter.fetch(url)).toMatchObject({ url, statusCode: 404 });
    expect((await adapter.fetch(url)).linkHeader).toBeUndefined();
  });
});
