import {
  type BuildSystemPromptOptions,
  createSyntheticSourceInfo,
  type Skill,
  type ToolExposure,
} from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import { takePromptOwnership } from './prompt-ownership.js';

const skill: Skill = {
  name: 'fixture',
  description: 'Test skill',
  filePath: '/agent/skills/fixture/SKILL.md',
  baseDir: '/agent/skills/fixture',
  sourceInfo: createSyntheticSourceInfo('<fixture>', { source: 'test' }),
  disableModelInvocation: false,
};

it('installs the Sandpiper preamble and clears inputs Sandpiper already renders', () => {
  const commandOptions: BuildSystemPromptOptions = {
    cwd: '/project',
    customPrompt: 'old preamble',
    appendSystemPrompt: 'user append',
    contextFiles: [{ path: '/project/AGENTS.md', content: 'project rules' }],
    selectedTools: ['read', 'skill'],
    sections: { mcp_servers: 'test MCP' },
    skills: [skill],
  };

  takePromptOwnership(commandOptions, 'Sandpiper preamble', 'direct');

  expect(commandOptions).toEqual({
    cwd: '/project',
    customPrompt: 'Sandpiper preamble',
    appendSystemPrompt: '',
    contextFiles: [],
    selectedTools: ['read', 'skill'],
    sections: { mcp_servers: 'test MCP' },
    skills: [],
  });
});

it('keeps just one notification protocol when a standalone extension contributes it first', () => {
  const options: BuildSystemPromptOptions = {
    cwd: '/project',
    sections: { system_notification_protocol: 'Default protocol', other: 'Other section' },
  };

  takePromptOwnership(
    options,
    '<system_notification_protocol>Expanded protocol</system_notification_protocol>',
    'direct',
  );

  expect(options.sections).toEqual({ other: 'Other section' });
});

it.each<{ label: string; exposure?: ToolExposure; selectedTools: string[]; hiddenTools?: string[]; covered: boolean }>([
  { label: 'deferred with tool_search', exposure: 'deferred', selectedTools: ['read', 'tool_search'], covered: true },
  { label: 'unregistered', selectedTools: ['read'], covered: false },
  { label: 'not selected', exposure: 'direct', selectedTools: [], covered: false },
  { label: 'hidden', exposure: 'direct', selectedTools: ['skill'], hiddenTools: ['skill'], covered: false },
  { label: 'deferred without tool_search', exposure: 'deferred', selectedTools: ['read'], covered: false },
])(
  'leaves skills to Pi unless Sandpiper can render them ($label)',
  ({ exposure, selectedTools, hiddenTools, covered }) => {
    const options: BuildSystemPromptOptions = { cwd: '/project', skills: [skill], selectedTools, hiddenTools };

    takePromptOwnership(options, 'Sandpiper preamble', exposure);

    expect(options.skills).toEqual(covered ? [] : [skill]);
  },
);
