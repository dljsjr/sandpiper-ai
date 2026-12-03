import type { Message } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { beforeEach, expect, it, onTestFinished } from 'vitest';
import {
  createModelScript,
  createSandbox,
  type ModelScript,
  type ProcessOptions,
  type Sandbox,
  startProcess,
} from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createTurnControlExtension } from './neutral-capability-extension.js';
import { registerStartupPromptHooks } from './startup-hooks.js';

const WAKE = { customType: 'test:wake', content: 'Background process finished' };
const SANDPIPER_PROMPT_START = '<system_prompt>';
const MCP_SERVERS = '- mcp__linear (codemode): Linear issue tracker';
const dropWriteTool: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: 'drop_write',
    label: 'Drop write',
    description: 'Removes the write tool from the active tools.',
    parameters: Type.Object({}),
    async execute() {
      pi.setActiveTools(pi.getActiveTools().filter((name) => name !== 'write'));
      return { content: [{ type: 'text', text: 'write removed' }], details: undefined };
    },
  });
};
const mcpServersSection: ExtensionFactory = (pi) => {
  pi.on('before_agent_start', (event) => {
    event.systemPromptOptions.sections.mcp_servers = MCP_SERVERS;
  });
};
const hiddenTool: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: 'hidden_helper',
    label: 'Hidden helper',
    description: 'Reachable only through the orchestrator.',
    promptSnippet: 'HIDDEN-HELPER-SNIPPET',
    promptGuidelines: ['HIDDEN-HELPER-GUIDELINE'],
    parameters: Type.Object({}),
    async execute() {
      return { content: [], details: undefined };
    },
  });
  pi.registerTool({
    name: 'orchestrator',
    label: 'Orchestrator',
    description: 'Calls the hidden helper.',
    prepareLoadout: () => ({ hiddenDeclarations: ['hidden_helper'] }),
    parameters: Type.Object({}),
    async execute() {
      return { content: [], details: undefined };
    },
  });
  pi.on('session_start', () => {
    pi.setActiveTools([...pi.getActiveTools(), 'hidden_helper', 'orchestrator']);
  });
};

let box: Sandbox;
beforeEach(async () => {
  const sandbox = await createSandbox();
  onTestFinished(() => sandbox.dispose());
  box = sandbox;
});

async function start(model: ModelScript, options: ProcessOptions = {}) {
  const proc = await startProcess(box, model, {
    ...options,
    extensions: [
      (pi) =>
        registerStartupPromptHooks(pi, {
          agentDir: box.agentDir,
          promptChangeDiffDir: undefined,
          reporter: { report: () => {} },
          host: createTestHost().host,
        }),
      ...(options.extensions ?? []),
    ],
  });
  onTestFinished(() => proc.dispose());
  return proc;
}

function expectSandpiperRequests(model: ModelScript, count: number) {
  expect(model.requests).toHaveLength(count);
  for (const { systemPrompt } of model.requests) {
    expect(systemPrompt.startsWith(SANDPIPER_PROMPT_START)).toBe(true);
  }
}

it('sends the Sandpiper preamble and Pi tool sections on a user run', async () => {
  const model = createModelScript({ text: 'ok' }, { text: 'next' });
  const proc = await start(model, { extensions: [createTurnControlExtension(), hiddenTool] });

  await proc.prompt('hello');

  proc.session.setActiveToolsByName(proc.session.getActiveToolNames().filter((tool) => tool !== 'write'));
  await proc.prompt('next');

  expectSandpiperRequests(model, 2);
  const system = model.requests[0]?.messages.find((message) => message.role === 'system');
  expect(system?.sections?.tools).toContain('- done: Silently finish the current turn');
  expect(system?.sections?.rules).toContain(
    '- Do not use done for normal user requests, errors, uncertainty, or when follow-up work remains.',
  );
  expect(system?.sections?.preamble).not.toContain('<tools>');
  expect(system?.sections?.preamble).not.toContain('Guidelines:');
  const effective = model.requests[0]?.systemPrompt;
  expect(effective).not.toContain('HIDDEN-HELPER-SNIPPET');
  expect(effective).not.toContain('HIDDEN-HELPER-GUIDELINE');
  expect(effective).toContain('- write:');
  expect(model.requests[1]?.systemPrompt).not.toContain('- write:');
});

it('keeps the Sandpiper preamble and extension sections through an extension-started run', async () => {
  const model = createModelScript({ text: 'ok' }, { toolCall: 'drop_write' }, { text: 'done' });
  const proc = await start(model, { extensions: [dropWriteTool, mcpServersSection] });
  await proc.prompt('hello');

  await proc.trigger(WAKE);

  expectSandpiperRequests(model, 3);
  const [, before, after] = model.requests;
  expect(proc.session.state.systemPrompt).toBe(after?.systemPrompt);
  for (const request of [before, after]) {
    expect(request?.systemPrompt).toContain(`<mcp_servers>\n${MCP_SERVERS}\n</mcp_servers>`);
  }
  expect(before?.toolNames).toContain('write');
  expect(after?.toolNames).not.toContain('write');
  expect(before?.systemPrompt).toContain('- write:');
  expect(after?.systemPrompt).not.toContain('- write:');
});

it('sends the Sandpiper preamble after resuming, even if an extension starts the first run', async () => {
  const model = createModelScript({ text: 'seed' }, { text: 'synthetic' }, { text: 'user turn' });
  const seed = await start(model, { session: 'new-file' });
  await seed.prompt('hello');
  const file = seed.sessionFile();
  if (!file) throw new Error('The seed session was not saved');
  await seed.dispose();

  const resumed = await start(model, { session: { open: file } });
  await resumed.trigger(WAKE);
  await resumed.prompt('after resume');

  expectSandpiperRequests(model, 3);
});

it('sends the Sandpiper preamble on a fresh session whose first run an extension starts', async () => {
  const model = createModelScript({ toolCall: 'drop_write' }, { text: 'done' });
  const proc = await start(model, { extensions: [dropWriteTool] });

  await proc.trigger(WAKE);

  expectSandpiperRequests(model, 2);
});

it('records the Sandpiper preamble in the effective prompt that /export reads', async () => {
  const model = createModelScript({ text: 'ok' });
  const proc = await start(model);

  await proc.prompt('hello');

  expectSandpiperRequests(model, 1);
  expect(proc.session.state.systemPrompt).toBe(model.requests[0]?.systemPrompt);
});

it('extends each request byte for byte across user and extension-started runs', async () => {
  const noop: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: 'noop',
      label: 'No-op',
      description: 'Does nothing.',
      parameters: Type.Object({}),
      async execute() {
        return { content: [], details: undefined };
      },
    });
  };
  const model = createModelScript(
    { text: 'ok' },
    { toolCall: 'noop' },
    { text: 'synthetic reply' },
    { text: 'next reply' },
  );
  const proc = await start(model, { extensions: [noop] });
  await proc.prompt('hello');
  await proc.trigger(WAKE);
  await proc.prompt('next');

  expectSandpiperRequests(model, 4);
  let previous: readonly Message[] = [];
  for (const { messages } of model.requests) {
    expect(JSON.stringify(messages.slice(0, previous.length))).toBe(JSON.stringify(previous));
    expect(messages.filter((message) => message.role === 'system')).toHaveLength(1);
    previous = messages;
  }
});
