import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  createModelScript,
  createSandbox,
  type ModelScript,
  startProcess,
} from '../../devtools/testing/session-harness.js';
import { createTestReporter } from '../../devtools/testing/test-reporter.js';
import { planDeferredTools, registerDeferredToolHooks } from './deferred-tools.js';

function tool(name: string, overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    async execute() {
      return { content: [], details: {} };
    },
    ...overrides,
  };
}

function info({ name, exposure = 'direct', reachesTools }: ToolDefinition) {
  return { name, exposure, reachesTools };
}

const toolSearch = tool('tool_search', { exposure: 'model-only', defaultActive: false, reachesTools: () => 'all' });
const webFetch = tool('web_fetch', { exposure: 'deferred' });
const listPeers = tool('list_peers', { exposure: 'deferred' });
const mcpServerTool = tool('mcp__linear__issues', { exposure: 'deferred', namespace: { name: 'mcp__linear' } });
const mcpResourceTool = tool('list_mcp_resources', { exposure: 'deferred' });

async function startWithTools(model: ModelScript, tools: readonly ToolDefinition[]) {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const { reporter, outcomes } = createTestReporter();
  const proc = await startProcess(box, model, {
    mode: 'print',
    extensions: [
      (pi) => {
        for (const definition of tools) pi.registerTool(definition);
      },
      (pi) => registerDeferredToolHooks(pi, reporter),
    ],
    resources: { systemPrompt: 'Fixture prompt' },
    settings: { defaultTools: ['read'] },
  });
  onTestFinished(() => proc.dispose());
  return { proc, outcomes };
}

describe('deferred tool policy', () => {
  it('sorts deferred tools other than MCP server and resource tools', () => {
    const tools = [
      webFetch,
      tool('read'),
      mcpServerTool,
      mcpResourceTool,
      tool('read_mcp_resource', { exposure: 'deferred' }),
      tool('scripted', { exposure: 'codemode' }),
      toolSearch,
      tool('notes_search', { exposure: 'deferred', namespace: { name: 'notes' } }),
      listPeers,
    ].map(info);

    expect(planDeferredTools(tools, ['read']).deferred).toEqual(['list_peers', 'notes_search', 'web_fetch']);
  });

  it('does not request another activation when tool_search is already active', () => {
    const tools = [tool('read'), toolSearch, webFetch].map(info);

    expect(planDeferredTools(tools, ['read', 'tool_search'])).toEqual({ deferred: ['web_fetch'] });
  });

  it('leaves tool_search inactive when only MCP or non-deferred tools are registered', () => {
    const tools = [tool('read'), toolSearch, mcpServerTool, mcpResourceTool].map(info);

    expect(planDeferredTools(tools, ['read'])).toEqual({ deferred: [] });
  });

  it('reports unreachable tools instead of activating a tool_search that cannot reach them', () => {
    const unrelated = tool('tool_search', { exposure: 'model-only', defaultActive: false });
    const tools = [tool('read'), unrelated, webFetch, listPeers].map(info);

    expect(planDeferredTools(tools, ['read', 'list_peers'])).toEqual({
      deferred: ['list_peers', 'web_fetch'],
      action: { kind: 'warn', unreachable: ['web_fetch'] },
    });
  });

  it('does not warn when every deferred tool is already active', () => {
    expect(planDeferredTools([info(webFetch)], ['web_fetch'])).toEqual({ deferred: ['web_fetch'] });
  });
});

describe('deferred tool wiring', () => {
  it('activates tool_search at session start and before each run, advertising the deferred tools in the prompt', async () => {
    const model = createModelScript({ text: 'first' }, { text: 'second' });
    const { proc, outcomes } = await startWithTools(model, [
      toolSearch,
      webFetch,
      listPeers,
      mcpServerTool,
      mcpResourceTool,
    ]);
    expect(outcomes).toEqual([]);

    expect(proc.session.getActiveToolNames()).toEqual(['read', 'tool_search']);
    for (const text of ['First request', 'Second request']) {
      proc.session.setActiveToolsByName(['read']);
      await proc.prompt(text);
    }

    expect(model.requests).toHaveLength(2);
    for (const request of model.requests) {
      expect(request.toolNames).toEqual(['read', 'tool_search']);
      const block = request.systemPrompt.match(/<deferred_tools>\n([\s\S]*?)\n<\/deferred_tools>/)?.[1];
      expect(block?.split('\n').filter((line) => line.startsWith('  - '))).toEqual(['  - list_peers', '  - web_fetch']);
    }
  });

  it('deduplicates warnings within a session and warns in a fresh session', async () => {
    const model = createModelScript({ text: 'first' }, { text: 'second' });
    const { proc, outcomes } = await startWithTools(model, [webFetch]);
    const warning = { domain: 'deferred-tools', kind: 'unreachable', level: 'warning', tools: ['web_fetch'] };

    expect(outcomes).toEqual([warning]);
    await proc.prompt('First request');
    await proc.prompt('Second request');
    expect(outcomes).toEqual([warning]);

    await proc.newSession();

    expect(outcomes).toEqual([warning, warning]);
  });
});
