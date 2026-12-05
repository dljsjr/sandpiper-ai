import { createToolSearchExtension } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { createModelScript, type Sandbox } from '../../devtools/testing/session-harness.js';
import { createTestTattlerTransport } from '../../devtools/testing/tattler-transport.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { createOnePasswordStartup } from '../../extensions/onepassword/startup.js';
import type { executeWebFetchTool } from '../../extensions/web-fetch/src/tool-operation.js';
import type { executeWebSearchTool } from '../../extensions/web-search/src/tool-operation.js';
import type { StartupPromptDependencies } from '../core/src/startup-prompt.js';
import {
  createNeutralCapabilityExtensionFactories,
  createSandpiperExtensionFactories,
  type SandpiperExtensionDeps,
} from './sandpiper_resources.js';

function options(box: Sandbox): SandpiperExtensionDeps {
  const { host } = createTestHost({ cwd: box.cwd, tmpDir: box.root, homeDir: box.root });
  return {
    host,
    agentDir: box.agentDir,
    onePassword: createOnePasswordStartup(host),
    tattlerRuntimeDir: box.runtimeDir,
    tattlerTransport: createTestTattlerTransport().transport,
    promptChangeDiffDir: undefined,
    reporter: { report: () => {} },
  };
}

it('orders secret provider registration before other neutral extensions', async () => {
  const factories = createNeutralCapabilityExtensionFactories(options(await testSandbox()));
  expect(factories[0]).toMatchObject({ name: 'onepassword' });
});

it.each([true, false])('loads neutral tools with their intended exposure (diagnostic: %s)', async (diagnostic) => {
  const box = await testSandbox();
  const proc = await testSession(box, createModelScript(), {
    extensions: createNeutralCapabilityExtensionFactories({ ...options(box), diagnostic }),
  });
  const definition = (name: string) => proc.session.getToolDefinition(name);
  for (const name of [
    'web_fetch',
    'web_search',
    'tattler_receive',
    'stop_background_process',
    'start_monitor',
    'list_monitors',
    'stop_monitor',
  ])
    expect(definition(name)?.exposure).toBe('deferred');
  for (const name of ['skill', 'done', 'start_background_process', 'check_background_process', 'set_reminder']) {
    expect(definition(name)).toBeDefined();
    expect(definition(name)?.exposure).not.toBe('deferred');
  }
  expect(definition('send_chorus_reply')).toBeUndefined();
  expect(proc.session.extensionRunner.getCommand('chorus')).toBeUndefined();
  expect(proc.session.extensionRunner.getFlags().has('identity')).toBe(false);
});

it('offers set_reminder directly and loads management tools through tool_search', async () => {
  const box = await testSandbox();
  const model = createModelScript(
    { toolCall: 'tool_search', arguments: { query: 'list_monitors stop_monitor' } },
    { toolCall: 'list_monitors' },
    { text: 'done' },
  );
  const proc = await testSession(box, model, {
    extensions: [...createSandpiperExtensionFactories(options(box)), createToolSearchExtension()],
  });

  await proc.prompt('Find the reminder management tools.');

  const [initial, loaded] = model.requests;
  expect(initial?.toolNames).toContain('set_reminder');
  expect(initial?.toolNames).not.toContain('start_monitor');
  expect(initial?.toolNames).not.toContain('list_monitors');
  expect(initial?.toolNames).not.toContain('stop_monitor');
  expect(loaded?.toolNames).toContain('list_monitors');
  expect(loaded?.toolNames).toContain('stop_monitor');
  expect(proc.toolResults().at(-1)).toMatchObject({
    toolName: 'list_monitors',
    isError: false,
    result: { details: { domain: 'monitor', kind: 'listed', monitors: [] } },
  });
});

it('installs the clock in the normal capability bundle', async () => {
  const box = await testSandbox();
  const model = createModelScript({ text: 'first' }, { text: 'second' });
  const proc = await testSession(box, model, { extensions: createNeutralCapabilityExtensionFactories(options(box)) });
  await proc.prompt('first');
  await proc.prompt('second');
  expect(
    proc.entries().filter((entry) => entry.type === 'custom' && entry.customType === 'sandpiper:clock-run'),
  ).toHaveLength(2);
});

it.each([true, false])('classifies all bundled flags as persisted or diagnostic-only (%s)', async (diagnostic) => {
  const box = await testSandbox();
  const commandName = '__sandpiper-system-prompt';
  const onPrompt = vi.fn();
  const proc = await testSession(box, createModelScript(), {
    extensions: createSandpiperExtensionFactories({
      ...options(box),
      systemPromptDiagnostic: diagnostic ? { commandName, onPrompt } : undefined,
    }),
  });
  const persistedFlags = ['github-identity', 'identity', 'tattler-id'];
  const diagnosticOnly = ['blocks', 'json'];
  expect([...proc.session.extensionRunner.getFlags().keys()].sort()).toEqual(
    diagnostic ? [...persistedFlags, ...diagnosticOnly].sort() : persistedFlags,
  );
  expect(Boolean(proc.session.extensionRunner.getCommand(commandName))).toBe(diagnostic);
  if (diagnostic) {
    await proc.command(commandName);
    expect(onPrompt).toHaveBeenCalledOnce();
  }
});

it('passes the startup prompt and web operations from the composition root to the running tools', async () => {
  const box = await testSandbox();
  const buildSystemPrompt = vi.fn<NonNullable<StartupPromptDependencies['buildSystemPrompt']>>(() => ({
    text: 'fixture preamble',
    spans: [],
    blocks: [],
  }));
  const fetch = vi.fn<typeof executeWebFetchTool>(async (_adapter, input) => ({
    content: [],
    details: { url: input.url },
  }));
  const search = vi.fn<typeof executeWebSearchTool>(async (adapter, input) => ({
    content: [],
    details: { query: input.query, provider: adapter.name, resultCount: 0 },
  }));
  const model = createModelScript(
    { toolCall: 'web_fetch', arguments: { url: 'https://example.test/' } },
    { toolCall: 'web_search', arguments: { query: 'fixture' } },
    { text: 'done' },
  );
  const proc = await testSession(box, model, {
    tools: ['web_fetch', 'web_search'],
    extensions: createSandpiperExtensionFactories({
      ...options(box),
      startupPrompt: { buildSystemPrompt },
      webFetch: { executeWebFetchTool: fetch },
      webSearch: { executeWebSearchTool: search, adapter: { name: 'injected', search: async () => [] } },
    }),
  });
  await proc.prompt('run both tools');
  expect(buildSystemPrompt).toHaveBeenCalled();
  expect(model.requests[0]?.systemPrompt.startsWith('fixture preamble')).toBe(true);
  expect(fetch.mock.calls[0]?.[1]).toEqual({ url: 'https://example.test/' });
  expect(search.mock.calls[0]?.[0].name).toBe('injected');
  expect(proc.toolResults().map(({ isError }) => isError)).toEqual([false, false]);
});
