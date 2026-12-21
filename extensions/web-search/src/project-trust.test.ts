import { CONFIG_DIR_NAME } from '@earendil-works/pi-coding-agent';
import init from 'pi-web/web-search/index.js';
import type { executeWebSearchTool } from 'pi-web/web-search/tool-operation';
import { expect, it, vi } from 'vitest';
import { createModelScript } from '../../../devtools/testing/session-harness.js';
import { createTestHost } from '../../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../../devtools/testing/test-session.js';
import { webSearchProjectSettingsPath } from '../../../packages/cli/sandpiper_resources.js';

const tool = 'web_search';
const search = [{ toolCall: tool, arguments: { query: 'fixture' } }, { text: 'done' }] as const;

async function runSearch(settings: { trusted: boolean; env?: string; agent?: string; project?: string }) {
  const box = await testSandbox();
  const fake = createTestHost({ env: { BRAVE_API_KEY: settings.env } });
  for (const [where, value] of [
    [`project/${CONFIG_DIR_NAME}`, settings.project],
    ['agent', settings.agent],
  ] as const) {
    if (value !== undefined)
      box.write(`${where}/settings.json`, JSON.stringify({ 'web-search': { braveApiKey: value } }));
  }
  for (const source of ['environment', 'agent', 'project'])
    fake.command(`lookup ${source}`, [], { stdout: 'sample-key\n' });

  const model = createModelScript(...search);
  const execute = vi.fn<typeof executeWebSearchTool>(async (adapter, input) => ({
    content: [],
    details: { query: input.query, provider: adapter.name, resultCount: 0 },
  }));
  const proc = await testSession(box, model, {
    extensions: [
      (pi) =>
        init(pi, {
          agentDir: box.agentDir,
          host: fake.host,
          projectSettingsPath: webSearchProjectSettingsPath,
          executeWebSearchTool: execute,
        }),
    ],
    tools: [tool],
  });
  proc.runtime.services.settingsManager.setProjectTrusted(settings.trusted);
  await proc.prompt('search');
  return { fake, execute, proc, model, cwd: box.cwd };
}

it('never runs a shell command from untrusted project settings', async () => {
  const { fake, execute } = await runSearch({ trusted: false, project: '!lookup project' });
  expect(fake.commands).toEqual([]);
  expect(execute.mock.calls[0]?.[0].name).toBe('parallel');
});

it.each([
  { trusted: true, project: '!lookup project', source: 'project' },
  { trusted: false, project: '!lookup project', agent: '!lookup agent', source: 'agent' },
  {
    trusted: true,
    project: '!lookup project',
    agent: '!lookup agent',
    env: '!lookup environment',
    source: 'environment',
  },
])('runs only the selected $source lookup in the session cwd', async (settings) => {
  const { fake, execute, cwd } = await runSearch(settings);
  expect(fake.commands).toEqual([
    {
      command: `lookup ${settings.source}`,
      args: [],
      options: { shell: true, timeoutMs: 10_000, maxBuffer: 64 * 1024, cwd },
    },
  ]);
  expect(execute.mock.calls[0]?.[0].name).toBe('brave');
});

it('reselects on reload with the current project trust decision', async () => {
  const { proc, model, execute } = await runSearch({ trusted: true, project: 'literal-key' });
  await proc.reload();
  proc.runtime.services.settingsManager.setProjectTrusted(false);
  model.enqueue(...search);
  await proc.prompt('search after reload');
  expect(execute.mock.calls.map(([adapter]) => adapter.name)).toEqual(['brave', 'parallel']);
});
