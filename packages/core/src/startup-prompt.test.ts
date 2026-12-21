import {
  buildSandpiperStartupPrompt,
  loadStartupPromptContext,
  type StartupPromptDependencies,
} from 'pi-system-prompt-ext/startup-prompt';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../devtools/testing/test-host.js';
import { loadSystemPromptTemplates } from './system-prompt.js';

const promptOptions = { cwd: '/repo' };
let fake: ReturnType<typeof createTestHost>;
beforeEach(() => {
  fake = createTestHost({
    env: {
      PI_CODING_AGENT_PACKAGE: '/pi/package',
      PI_CODING_AGENT_VERSION: '1.2.3',
      SANDPIPER_CODING_AGENT_PACKAGE: '/sandpiper/package',
    },
  });
});

function operations() {
  return {
    buildSystemPrompt: vi.fn<NonNullable<StartupPromptDependencies['buildSystemPrompt']>>(() => ({
      text: 'prompt',
      spans: [],
      blocks: [],
    })),
    detectVersionControl: vi.fn(async () => ({
      system: 'jj' as const,
      colocatedGit: true,
      detection: 'session_start' as const,
    })),
    fileExists: vi.fn(() => true),
    readFile: vi.fn(() => '# Profile'),
    readUserProfile: vi.fn(() => ''),
  };
}

describe('startup prompt operations', () => {
  it('does not render over a custom prompt', () => {
    const dependencies = operations();
    expect(
      buildSandpiperStartupPrompt(
        { systemPromptOptions: { ...promptOptions, customPrompt: 'custom' } },
        fake.host,
        dependencies,
      ),
    ).toBeUndefined();
    expect(dependencies.buildSystemPrompt).not.toHaveBeenCalled();
  });

  it('loads VCS from cwd and the user profile from the supplied agent directory', async () => {
    const dependencies = operations();
    const context = await loadStartupPromptContext('/repo', '/agent', fake.host, dependencies);
    expect(dependencies.detectVersionControl).toHaveBeenCalledWith('/repo', {
      fileExists: dependencies.fileExists,
      run: fake.host.run,
    });
    expect(dependencies.readUserProfile).toHaveBeenCalledWith({
      agentDir: '/agent',
      fileExists: dependencies.fileExists,
      readFile: dependencies.readFile,
    });
    expect(context).toEqual({
      versionControl: { system: 'jj', colocatedGit: true, detection: 'session_start' },
      userProfile: '',
    });
  });

  it('passes cached inputs and host values to the prompt renderer without accessing the environment itself', () => {
    const dependencies = operations();
    const templates = loadSystemPromptTemplates();
    const input = {
      agentDir: '/agent',
      identityContent: '<identity>from file</identity>',
      identityPath: '/identity.md',
      appendSystemPromptParts: [{ content: 'appended', path: '/append.md' }],
      skillToolExposure: 'deferred',
      versionControl: { system: 'jj', detection: 'session_start' } as const,
      userProfile: '',
      sessionStartDate: '2026-09-08',
      systemPromptOptions: promptOptions,
      templates,
    };
    expect(buildSandpiperStartupPrompt(input, fake.host, dependencies)).toEqual({
      text: 'prompt',
      spans: [],
      blocks: [],
    });
    expect(dependencies.buildSystemPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        piCodingAgentPackage: '/pi/package',
        piCodingAgentVersion: '1.2.3',
        sandpiperCodingAgentPackage: '/sandpiper/package',
        platform: 'linux',
        versionControl: input.versionControl,
        userProfile: '',
        userProfilePath: '/agent/USER.md',
        identityOverride: input.identityContent,
        identityPath: input.identityPath,
        appendSystemPromptParts: input.appendSystemPromptParts,
        skillToolExposure: input.skillToolExposure,
        sessionStartDate: input.sessionStartDate,
        templates,
      }),
      promptOptions,
    );
    expect(dependencies.detectVersionControl).not.toHaveBeenCalled();
    expect(dependencies.readUserProfile).not.toHaveBeenCalled();
  });
});
