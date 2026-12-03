import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type AgentToolResult, initTheme, type SlashCommandInfo } from '@earendil-works/pi-coding-agent';
import { KeybindingsManager, setKeybindings } from '@earendil-works/pi-tui';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import {
  createSkillLoadingOperations,
  executeSkillTool,
  formatSkillLoadFailure,
  formatSkillResultForDisplay,
  recordSkillActivationCount,
  registerSkillLoadingTool,
  type SkillLoadFailure,
  type SkillLoadingToolOperations,
} from './skill-loading-tool.js';

interface TestDirectoryEntry {
  readonly name: string;
  readonly isFile: () => boolean;
  readonly isDirectory: () => boolean;
  readonly isSymbolicLink: () => boolean;
}

function createSkillCommand(name: string, filePath: string, description: string = `${name} skill`): SlashCommandInfo {
  return {
    name: `skill:${name}`,
    description,
    source: 'skill',
    sourceInfo: {
      path: filePath,
      source: 'local',
      scope: 'project',
      origin: 'top-level',
      baseDir: '/repo/.sandpiper/skills',
    },
  };
}

function createReadOperations(
  files: Readonly<Record<string, string>>,
  directories?: Readonly<Record<string, readonly TestDirectoryEntry[]>>,
): SkillLoadingToolOperations {
  const operations: SkillLoadingToolOperations = {
    readFile: vi.fn(async (path: string) => {
      const content = files[path];
      if (content === undefined) {
        throw new Error(`ENOENT: ${path}`);
      }
      return content;
    }),
  };

  if (!directories) return operations;

  return {
    ...operations,
    readDir: vi.fn(async (path: string) => {
      const entries = directories[path];
      if (!entries) {
        throw new Error(`ENOENT: ${path}`);
      }
      return entries;
    }),
  };
}

function fileEntry(name: string): TestDirectoryEntry {
  return {
    name,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };
}

function directoryEntry(name: string): TestDirectoryEntry {
  return {
    name,
    isFile: () => false,
    isDirectory: () => true,
    isSymbolicLink: () => false,
  };
}

function skillFile(description: string, body: string, extraFrontmatter: string = ''): string {
  return `---\ndescription: ${JSON.stringify(description)}\n${extraFrontmatter}---\n${body}`;
}

function resultText(result: AgentToolResult<unknown>): string {
  const firstContent = result.content[0];
  if (firstContent?.type !== 'text') throw new Error('Expected text in the skill result');
  return firstContent.text;
}

const ansiEscapePattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

const testTheme = {
  fg: (_color: string, text: string) => text,
};

async function loadSkill(...args: Parameters<typeof executeSkillTool>) {
  const outcome = await executeSkillTool(...args);
  if (outcome.kind !== 'loaded') throw new Error(`Expected a loaded skill, got ${outcome.kind}`);
  return outcome.result;
}

function expectFailure(result: ReturnType<typeof executeSkillTool>, failure: SkillLoadFailure) {
  return expect(result).resolves.toEqual(failure);
}

describe('skill recovery messages', () => {
  it.each<{ failure: SkillLoadFailure; expected: string }>([
    {
      failure: { kind: 'missing-name', availableSkills: ['jj', 'tui'] },
      expected: 'Parameter "name" must be a non-empty skill name.\nAvailable skills: jj, tui',
    },
    {
      failure: { kind: 'not-found', name: 'missing', availableSkills: ['jj'] },
      expected: 'Skill "missing" not found.\nAvailable skills: jj',
    },
    {
      failure: { kind: 'disabled', name: 'hidden' },
      expected: 'Skill "hidden" cannot be loaded by the model because disable-model-invocation is true.',
    },
    {
      failure: { kind: 'missing-path' },
      expected: 'Parameter "path" must be a non-empty filesystem path.',
    },
    {
      failure: { kind: 'missing-description', name: 'broken', path: '/fixture/broken/SKILL.md' },
      expected:
        'Filesystem skill "broken" from /fixture/broken/SKILL.md cannot be loaded because description is missing.',
    },
    {
      failure: {
        kind: 'read-failed',
        nameOrPath: 'broken',
        path: '/fixture/broken/SKILL.md',
        cause: new Error('Denied'),
      },
      expected: 'Failed to read skill "broken" from /fixture/broken/SKILL.md: Denied',
    },
  ])('renders the $failure.kind recovery message', ({ failure, expected }) => {
    expect(formatSkillLoadFailure(failure)).toBe(expected);
  });
});

