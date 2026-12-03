import { createToolSearchExtension, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createModelScript,
  createSandbox,
  type ModelScript,
  type ProcessOptions,
  type RecordedRequest,
  type Sandbox,
  startProcess,
} from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
// Pi does not export the prompt builder; this is the installed module that Sandpiper's local patch changes.
import {
  type BuildSystemPromptOptions,
  buildSystemPromptSections,
} from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import webFetchExtension from '../web-fetch/src/index.js';
import { type RenderRequest, WEB_FETCH_RENDERER_CHANNEL } from '../web-fetch/src/render.js';
import { createRendererExtension } from '../web-fetch/src/renderer-extensions.js';
import { registerDeferredToolHooks } from './deferred-tools.js';
import { registerStartupPromptHooks } from './startup-hooks.js';

const DEFERRED_INSTRUCTIONS =
  'These tools are not loaded yet. Load one with `tool_search`, searching for its name. It can be called from your next call.';

const snippets = {
  read: 'Read file contents',
  tool_search: 'Search for tools that are not loaded yet and load the matches',
  web_fetch: 'Fetch a web page and return clean markdown content',
  web_search: 'Search the web',
};

function toolsSection(options: Partial<BuildSystemPromptOptions>): string | undefined {
  return buildSystemPromptSections({
    cwd: '/repo',
    customPrompt: 'Sandpiper preamble',
    toolSnippets: snippets,
    ...options,
  }).tools;
}

describe('deferred tools in the patched tools section', () => {
  it('lists deferred tools that are not loaded between the tool list and the closing line', () => {
    const tools = toolsSection({
      selectedTools: ['read', 'tool_search'],
      deferredTools: ['web_fetch', 'web_search'],
    });

    expect(tools).toBe(
      [
        '<tools>',
        '- read: Read file contents',
        '- tool_search: Search for tools that are not loaded yet and load the matches',
        '',
        '<deferred_tools>',
        `  <instructions>${DEFERRED_INSTRUCTIONS}</instructions>`,
        '  - web_fetch: Fetch a web page and return clean markdown content',
        '  - web_search: Search the web',
        '</deferred_tools>',
        '',
        'Additional tools may be available.',
        '</tools>',
      ].join('\n'),
    );
  });

  it('omits deferred tools that are already loaded', () => {
    const tools = toolsSection({
      selectedTools: ['read', 'tool_search', 'web_fetch'],
      deferredTools: ['web_fetch', 'web_search'],
    });

    expect(tools).toContain('- web_fetch: Fetch a web page and return clean markdown content\n\n<deferred_tools>');
    expect(tools).toContain(`</instructions>\n  - web_search: Search the web\n</deferred_tools>`);
  });

  it('leaves the block out when tool_search is not declared', () => {
    const withoutToolSearch = toolsSection({ selectedTools: ['read'], deferredTools: ['web_fetch'] });
    const hiddenToolSearch = toolsSection({
      selectedTools: ['read', 'tool_search'],
      hiddenTools: ['tool_search'],
      deferredTools: ['web_fetch'],
    });

    expect(withoutToolSearch).toBe(
      '<tools>\n- read: Read file contents\n\nAdditional tools may be available.\n</tools>',
    );
    expect(hiddenToolSearch).toBe(withoutToolSearch);
  });

  it('leaves the block out when every deferred tool is loaded', () => {
    const expected =
      '<tools>\n- read: Read file contents\n' +
      '- tool_search: Search for tools that are not loaded yet and load the matches\n' +
      '- web_fetch: Fetch a web page and return clean markdown content\n\nAdditional tools may be available.\n</tools>';

    expect(toolsSection({ selectedTools: ['read', 'tool_search', 'web_fetch'], deferredTools: ['web_fetch'] })).toBe(
      expected,
    );
    expect(toolsSection({ selectedTools: ['read', 'tool_search', 'web_fetch'] })).toBe(expected);
  });

  it('lists a deferred tool without a snippet by its name alone', () => {
    const tools = toolsSection({ selectedTools: ['tool_search'], deferredTools: ['bare_tool'] });

    expect(tools).toContain('</instructions>\n  - bare_tool\n</deferred_tools>');
  });
});

const deferredProbeExtension: ExtensionFactory = (pi) => {
  for (const [name, snippet] of [
    ['deferred_probe', 'Report the probe state'],
    ['idle_helper', 'Wait for nothing'],
  ] as const) {
    pi.registerTool({
      name,
      label: name,
      description: `${snippet}.`,
      promptSnippet: snippet,
      exposure: 'deferred',
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: 'text', text: snippet }], details: undefined };
      },
    });
  }
};

const sandpiperExtensions: readonly ExtensionFactory[] = [
  (pi) =>
    registerStartupPromptHooks(pi, {
      agentDir: box.agentDir,
      promptChangeDiffDir: undefined,
      host: createTestHost().host,
      reporter: { report: () => {} },
    }),
  (pi) => registerDeferredToolHooks(pi, { report: () => {} }),
  createToolSearchExtension(),
  deferredProbeExtension,
];

let box: Sandbox;

async function startSession(model: ModelScript, options: ProcessOptions = {}) {
  const proc = await startProcess(box, model, { extensions: sandpiperExtensions, ...options });
  onTestFinished(() => proc.dispose());
  return proc;
}

function section(request: RecordedRequest | undefined, name: string): string {
  const systemPrompt = request?.systemPrompt ?? '';
  const start = systemPrompt.indexOf(`<${name}>`);
  const end = systemPrompt.indexOf(`</${name}>`, start);
  return start === -1 || end === -1 ? '' : systemPrompt.slice(start, end);
}

