import { WEB_FETCH_RENDERER_CHANNEL, type WebFetchRenderer } from 'pi-web/web-fetch/render';
import { createRendererExtension } from 'pi-web/web-fetch/renderer-extensions';
import { expect, it, vi } from 'vitest';
import { createModelScript } from '../../../devtools/testing/session-harness.js';
import { testSandbox, testSession } from '../../../devtools/testing/test-session.js';

it.each([true, false])('publishes a renderer during resource discovery (installed: %s)', async (installed) => {
  const env = { PATH: '/fixture' };
  const renderer: WebFetchRenderer = { id: 'fixture', render: async () => ({ html: '<html></html>' }) };
  const createRenderer = vi.fn(() => (installed ? renderer : undefined));
  const received: unknown[] = [];
  const sandbox = await testSandbox();
  await testSession(sandbox, createModelScript(), {
    extensions: [
      (pi) => {
        pi.events.on(WEB_FETCH_RENDERER_CHANNEL, (value) => received.push(value));
      },
      createRendererExtension(createRenderer, env),
    ],
  });

  expect(createRenderer).toHaveBeenCalledExactlyOnceWith(env);
  expect(received).toEqual(installed ? [renderer] : []);
});
