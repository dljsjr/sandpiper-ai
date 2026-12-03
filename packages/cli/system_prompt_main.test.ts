import { expect, it, vi } from 'vitest';
import { createTestTattlerTransport } from '../../devtools/testing/tattler-transport.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createOnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { parseDiagnosticOutput } from './prompt_editor/diagnostic.js';
import { main, type SystemPromptDeps } from './system_prompt_main.js';

const result = {
  prompt: 'fixture prompt',
  warnings: [],
  sources: { appendSystemPrompts: [], contextFiles: [] },
  editableSpans: [],
  blocks: [],
  format: 'text' as const,
};

function invocation(args: string[], env: NodeJS.ProcessEnv = {}) {
  const { host } = createTestHost({
    argv: ['bun', 'sandpiper-system-prompt', ...args],
    env: { SANDPIPER_STANDALONE_PACKAGE_DIR: '/sandbox/product', ...env },
  });
  return {
    host,
    output: { writeStdout: vi.fn(async (_text: string) => {}), writeStderr: vi.fn<(text: string) => void>() },
    startDir: '/sandbox/product/dist',
    resolvePiMetadata: () => ({ packageDir: '/sandbox/pi', version: '1.2.3' }),
    loadPi: vi.fn(async () => ({ getAgentDir: () => '/sandbox/agent' })),
    onePassword: createOnePasswordStartup(host),
    tattlerTransport: createTestTattlerTransport().transport,
    resolveTattlerRuntimeDir: vi.fn(async () => undefined),
    renderSystemPrompt: vi.fn<SystemPromptDeps['renderSystemPrompt']>().mockResolvedValue(result),
    runPromptEditor: vi.fn<SystemPromptDeps['runPromptEditor']>(async () => {}),
  } satisfies SystemPromptDeps;
}

it('prints the diagnostic help without loading Pi or rendering a prompt', async () => {
  const deps = invocation(['--help']);

  expect(await main(deps)).toBe(0);

  expect(deps.output.writeStdout).toHaveBeenCalledOnce();
  expect(deps.loadPi).not.toHaveBeenCalled();
  expect(deps.renderSystemPrompt).not.toHaveBeenCalled();
});

it('passes the editor flags and launch paths to the editor without rendering in this process', async () => {
  const args = ['--edit', '--edit-title', 'Fixture', '--identity', 'fixture'];
  const deps = invocation(args);

  expect(await main(deps)).toBe(0);

  expect(deps.runPromptEditor).toHaveBeenCalledExactlyOnceWith({
    args,
    cwd: '/sandbox/project',
    agentDir: '/sandbox/agent',
  });
  expect(deps.renderSystemPrompt).not.toHaveBeenCalled();
});

it('writes labeled blocks in order and follows them with the full prompt', async () => {
  const deps = invocation(['--blocks']);
  deps.renderSystemPrompt.mockResolvedValue({
    ...result,
    format: 'blocks',
    blocks: [
      { key: 'identity', text: 'Identity text' },
      { key: 'environment', text: 'Environment text' },
    ],
  });

  expect(await main(deps)).toBe(0);

  expect(deps.output.writeStdout).toHaveBeenCalledExactlyOnceWith(
    [
      '-------- begin identity ---------',
      'Identity text',
      '--------  end identity  ---------',
      '',
      '-------- begin environment ---------',
      'Environment text',
      '--------  end environment  ---------',
      '',
      '',
      '',
      'fixture prompt',
    ].join('\n'),
  );
});

it('writes the JSON payload without the internal block list', async () => {
  const deps = invocation(['--json']);
  deps.renderSystemPrompt.mockResolvedValue({
    ...result,
    format: 'json',
    blocks: [{ key: 'identity', text: 'Internal block' }],
  });

  expect(await main(deps)).toBe(0);

  expect(deps.output.writeStdout).toHaveBeenCalledOnce();
  const payload = deps.output.writeStdout.mock.calls[0]![0];
  expect(JSON.parse(payload)).toEqual({
    prompt: result.prompt,
    warnings: result.warnings,
    sources: result.sources,
    editableSpans: result.editableSpans,
    json: true,
  });
});

it('lets the prompt editor deduplicate mirrored renderer warnings', async () => {
  const deps = invocation(['--json']);
  const warning = 'fixture warning';
  deps.renderSystemPrompt.mockResolvedValue({ ...result, format: 'json', warnings: [warning] });

  expect(await main(deps)).toBe(0);

  expect(deps.output.writeStderr).toHaveBeenCalledOnce();
  const [json] = deps.output.writeStdout.mock.calls[0]!;
  const [mirrored] = deps.output.writeStderr.mock.calls[0]!;
  expect(parseDiagnosticOutput(json, mirrored).warnings).toEqual([warning]);
});

it('forces offline mode and cleans inherited secrets before it loads Pi and renders', async () => {
  const deps = invocation(['--identity', 'fixture'], {
    SANDPIPER_OFFLINE: '0',
    PARENT_ONLY_KEY: 'inherited',
    SANDPIPER_ONEPASSWORD_EXPORTS: 'PARENT_ONLY_KEY',
  });
  const environments: NodeJS.ProcessEnv[] = [];
  deps.loadPi.mockImplementation(async () => {
    environments.push({ ...deps.host.env });
    return { getAgentDir: () => '/sandbox/agent' };
  });

  expect(await main(deps)).toBe(0);

  expect(environments).toEqual([
    expect.objectContaining({
      PI_OFFLINE: '1',
      SANDPIPER_OFFLINE: '1',
      PI_PACKAGE_DIR: '/sandbox/product',
      PI_CODING_AGENT_PACKAGE: '/sandbox/pi',
      PI_CODING_AGENT_VERSION: '1.2.3',
    }),
  ]);
  expect(environments[0]).not.toHaveProperty('PARENT_ONLY_KEY');
  expect(deps.renderSystemPrompt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      agentDir: '/sandbox/agent',
      args: ['--identity', 'fixture'],
      onePassword: deps.onePassword,
    }),
  );
  expect(deps.output.writeStdout).toHaveBeenCalledExactlyOnceWith(result.prompt);
});
