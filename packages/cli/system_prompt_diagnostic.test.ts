import { mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ExtensionFactory, ProjectTrustStore } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createSandbox } from '../../devtools/testing/session-harness.js';
import { createTestTattlerTransport } from '../../devtools/testing/tattler-transport.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createOnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { createSandpiperExtensionFactories } from './sandpiper_resources.js';
import { findPackageRoot } from './standalone_bootstrap.js';
import { renderSystemPrompt, type SystemPromptDiagnosticResult } from './system_prompt_diagnostic.js';
import { main } from './system_prompt_main.js';

const startDir = dirname(fileURLToPath(import.meta.url));
const productDir = findPackageRoot(startDir, 'sandpiper-ai-cli');
const templateDir = join(realpathSync(productDir), 'packages', 'core', 'system-prompt');

async function diagnosticFixture() {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  return {
    box,
    async render(args: readonly string[], probe?: ExtensionFactory) {
      const { host } = createTestHost({
        argv: ['bun', 'sandpiper-system-prompt', ...args],
        cwd: box.cwd,
        homeDir: box.home,
        tmpDir: box.root,
      });
      const output = { writeStdout: vi.fn(async () => {}), writeStderr: vi.fn() };
      let result: SystemPromptDiagnosticResult | undefined;
      const code = await main({
        host,
        output,
        startDir,
        resolvePiMetadata: () => ({ packageDir: '/fixture/pi', version: '1.2.3' }),
        loadPi: async () => ({ getAgentDir: () => box.agentDir }),
        onePassword: createOnePasswordStartup(host),
        tattlerTransport: createTestTattlerTransport().transport,
        resolveTattlerRuntimeDir: async () => box.runtimeDir,
        runPromptEditor: async () => {
          throw new Error('Unexpected prompt editor call');
        },
        async renderSystemPrompt(options) {
          result = await renderSystemPrompt(options, (deps) => [
            ...createSandpiperExtensionFactories(deps),
            ...(probe === undefined ? [] : [{ name: 'diagnostic-probe', factory: probe }]),
          ]);
          return result;
        },
      });
      return { code, result, output };
    },
  };
}

async function render(
  args: readonly string[],
  fixture: Awaited<ReturnType<typeof diagnosticFixture>>,
  probe?: ExtensionFactory,
) {
  const attempt = await fixture.render(args, probe);
  expect(attempt.code).toBe(0);
  if (attempt.result === undefined) throw new Error('No diagnostic result');
  expect(attempt.result.warnings).toEqual([]);
  return attempt.result;
}

it('rejects an identity file that cannot be opened without emitting a partial prompt', async () => {
  const fixture = await diagnosticFixture();
  const path = join(fixture.box.root, 'identity-loop.md');
  symlinkSync(path, path);

  const { code, result, output } = await fixture.render(['--json', '--identity', path]);

  expect(code).toBe(1);
  expect(result).toBeUndefined();
  expect(output.writeStdout).not.toHaveBeenCalled();
  expect(output.writeStderr).toHaveBeenCalledOnce();
});

it('renders the full prompt without using stored credentials or making a remote model request', async () => {
  const fixture = await diagnosticFixture();
  const { box } = fixture;
  const credential = 'fixture-stored-secret';
  box.write('agent/auth.json', JSON.stringify({ 'diagnostic-probe': { type: 'api_key', key: credential } }));
  box.write(
    'agent/models.json',
    JSON.stringify({
      providers: {
        'diagnostic-probe': {
          api: 'openai-completions',
          baseUrl: 'https://diagnostic-probe.invalid',
          models: [{ id: 'probe-model' }],
        },
      },
    }),
  );
  box.write(
    'agent/settings.json',
    JSON.stringify({ defaultProvider: 'diagnostic-probe', defaultModel: 'probe-model' }),
  );
  box.write('agent/skills/diagnostic-skill/SKILL.md', '---\nname: diagnostic-skill\ndescription: Test skill\n---\n');
  const requests: unknown[] = [];
  const authConfigured: boolean[] = [];
  const { prompt } = await render(
    [
      '--approve',
      '--identity',
      '<identity>diagnostic identity</identity>',
      '--append-system-prompt',
      '<birdup>diagnostic append</birdup>',
    ],
    fixture,
    (pi) => {
      pi.on('before_provider_request', (event) => {
        requests.push(event);
      });
      pi.on('session_start', (_event, ctx) => {
        authConfigured.push(ctx.modelRegistry.getProviderAuthStatus('diagnostic-probe').configured);
      });
      pi.on('before_agent_start', (event) => {
        event.systemPromptOptions.sections.diagnostic_probe = 'extension section text';
      });
    },
  );

  expect(authConfigured).toEqual([false]);
  expect(requests).toEqual([]);
  expect(prompt.startsWith('<system_prompt>')).toBe(true);
  expect(prompt).toContain('</system_prompt>\n\n');
  expect(prompt).toContain('<identity>diagnostic identity</identity>');
  expect(prompt).toContain(`<cwd>\n${box.cwd}\n</cwd>`);
  expect(prompt).toContain('<diagnostic_probe>\nextension section text\n</diagnostic_probe>');
  expect(prompt).toContain('<birdup>diagnostic append</birdup>');
  expect(prompt).toContain('<tools>\n- read:');
  expect(prompt).toContain('\n- tool_search: ');
  expect(prompt).toContain('<deferred_tools>\n');
  expect(prompt).toContain('\n  - web_fetch: ');
  expect(prompt).toContain('<available_skills>');
  expect(prompt).toContain('<skill name="diagnostic-skill"');
});

