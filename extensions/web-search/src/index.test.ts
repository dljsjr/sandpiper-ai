import init from 'pi-web/web-search/index';
import type { executeWebSearchTool } from 'pi-web/web-search/tool-operation';
import type { SearchAdapter } from 'pi-web/web-search/types';
import { expect, it, vi } from 'vitest';
import { createModelScript } from '../../../devtools/testing/session-harness.js';
import { createTestHost } from '../../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../../devtools/testing/test-session.js';

it('delivers a failed web_search result to the model with its error flag', async () => {
  const box = await testSandbox();
  const query = 'fixture query';
  const model = createModelScript({ toolCall: 'web_search', arguments: { query } }, { text: 'done' });
  const adapter: SearchAdapter = {
    name: 'fixture',
    search: async () => {
      throw new Error('fixture search failure');
    },
  };
  const { host } = createTestHost();
  const proc = await testSession(box, model, {
    tools: ['web_search'],
    extensions: [(pi) => init(pi, { adapter, agentDir: box.agentDir, host })],
  });
  await proc.prompt('search');
  expect(proc.toolResults()[0]).toMatchObject({
    toolName: 'web_search',
    isError: true,
    result: {
      details: {
        domain: 'web-search',
        kind: 'search-failed',
        level: 'error',
        query,
        provider: 'fixture',
        cause: 'fixture search failure',
      },
    },
  });
  expect(model.requests[1]?.messages.find(({ role }) => role === 'toolResult')).toMatchObject({ isError: true });
});

it.each([false, true])(
  'selects the adapter only on first use unless one is injected (injected: %s)',
  async (injected) => {
    const adapter: SearchAdapter = { name: 'fixture', search: async () => [] };
    const selectAdapter = vi.fn(async () => adapter);
    const execute = vi.fn<typeof executeWebSearchTool>(async (_adapter, input) => ({
      content: [],
      details: {
        query: input.query,
        provider: 'fixture',
        resultCount: 0,
      },
    }));
    const box = await testSandbox();
    const { host } = createTestHost();
    const model = createModelScript(
      { toolCall: 'web_search', arguments: { query: 'first' } },
      { toolCall: 'web_search', arguments: { query: 'second', count: 2 } },
      { text: 'done' },
    );
    const proc = await testSession(box, model, {
      extensions: [
        (pi) =>
          init(pi, {
            agentDir: box.agentDir,
            host,
            adapter: injected ? adapter : undefined,
            selectAdapter,
            executeWebSearchTool: execute,
          }),
      ],
      tools: ['web_search'],
    });
    proc.runtime.services.settingsManager.setProjectTrusted(true);
    expect(selectAdapter).not.toHaveBeenCalled();
    await proc.prompt('search twice');

    if (injected) expect(selectAdapter).not.toHaveBeenCalled();
    else
      expect(selectAdapter).toHaveBeenCalledExactlyOnceWith({
        cwd: box.cwd,
        agentDir: box.agentDir,
        projectTrusted: true,
      });
    expect(execute.mock.calls).toEqual([
      [adapter, { query: 'first', count: undefined }],
      [adapter, { query: 'second', count: 2 }],
    ]);
    expect(proc.toolResults().map(({ toolName, isError }) => ({ toolName, isError }))).toEqual([
      { toolName: 'web_search', isError: false },
      { toolName: 'web_search', isError: false },
    ]);
  },
);
