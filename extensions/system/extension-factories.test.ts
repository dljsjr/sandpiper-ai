import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { createBackgroundProcessExtension } from 'pi-background';
import { createContextManagementExtension, createSkillLoadingExtension, createTurnControlExtension } from 'pi-session';
import { expect, it, vi } from 'vitest';
import { createModelScript, type Sandbox } from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import type { Host } from '../../packages/core/src/host.js';
import { createSandpiperIdentityExtension } from './extension-factories.js';
import { createIdentityProcessState } from './startup-hooks.js';

const factories: ReadonlyArray<{ make: (box: Sandbox, host: Host) => ExtensionFactory; tools: string[] }> = [
  { make: (box) => createSkillLoadingExtension(box.agentDir), tools: ['skill'] },
  { make: () => createTurnControlExtension(), tools: ['done'] },
  { make: () => createContextManagementExtension(), tools: [] },
  {
    make: (_box, host) => createBackgroundProcessExtension({ host }),
    tools: ['start_background_process', 'check_background_process', 'stop_background_process'],
  },
];

it.each(factories)('loads a neutral capability independently of identity: $tools', async ({ make, tools }) => {
  const box = await testSandbox();
  const { host } = createTestHost();
  const proc = await testSession(box, createModelScript(), { extensions: [make(box, host)] });
  const { extensionRunner } = proc.session;
  expect(extensionRunner.getAllRegisteredTools().map(({ definition }) => definition.name)).toEqual(tools);
  expect([...extensionRunner.getFlags()]).toEqual([]);
});

it.each([true, false])(
  'loads identity without neutral tools and enables its command only for diagnostics (%s)',
  async (diagnostic) => {
    const box = await testSandbox();
    const { host } = createTestHost();
    const onPrompt = vi.fn();
    const proc = await testSession(box, createModelScript(), {
      extensions: [
        createSandpiperIdentityExtension(
          {
            host,
            agentDir: box.agentDir,
            promptChangeDiffDir: undefined,
            reporter: { report: () => {} },
            systemPromptDiagnostic: diagnostic ? { commandName: 'describe-prompt', onPrompt } : undefined,
          },
          createIdentityProcessState(),
        ),
      ],
    });
    const { extensionRunner } = proc.session;
    expect(extensionRunner.getAllRegisteredTools()).toEqual([]);
    expect([...extensionRunner.getFlags().keys()]).toEqual(diagnostic ? ['identity', 'json', 'blocks'] : ['identity']);
    expect(Boolean(extensionRunner.getCommand('describe-prompt'))).toBe(diagnostic);
    if (diagnostic) {
      await proc.command('describe-prompt');
      expect(onPrompt).toHaveBeenCalledOnce();
    }
  },
);