function probeModels(box: Awaited<ReturnType<typeof diagnosticFixture>>['box']) {
  box.write(
    'agent/models.json',
    JSON.stringify({
      providers: {
        'diagnostic-probe': {
          api: 'openai-completions',
          baseUrl: 'https://diagnostic-probe.invalid',
          models: [
            { id: 'probe-model', name: 'Probe Model' },
            { id: 'other-model', name: 'Other Model' },
          ],
        },
      },
    }),
  );
}

it('names the default model in the model section', async () => {
  const fixture = await diagnosticFixture();
  probeModels(fixture.box);
  fixture.box.write(
    'agent/settings.json',
    JSON.stringify({ defaultProvider: 'diagnostic-probe', defaultModel: 'probe-model' }),
  );

  const { prompt } = await render([], fixture);

  expect(prompt).toContain(
    '<model>\nYou are powered by the model Probe Model (id: probe-model, provider: diagnostic-probe).\n</model>',
  );
});

it('names the model that --model selects in the model section', async () => {
  const fixture = await diagnosticFixture();
  probeModels(fixture.box);

  const { prompt } = await render(['--model', 'diagnostic-probe/other-model'], fixture);

  expect(prompt).toContain(
    '<model>\nYou are powered by the model Other Model (id: other-model, provider: diagnostic-probe).\n</model>',
  );
});

it('returns file-backed prompt sources even when a custom prompt replaces the Sandpiper templates', async () => {
  const fixture = await diagnosticFixture();
  const { box } = fixture;
  const contextFile = box.write('agent/AGENTS.md', '# Diagnostic context\n');
  const identityFile = box.write('identity.md', '<identity>from file</identity>\n');
  const systemPromptFile = box.write('system.md', '<diagnostic_base>from file</diagnostic_base>\n');
  const appendFile = box.write('append.md', '<diagnostic_append>from file</diagnostic_append>\n');

  const result = await render(
    [
      '--json',
      '--approve',
      '--identity',
      identityFile,
      '--system-prompt',
      systemPromptFile,
      '--append-system-prompt',
      appendFile,
      '--append-system-prompt',
      '<diagnostic_append>raw text</diagnostic_append>',
    ],
    fixture,
  );

  expect(result.format).toBe('json');
  expect(result.prompt).toContain('<diagnostic_base>from file</diagnostic_base>');
  expect(result.prompt).toContain('<diagnostic_append>from file</diagnostic_append>');
  expect(result.prompt).toContain('<diagnostic_append>raw text</diagnostic_append>');
  expect(result.sources).toEqual({
    identity: identityFile,
    systemPrompt: systemPromptFile,
    appendSystemPrompts: [appendFile],
    contextFiles: [contextFile],
  });
  expect(result.editableSpans).toEqual([]);
  expect(result.blocks).toEqual([]);
});

it.each([
  { label: 'the skill tool is loaded', args: [], renderer: 'sandpiper' },
  { label: 'only bash is available', args: ['--tools', 'bash'], renderer: 'pi' },
  { label: 'no tools are available', args: ['--no-tools'], renderer: 'none' },
])('renders the skills section and its editable spans when $label', async ({ args, renderer }) => {
  const fixture = await diagnosticFixture();
  const skillFile = fixture.box.write(
    'agent/skills/diagnostic-skill/SKILL.md',
    '---\nname: diagnostic-skill\ndescription: Checks the skills section\n---\n\n# Skill\n',
  );

  const result = await render(['--json', '--approve', ...args], fixture);

  const skillsSections = result.prompt.match(/<skills>\n[\s\S]*?\n<\/skills>/g) ?? [];
  const paths = new Set(result.editableSpans.map((span) => span.path));
  expect(skillsSections).toHaveLength(renderer === 'none' ? 0 : 1);
  if (renderer === 'sandpiper') {
    expect(skillsSections[0]).toContain('Use the `skill` tool to load relevant skills by name.');
    expect(skillsSections[0]).toContain(`<skill name="diagnostic-skill" location="${skillFile}">`);
    expect(paths).toContain(join(templateDir, 'skills.md'));
    expect(paths).toContain(join(templateDir, 'skill_load_instruction_skill_tool.md'));
  } else {
    expect(paths).not.toContain(join(templateDir, 'skills.md'));
  }
  if (renderer === 'pi') {
    expect(skillsSections[0]).toContain("Use bash to load a skill's file when the task matches its description.");
    expect(skillsSections[0]).toContain('<name>diagnostic-skill</name>');
    expect(skillsSections[0]).toContain(`<location>${skillFile}</location>`);
    expect(Math.max(...result.editableSpans.map((span) => span.end))).toBeLessThan(result.prompt.indexOf('<skills>'));
  }
  expect(result.prompt).not.toContain('Use the `read` tool');
  expect(paths).toContain(join(templateDir, 'system_prompt.md'));
});