it('declares skill guidance and loads instructions from Pi-discovered skill commands', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const skillPath = box.write(
    'agent/skills/jj/SKILL.md',
    skillFile('Jujutsu version control', '# Jujutsu\n\nUse jj, not git.'),
  );
  const promptPath = box.write('agent/prompts/jj.md', 'A prompt template with the same name.');
  const recordSkillActivation = vi.fn();
  const operations = { ...createSkillLoadingOperations(box.agentDir), recordSkillActivation };
  const model = createModelScript({ toolCall: 'skill', arguments: { name: 'jj' } }, { text: 'done' });
  const proc = await startProcess(box, model, {
    extensions: [(pi) => registerSkillLoadingTool(pi, operations)],
    resources: { additionalSkillPaths: [skillPath], additionalPromptTemplatePaths: [promptPath] },
  });
  onTestFinished(() => proc.dispose());

  await proc.prompt('Load the jj skill');

  expect(model.requests[0]?.toolNames).toContain('skill');
  expect(model.requests[0]?.systemPrompt).toContain('Use the `skill` tool to load a skill by name');
  expect(model.requests[0]?.systemPrompt).toContain('Use `source="filesystem"` only when the user explicitly asks');
  expect(proc.session.getToolDefinition('skill')).toMatchObject({
    label: 'Skill',
    promptSnippet: 'Load a skill by name or explicit filesystem path and return its full instructions',
    description: expect.stringContaining('Load a skill by name from the catalogue'),
  });
  const baseDir = dirname(skillPath);
  expect(proc.toolResults()).toMatchObject([
    {
      toolName: 'skill',
      isError: false,
      result: {
        details: { name: 'jj', path: skillPath, baseDir },
        content: [
          {
            type: 'text',
            text: `<skill name="jj" location="${skillPath}">\n<instructions>\nReferences are relative to ${baseDir}.\n\n# Jujutsu\n\nUse jj, not git.\n</instructions>\n</skill>`,
          },
        ],
      },
    },
  ]);
  expect(recordSkillActivation).toHaveBeenCalledExactlyOnceWith({ name: 'jj', source: 'catalog' });
});

it('returns an unknown-skill error listing only invocable skills to the model', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const visible = box.write('agent/skills/jj/SKILL.md', skillFile('Jujutsu version control', 'Use jj.'));
  const hidden = box.write(
    'agent/skills/hidden/SKILL.md',
    skillFile('Hidden skill', 'Hidden instructions.', 'disable-model-invocation: true\n'),
  );
  const model = createModelScript({ toolCall: 'skill', arguments: { name: 'missing' } }, { text: 'done' });
  const proc = await startProcess(box, model, {
    extensions: [(pi) => registerSkillLoadingTool(pi, createSkillLoadingOperations(box.agentDir))],
    resources: { additionalSkillPaths: [hidden, visible] },
  });
  onTestFinished(() => proc.dispose());

  await proc.prompt('Load the missing skill');

  const content = [{ type: 'text', text: 'Skill "missing" not found.\nAvailable skills: jj' }];
  expect(proc.toolResults()).toMatchObject([{ toolName: 'skill', isError: true, result: { content } }]);
  expect(model.requests[1]?.messages).toContainEqual(
    expect.objectContaining({ role: 'toolResult', toolName: 'skill', isError: true, content }),
  );
});

