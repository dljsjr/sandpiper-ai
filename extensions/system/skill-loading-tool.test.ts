import { dirname } from 'node:path';
import { createSkillLoadingOperations, registerSkillLoadingTool } from 'pi-session/skill-loading-tool';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';

function skillFile(description: string, body: string, extraFrontmatter: string = ''): string {
  return `---\ndescription: ${JSON.stringify(description)}\n${extraFrontmatter}---\n${body}`;
}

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

  const details = { domain: 'skill', level: 'error', kind: 'not-found', name: 'missing', availableSkills: ['jj'] };
  expect(proc.toolResults()).toMatchObject([{ toolName: 'skill', isError: true, result: { details } }]);
  expect(model.requests[1]?.messages.find(({ role }) => role === 'toolResult')).toMatchObject({
    toolName: 'skill',
    isError: true,
  });
});