it('maps prompt text back to its template and user files', async () => {
  const fixture = await diagnosticFixture();
  const { box } = fixture;
  const userProfileContent = '# Diagnostic user\r\nPrefers <clear> & "direct" answers\n';
  const userProfile = box.write('agent/USER.md', userProfileContent);
  const contextFile = box.write('agent/AGENTS.md', '# Diagnostic <context>\n');
  const identityFile = box.write('identity.md', '<identity>from file</identity>\n');
  const appendFile = box.write('append.md', '<diagnostic_append>from file</diagnostic_append>\n');

  const result = await render(
    [
      '--json',
      '--approve',
      '--identity',
      identityFile,
      '--append-system-prompt',
      '<diagnostic_append>raw text</diagnostic_append>',
      '--append-system-prompt',
      appendFile,
    ],
    fixture,
  );

  for (const span of result.editableSpans) {
    expect(realpathSync(span.path)).toBe(span.path);
    expect(Object.keys(span).sort()).toEqual(['end', 'path', 'sourceEnd', 'sourceStart', 'start']);
    expect(result.prompt.slice(span.start, span.end)).toBe(
      readFileSync(span.path, 'utf-8').slice(span.sourceStart, span.sourceEnd),
    );
  }
  const paths = new Set(result.editableSpans.map((span) => span.path));
  for (const template of ['system_prompt', 'user_profile', 'harness_docs', 'injected_context']) {
    expect(paths).toContain(join(templateDir, `${template}.md`));
  }
  expect(paths).not.toContain(join(templateDir, 'identity.md'));
  expect(paths).toContain(realpathSync(identityFile));
  expect(paths).toContain(realpathSync(contextFile));
  expect(paths).toContain(realpathSync(appendFile));
  expect(result.editableSpans.filter((span) => span.path === realpathSync(userProfile))).toEqual([
    expect.objectContaining({ sourceStart: 0, sourceEnd: userProfileContent.length }),
  ]);
});

it('returns the ordered Sandpiper template blocks without the outer wrapper or omitted templates', async () => {
  const fixture = await diagnosticFixture();
  fixture.box.write('agent/USER.md', 'A fixture user profile.');

  const result = await render(['--blocks', '--identity', '<identity>Fixture</identity>'], fixture);

  expect(result).toMatchObject({
    format: 'blocks',
    blocks: [
      { key: 'identity', text: '<identity>Fixture</identity>' },
      { key: 'user_profile', text: expect.stringContaining('A fixture user profile.') },
      { key: 'harness_docs', text: expect.stringContaining('/fixture/pi') },
      { key: 'system_notification_protocol', text: expect.stringContaining('<system_notification_protocol>') },
      { key: 'environment', text: expect.stringContaining('<environment>') },
    ],
  });
});

interface ProjectTrustCase {
  readonly savedDecision?: boolean;
  readonly trustRequiringResources: boolean;
  readonly defaultProjectTrust?: 'always' | 'never' | 'ask';
}

describe('system prompt diagnostic project trust', () => {
  it.each<readonly [string, ProjectTrustCase, boolean]>([
    ['honors a saved refusal for an empty project', { savedDecision: false, trustRequiringResources: false }, false],
    ['trusts an empty project without a saved decision', { trustRequiringResources: false }, true],
    ['honors a saved approval', { savedDecision: true, trustRequiringResources: true }, true],
    ['does not trust a project that needs approval by default', { trustRequiringResources: true }, false],
    ['follows defaultProjectTrust "always"', { trustRequiringResources: true, defaultProjectTrust: 'always' }, true],
  ])('%s', async (_name, trustCase, expected) => {
    const fixture = await diagnosticFixture();
    const { box } = fixture;
    if (trustCase.trustRequiringResources) mkdirSync(join(box.cwd, '.agents', 'skills'), { recursive: true });
    if (trustCase.savedDecision !== undefined)
      new ProjectTrustStore(box.agentDir).set(box.cwd, trustCase.savedDecision);
    if (trustCase.defaultProjectTrust !== undefined) {
      box.write('agent/settings.json', JSON.stringify({ defaultProjectTrust: trustCase.defaultProjectTrust }));
    }
    const states: boolean[] = [];

    await render([], fixture, (pi) => {
      pi.on('before_agent_start', (_event, ctx) => {
        states.push(ctx.isProjectTrusted());
      });
    });

    expect(states).toEqual([expected]);
  });
});