describe('loading a skill', () => {
  beforeAll(() => {
    initTheme(undefined, false);
    setKeybindings(
      new KeybindingsManager({
        'app.tools.expand': { defaultKeys: 'ctrl+o', description: 'Toggle tool output' },
      }),
    );
  });

  it('surfaces additional content by enumerating well-known directories and summarizing extras', async () => {
    const baseDir = '/repo/.sandpiper/skills/streamlit';
    const skillPath = `${baseDir}/SKILL.md`;
    const getCommands = () => [createSkillCommand('streamlit', skillPath)];
    const operations = createReadOperations(
      {
        [skillPath]: skillFile('Streamlit routing', '# Streamlit\n\nRoute to specialized files.'),
      },
      {
        [baseDir]: [
          fileEntry('SKILL.md'),
          directoryEntry('assets'),
          fileEntry('README.md'),
          directoryEntry('references'),
          directoryEntry('scripts'),
          directoryEntry('templates'),
          fileEntry('.DS_Store'),
        ],
        [`${baseDir}/assets`]: [fileEntry('logo.svg')],
        [`${baseDir}/references`]: [directoryEntry('deep'), fileEntry('guide.md')],
        [`${baseDir}/references/deep`]: [fileEntry('more.md')],
        [`${baseDir}/scripts`]: [fileEntry('run.sh')],
        [`${baseDir}/templates`]: [directoryEntry('app'), fileEntry('streamlit_app.py')],
        [`${baseDir}/templates/app`]: [fileEntry('nested.py')],
      },
    );

    const result = await loadSkill(getCommands, { name: 'streamlit' }, operations);

    expect(result.details.additionalContent).toMatchObject({
      references: 2,
      scripts: 1,
      assets: 1,
      extras: 2,
      truncated: false,
    });
    const text = resultText(result);
    expect(text.indexOf('<additional_content>')).toBeLessThan(text.indexOf('<instructions>'));
    expect(text).toContain('<additional_content>');
    expect(text).toContain('<references count="2" truncated="false">');
    expect(text).toContain('<reference path="references/deep/more.md" />');
    expect(text).toContain('<reference path="references/guide.md" />');
    expect(text).toContain('<scripts count="1" truncated="false">');
    expect(text).toContain('<script path="scripts/run.sh" />');
    expect(text).toContain('<assets count="1" truncated="false">');
    expect(text).toContain('<asset path="assets/logo.svg" />');
    expect(text).toContain('<other count="2" truncated="false">');
    expect(text).toContain('<content path="." files="1" directories="0" truncated="false" />');
    expect(text).toContain('<content path="templates" files="2" directories="1" truncated="false" />');
    expect(text).not.toContain('.DS_Store');
  });

  it('renders a compact result and structured expanded view', async () => {
    const baseDir = '/repo/.sandpiper/skills/streamlit';
    const skillPath = `${baseDir}/SKILL.md`;
    const getCommands = () => [createSkillCommand('streamlit', skillPath)];
    const operations = createReadOperations(
      {
        [skillPath]: skillFile('Streamlit routing', '# Streamlit\n\nRoute to specialized files.'),
      },
      {
        [baseDir]: [directoryEntry('references')],
        [`${baseDir}/references`]: [fileEntry('guide.md'), fileEntry('more.md')],
      },
    );
    const result = await loadSkill(getCommands, { name: 'streamlit' }, operations);

    const compactText = formatSkillResultForDisplay(result, false, false, testTheme).replace(ansiEscapePattern, '');
    expect(compactText).toContain('[skill] streamlit');
    expect(compactText).toContain('2 refs');
    expect(compactText).toContain('ctrl+o to expand');
    expect(compactText).not.toContain('# Streamlit');

    const expandedText = formatSkillResultForDisplay(result, true, false, testTheme).replace(ansiEscapePattern, '');
    expect(expandedText).toContain('[skill] streamlit');
    expect(expandedText).toContain(`Location: ${skillPath}`);
    expect(expandedText).toContain(`Base dir: ${baseDir}`);
    expect(expandedText).toContain('Additional content:');
    expect(expandedText).toContain('references (2):');
    expect(expandedText).toContain('references/guide.md');
    expect(expandedText).toContain('Instructions:');
    expect(expandedText).toContain('# Streamlit\n\nRoute to specialized files.');
    expect(expandedText).not.toContain('<additional_content>');
  });

  it('accepts an accidental skill: prefix but still resolves by exact skill name', async () => {
    const skillPath = '/repo/.sandpiper/skills/jj/SKILL.md';
    const getCommands = () => [createSkillCommand('jj', skillPath)];
    const operations = createReadOperations({
      [skillPath]: skillFile('Jujutsu version control', 'Use jj.'),
    });

    const result = await loadSkill(getCommands, { name: 'skill:jj' }, operations);

    expect(result.details).toMatchObject({ name: 'jj', path: skillPath });
  });

  it('records skill activations in the agent directory it is given', async () => {
    const agentDir = mkdtempSync(join(tmpdir(), 'sandpiper-skill-metrics-agent-dir-'));
    try {
      await createSkillLoadingOperations(agentDir).recordSkillActivation?.({ name: 'jj', source: 'filesystem' });

      expect(existsSync(join(agentDir, 'skill_metrics.sqlite3'))).toBe(true);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it('increments skill activation counts in sqlite', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sandpiper-skill-metrics-'));
    const dbPath = join(tempDir, 'skill_metrics.sqlite3');
    try {
      recordSkillActivationCount({ name: 'jj', source: 'catalog' }, dbPath);
      recordSkillActivationCount({ name: 'jj', source: 'catalog' }, dbPath);
      recordSkillActivationCount({ name: 'tui', source: 'filesystem' }, dbPath);

      const database = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(
          database
            .prepare('SELECT skill_name, source, count FROM skill_activation_counts ORDER BY skill_name, source')
            .all(),
        ).toEqual([
          { skill_name: 'jj', source: 'catalog', count: 2 },
          { skill_name: 'tui', source: 'filesystem', count: 1 },
        ]);
      } finally {
        database.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('records successful filesystem skill activations', async () => {
    const skillPath = '/outside/custom/SKILL.md';
    const operations = {
      ...createReadOperations({
        [skillPath]: skillFile('Custom local skill', '# Custom\n\nLocal instructions.', 'name: custom-local\n'),
      }),
      recordSkillActivation: vi.fn(),
    } satisfies SkillLoadingToolOperations;

    await loadSkill(() => [], { source: 'filesystem', path: skillPath }, operations);

    expect(operations.recordSkillActivation).toHaveBeenCalledWith({ name: 'custom-local', source: 'filesystem' });
  });

  it('does not let metrics failures break skill loading', async () => {
    const skillPath = '/repo/.sandpiper/skills/jj/SKILL.md';
    const operations = {
      ...createReadOperations({
        [skillPath]: skillFile('Jujutsu version control', '# Jujutsu\n\nUse jj, not git.'),
      }),
      recordSkillActivation: vi.fn(() => {
        throw new Error('database is locked');
      }),
    } satisfies SkillLoadingToolOperations;

    const result = await loadSkill(
      () => [createSkillCommand('jj', skillPath, 'Jujutsu version control')],
      { name: 'jj' },
      operations,
    );

    expect(result.details.name).toBe('jj');
  });

  it('does not record failed skill loads', async () => {
    const skillPath = '/repo/.sandpiper/skills/disabled/SKILL.md';
    const operations = {
      ...createReadOperations({
        [skillPath]: skillFile('Disabled skill', '# Disabled', 'disable-model-invocation: true\n'),
      }),
      recordSkillActivation: vi.fn(),
    } satisfies SkillLoadingToolOperations;

    await expectFailure(
      executeSkillTool(() => [createSkillCommand('disabled', skillPath)], { name: 'disabled' }, operations),
      { kind: 'disabled', name: 'disabled' },
    );

    expect(operations.recordSkillActivation).not.toHaveBeenCalled();
  });

  it('loads a filesystem skill from an explicit SKILL.md path without catalog lookup', async () => {
    const skillPath = '/repo/on-demand-skills/streamlit/SKILL.md';
    const getCommands = vi.fn(() => []);
    const operations = createReadOperations({
      [skillPath]: `---\nname: streamlit\ndescription: Streamlit routing\n---\n# Streamlit\n\nUse this when explicitly requested.`,
    });

    const result = await loadSkill(getCommands, { source: 'filesystem', path: skillPath }, operations);

    expect(getCommands).not.toHaveBeenCalled();
    expect(result.details).toEqual({
      name: 'streamlit',
      path: skillPath,
      baseDir: '/repo/on-demand-skills/streamlit',
    });
    const text = resultText(result);
    expect(text).toContain(`<skill name="streamlit" location="${skillPath}">`);
    expect(text).toContain('References are relative to /repo/on-demand-skills/streamlit.');
    expect(text).toContain('# Streamlit\n\nUse this when explicitly requested.');
  });

  it('loads a filesystem skill from a directory containing SKILL.md', async () => {
    const skillDir = '/repo/on-demand-skills/streamlit';
    const skillPath = `${skillDir}/SKILL.md`;
    const getCommands = vi.fn(() => []);
    const operations = createReadOperations({
      [skillPath]: skillFile('Streamlit routing', '# Streamlit'),
    });

    const result = await loadSkill(getCommands, { source: 'filesystem', path: skillDir }, operations);

    expect(result.details).toMatchObject({ name: 'streamlit', path: skillPath, baseDir: skillDir });
  });

  it('rejects filesystem skills hidden from model invocation', async () => {
    const skillPath = '/repo/on-demand-skills/hidden/SKILL.md';
    const getCommands = vi.fn(() => []);
    const operations = createReadOperations({
      [skillPath]: skillFile('Hidden skill', 'Do not expose.', 'disable-model-invocation: true\n'),
    });

    await expectFailure(executeSkillTool(getCommands, { source: 'filesystem', path: skillPath }, operations), {
      kind: 'disabled',
      name: 'hidden',
    });
  });

  it('requires an explicit filesystem path for filesystem skill loading', async () => {
    const getCommands = vi.fn(() => []);

    await expectFailure(executeSkillTool(getCommands, { source: 'filesystem' }, createReadOperations({})), {
      kind: 'missing-path',
    });
  });

  it('reports unknown skills with only invocable skill names', async () => {
    const jjPath = '/repo/.sandpiper/skills/jj/SKILL.md';
    const hiddenPath = '/repo/.sandpiper/skills/hidden/SKILL.md';
    const getCommands = () => [createSkillCommand('jj', jjPath), createSkillCommand('hidden', hiddenPath)];
    const operations = createReadOperations({
      [jjPath]: skillFile('Jujutsu version control', 'Use jj.'),
      [hiddenPath]: skillFile('Hidden skill', 'Hidden body.', 'disable-model-invocation: true\n'),
    });

    await expectFailure(executeSkillTool(getCommands, { name: 'missing' }, operations), {
      kind: 'not-found',
      name: 'missing',
      availableSkills: ['jj'],
    });
  });

  it('rejects skills hidden from model invocation', async () => {
    const skillPath = '/repo/.sandpiper/skills/hidden/SKILL.md';
    const getCommands = () => [createSkillCommand('hidden', skillPath)];
    const operations = createReadOperations({
      [skillPath]: skillFile('Hidden skill', 'Do not expose.', 'disable-model-invocation: true\n'),
    });

    await expectFailure(executeSkillTool(getCommands, { name: 'hidden' }, operations), {
      kind: 'disabled',
      name: 'hidden',
    });
  });

  it('reports the skill, path and cause when a discovered skill file cannot be read', async () => {
    const path = '/repo/.sandpiper/skills/broken/SKILL.md';
    const cause = new Error('The fixture cannot be read');
    const readFile = vi.fn().mockRejectedValue(cause);
    const getCommands = () => [createSkillCommand('broken', path)];

    await expectFailure(executeSkillTool(getCommands, { name: 'broken' }, { readFile }), {
      kind: 'read-failed',
      nameOrPath: 'broken',
      path,
      cause,
    });
    expect(readFile).toHaveBeenCalledExactlyOnceWith(path);
  });
});