// One renderer, so web_fetch registers again on the first run with a `render` switch.
const fixtureRendererExtension = createRendererExtension(
  () => ({
    id: 'fixture',
    render: async () => ({ html: '<html><body>fixture</body></html>' }),
  }),
  {},
);

describe('loading a deferred tool in a session', () => {
  beforeEach(async () => {
    const sandbox = await createSandbox();
    onTestFinished(() => sandbox.dispose());
    box = sandbox;
  });

  it('moves a tool that tool_search loads from the deferred block to the declared tools', async () => {
    const model = createModelScript(
      { toolCall: 'tool_search', arguments: { query: 'deferred_probe' } },
      { text: 'ok' },
    );
    const proc = await startSession(model);

    await proc.prompt('hello');

    const [first, second] = model.requests;
    expect(first?.toolNames).toContain('tool_search');
    expect(first?.toolNames).not.toContain('deferred_probe');
    expect(section(first, 'deferred_tools')).toContain('  - deferred_probe: Report the probe state');
    expect(section(first, 'deferred_tools')).toContain('  - idle_helper: Wait for nothing');

    expect(second?.toolNames).toContain('deferred_probe');
    expect(second?.toolNames).not.toContain('idle_helper');
    expect(section(second, 'tools')).toContain('\n- deferred_probe: Report the probe state\n');
    expect(section(second, 'deferred_tools')).not.toContain('deferred_probe');
    expect(section(second, 'deferred_tools')).toContain('  - idle_helper: Wait for nothing');
  });

  it('exposes the final renderer choices when web_fetch loads and keeps them stable across turns', async () => {
    const url = 'https://example.invalid/app';
    const fixture = createTestHost();
    fixture.route('https://example.invalid/llms.txt', () => new Response(null, { status: 404 }));
    const renderPage = async (_request: RenderRequest) => ({
      html: '<html><body><article><h1>Fixture page</h1><p>Rendered article content.</p></article></body></html>',
    });
    const render = vi.fn(renderPage);
    const other = vi.fn(renderPage);
    const webFetch: ExtensionFactory = (pi) => webFetchExtension(pi, { host: fixture.host });
    const registerRenderers: ExtensionFactory = (pi) => {
      pi.on('resources_discover', () => {
        pi.events.emit(WEB_FETCH_RENDERER_CHANNEL, { id: 'fixture-a', render: other });
        pi.events.emit(WEB_FETCH_RENDERER_CHANNEL, { id: 'fixture-b', render });
      });
    };
    const model = createModelScript(
      { toolCall: 'tool_search', arguments: { query: 'web_fetch' } },
      { toolCall: 'web_fetch', arguments: { url, renderer: 'fixture-b' } },
      { text: 'first turn done' },
      { text: 'second turn done' },
    );
    const proc = await startSession(model, { extensions: [...sandpiperExtensions, webFetch, registerRenderers] });

    await proc.prompt('Render the page');
    await proc.prompt('Another turn');

    expect(render).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url }), expect.any(Object));
    expect(other).not.toHaveBeenCalled();
    expect(proc.toolResults()).toContainEqual(expect.objectContaining({ toolName: 'web_fetch', isError: false }));
    expect(model.requests).toHaveLength(4);
    const systems = model.requests.map(({ messages }) => messages.filter((message) => message.role === 'system'));
    const [before, loaded, ...later] = systems;
    expect(before).toHaveLength(1);
    const [initial, delta] = loaded ?? [];
    expect(loaded).toHaveLength(2);
    expect([initial]).toEqual(before);
    const tool = delta?.toolsAdded?.find(({ name }) => name === 'web_fetch');
    expect(tool?.parameters).not.toHaveProperty('properties.render');
    expect(tool?.parameters).toHaveProperty('properties.renderer.enum', ['none', 'fixture-a', 'fixture-b']);
    for (const messages of later) expect(messages).toEqual(loaded);
  });

  it('keeps web_fetch loaded after resuming, when it registers again on the first run', async () => {
    const webFetch: ExtensionFactory = (pi) => webFetchExtension(pi, { host: createTestHost().host });
    const extensions = [...sandpiperExtensions, webFetch, fixtureRendererExtension];
    const model = createModelScript(
      { toolCall: 'tool_search', arguments: { query: 'web_fetch' } },
      { text: 'ok' },
      { text: 'after resume' },
    );
    const first = await startSession(model, { extensions, session: 'new-file' });
    await first.prompt('hello');
    expect(model.requests[1]?.toolNames).toContain('web_fetch');
    const file = first.sessionFile();
    if (!file) throw new Error('Expected the seed session to be saved');
    await first.dispose();

    const resumed = await startSession(model, { extensions, session: { open: file } });
    expect(resumed.session.getActiveToolNames()).toContain('web_fetch');
    // Registered at load without the renderer's switch, so far.
    expect(resumed.session.getToolDefinition('web_fetch')?.parameters).not.toHaveProperty('properties.render');

    await resumed.prompt('after resume');

    const request = model.requests[2];
    expect(resumed.session.getToolDefinition('web_fetch')?.parameters).toHaveProperty('properties.render');
    expect(resumed.session.getActiveToolNames()).toContain('web_fetch');
    expect(request?.toolNames).toContain('web_fetch');
    expect(section(request, 'tools')).toContain('\n- web_fetch: ');
    expect(section(request, 'deferred_tools')).not.toContain('web_fetch');
  });

  it('lists deferred tools under a user custom prompt', async () => {
    box.write('agent/SYSTEM.md', 'Custom user prompt.');
    const model = createModelScript({ text: 'ok' });
    const proc = await startSession(model);

    await proc.prompt('hello');

    const [request] = model.requests;
    expect(request?.systemPrompt.startsWith('Custom user prompt.')).toBe(true);
    expect(section(request, 'deferred_tools')).toContain('  - deferred_probe: Report the probe state');
  });
});
