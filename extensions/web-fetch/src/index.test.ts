import type { JsonObject } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import init from 'pi-web/web-fetch/index';
import { RendererFetchAdapter, WEB_FETCH_RENDERER_CHANNEL, type WebFetchRenderer } from 'pi-web/web-fetch/render';
import type { executeWebFetchTool as execute, WebFetchToolResult } from 'pi-web/web-fetch/tool-operation';
import { type FetchAdapter, WebFetchFilterType } from 'pi-web/web-fetch/types';
import { expect, it, vi } from 'vitest';
import { createModelScript, type ScriptStep } from '../../../devtools/testing/session-harness.js';
import { createTestHost } from '../../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../../devtools/testing/test-session.js';
import { isRecord } from '../../../packages/core/src/utils.js';

const url = 'https://fetch.test/article';
const tool = 'web_fetch';
const toolResult: WebFetchToolResult = {
  content: [{ type: 'text', text: 'page' }],
  details: { url, title: 'Example' },
};

function fixture(id: string) {
  return { id, render: vi.fn(async () => ({ html: '<html><body>rendered</body></html>' })) } satisfies WebFetchRenderer;
}

async function open(renderers: readonly WebFetchRenderer[], ...script: ScriptStep[]) {
  const adapter: FetchAdapter = { fetch: vi.fn() };
  const executeWebFetchTool = vi.fn<typeof execute>(async () => toolResult);
  const { host } = createTestHost();
  const box = await testSandbox();
  const model = createModelScript(...script);
  const registerRenderers: ExtensionFactory = (pi) => {
    pi.on('resources_discover', () => {
      for (const renderer of renderers) pi.events.emit(WEB_FETCH_RENDERER_CHANNEL, renderer);
    });
    pi.registerCommand('late-renderer', {
      handler: async () => {
        pi.events.emit(WEB_FETCH_RENDERER_CHANNEL, fixture('late'));
      },
    });
  };
  const proc = await testSession(box, model, {
    extensions: [(pi) => init(pi, { adapter, host, executeWebFetchTool }), registerRenderers],
    tools: [tool],
  });
  return { proc, adapter, executeWebFetchTool };
}

it('delivers a failed web_fetch result to the model with its error flag', async () => {
  const box = await testSandbox();
  const model = createModelScript({ toolCall: tool, arguments: { url } }, { text: 'done' });
  const fetchAndExtract = async () => {
    throw new Error('fixture fetch failure');
  };
  const { host } = createTestHost();
  const proc = await testSession(box, model, {
    tools: [tool],
    extensions: [(pi) => init(pi, { fetchAndExtract, host })],
  });
  await proc.prompt('fetch');
  expect(proc.toolResults()[0]).toMatchObject({
    toolName: tool,
    isError: true,
    result: { details: { domain: 'web-fetch', kind: 'fetch-failed', url } },
  });
  expect(model.requests[1]?.messages.find(({ role }) => role === 'toolResult')).toMatchObject({ isError: true });
});

it('offers only the Markdown section filter', async () => {
  const { proc } = await open([], { text: 'done' });
  const parameters = proc.session.getToolDefinition(tool)?.parameters;

  expect(JSON.stringify(parameters)).not.toContain('css_selector');
  expect(JSON.stringify(parameters)).toContain('markdown_section');
});

const filters: readonly JsonObject[] = [{ type: WebFetchFilterType.MarkdownSection, heading: 'Usage', level: 2 }];
it.each(filters)('passes the $type filter from Pi to the operation with the turn signal', async (filter) => {
  const { proc, adapter, executeWebFetchTool } = await open(
    [],
    { toolCall: tool, arguments: { url, filter } },
    { text: 'done' },
  );
  await proc.prompt('fetch');

  expect(executeWebFetchTool).toHaveBeenCalledExactlyOnceWith(
    adapter,
    { url, filter },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(proc.toolResults()[0]).toMatchObject({ toolName: tool, isError: false, result: toolResult });
});

it.each([
  { ids: [], keys: ['url', 'followLinks', 'filter'] },
  { ids: ['lightpanda'], keys: ['url', 'followLinks', 'filter', 'render'] },
  { ids: ['obscura', 'lightpanda'], keys: ['url', 'followLinks', 'filter', 'renderer'] },
])('offers the schema for the registered renderers: $ids', async ({ ids, keys }) => {
  const { proc } = await open(ids.map(fixture), { text: 'done' }, { text: 'done again' });
  const definition = () => proc.session.getToolDefinition(tool);
  const properties = () => {
    const parameters = definition()?.parameters;
    if (!isRecord(parameters) || !isRecord(parameters.properties)) throw new Error('Expected an object schema');
    return parameters.properties;
  };
  expect(definition()?.promptSnippet).toBeDefined();
  expect(Object.keys(properties())).toEqual(['url', 'followLinks', 'filter']);
  await proc.prompt('settle renderers');
  expect(Object.keys(properties())).toEqual(keys);
  if (ids.length > 1)
    expect(properties().renderer).toMatchObject({ enum: ['none', 'lightpanda', 'obscura'], default: 'none' });
  await proc.command('late-renderer');
  await proc.prompt('after a late registration');
  expect(Object.keys(properties())).toEqual(keys);
});

it('passes one adapter per renderer in id order and invokes the selected renderer', async () => {
  const obscura = fixture('obscura');
  const lightpanda = fixture('lightpanda');
  const { proc, executeWebFetchTool } = await open(
    [obscura, lightpanda],
    { toolCall: tool, arguments: { url, renderer: 'obscura' } },
    { text: 'done' },
  );
  await proc.prompt('render');
  const renderAdapters = executeWebFetchTool.mock.calls[0]?.[2].renderAdapters;
  expect([...(renderAdapters?.keys() ?? [])]).toEqual(['lightpanda', 'obscura']);
  const selected = renderAdapters?.get('obscura');
  expect(selected).toBeInstanceOf(RendererFetchAdapter);
  expect(await selected?.fetch(url)).toMatchObject({ url, statusCode: 200 });
  expect(obscura.render).toHaveBeenCalledOnce();
  expect(lightpanda.render).not.toHaveBeenCalled();
});
