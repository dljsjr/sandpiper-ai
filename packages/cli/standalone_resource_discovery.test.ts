import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import { createTestTattlerTransport } from '../../devtools/testing/tattler-transport.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createOnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { createNeutralCapabilityExtensionFactories, createSandpiperExtensionFactories } from './sandpiper_resources.js';

const piPackageDir = dirname(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))));

it('loads custom skills, prompts and themes without bundled resources', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const customSkills = join(box.root, 'custom-skills');
  const customPrompts = join(box.root, 'custom-prompts');
  const customThemes = join(box.root, 'custom-themes');
  box.write(
    'custom-skills/fixture-skill/SKILL.md',
    '---\nname: fixture-skill\ndescription: Custom skill fixture.\n---\n# Fixture\n',
  );
  box.write('custom-prompts/fixture-prompt.md', '---\ndescription: Custom prompt fixture.\n---\nFixture prompt.\n');
  const stockTheme = JSON.parse(
    await readFile(join(piPackageDir, 'dist', 'modes', 'interactive', 'theme', 'dark.json'), 'utf8'),
  ) as Record<string, unknown>;
  box.write('custom-themes/fixture-theme.json', JSON.stringify({ ...stockTheme, name: 'fixture-theme' }));

  const { host } = createTestHost({ tmpDir: box.root, homeDir: box.root });
  const proc = await startProcess(box, createModelScript(), {
    extensions: createNeutralCapabilityExtensionFactories({
      host,
      reporter: { report: () => {} },
      onePassword: createOnePasswordStartup(host),
      agentDir: box.agentDir,
      tattlerRuntimeDir: undefined,
      tattlerTransport: createTestTattlerTransport().transport,
    }),
    resources: {
      additionalSkillPaths: [customSkills],
      additionalPromptTemplatePaths: [customPrompts],
      additionalThemePaths: [customThemes],
      noPromptTemplates: false,
      noThemes: false,
    },
  });
  onTestFinished(() => proc.dispose());
  const { resourceLoader } = proc.runtime.services;

  expect(proc.errors).toEqual([]);
  expect(resourceLoader.getSkills().skills.map(({ name, baseDir }) => ({ name, baseDir }))).toEqual([
    { name: 'fixture-skill', baseDir: join(customSkills, 'fixture-skill') },
  ]);
  expect(resourceLoader.getPrompts().prompts.map((prompt) => prompt.name)).toEqual(['fixture-prompt']);
  expect(resourceLoader.getThemes().themes.map((theme) => theme.name)).toEqual(['fixture-theme']);
  expect(resourceLoader.getThemes().diagnostics).toEqual([]);
});

it('loads the other Sandpiper extensions when no Tattler runtime directory is available', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const { host } = createTestHost({ tmpDir: box.root, homeDir: box.root });
  const proc = await startProcess(box, createModelScript(), {
    extensions: createSandpiperExtensionFactories({
      host,
      onePassword: createOnePasswordStartup(host),
      agentDir: box.agentDir,
      tattlerRuntimeDir: undefined,
      tattlerTransport: createTestTattlerTransport().transport,
      promptChangeDiffDir: undefined,
      reporter: { report: () => {} },
    }),
  });
  onTestFinished(() => proc.dispose());

  const flags = proc.session.extensionRunner.getFlags();
  expect(flags.has('identity')).toBe(true);
  expect(flags.has('github-identity')).toBe(true);
  expect(flags.has('tattler-id')).toBe(false);
  expect(proc.session.getToolDefinition('done')).toBeDefined();
  expect(proc.session.getToolDefinition('tattler_receive')).toBeUndefined();
});
