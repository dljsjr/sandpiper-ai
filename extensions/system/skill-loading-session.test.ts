import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSkillLoadingOperations, registerSkillLoadingTool } from 'pi-session/skill-loading-tool';
import { expect, it } from 'vitest';
import { createModelScript } from '../../devtools/testing/session-harness.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';

it('sends the filesystem skill to the model and records one activation for the successful call', async () => {
  const box = await testSandbox();
  const body = 'Use the filesystem fixture.';
  const path = box.write('project/sample/SKILL.md', `---\nname: sample\ndescription: A fixture\n---\n${body}\n`);
  const missing = join(box.cwd, 'does-not-exist');
  const model = createModelScript(
    { toolCall: 'skill', arguments: { source: 'filesystem', path: dirname(path) } },
    { text: 'loaded' },
    { toolCall: 'skill', arguments: { source: 'filesystem', path: missing } },
    { text: 'handled the missing skill' },
  );
  const proc = await testSession(box, model, {
    extensions: [(pi) => registerSkillLoadingTool(pi, createSkillLoadingOperations(box.agentDir))],
  });

  await proc.prompt('Load the fixture skill');
  await proc.prompt('Try the missing skill');

  expect(proc.toolResults()).toMatchObject([
    { toolName: 'skill', isError: false, result: { details: { name: 'sample', path } } },
    { toolName: 'skill', isError: true, result: { details: { domain: 'skill', kind: 'read-failed' } } },
  ]);
  expect(model.requests[1]?.messages.at(-1)).toMatchObject({
    role: 'toolResult',
    toolName: 'skill',
    content: [{ type: 'text', text: expect.stringContaining(body) }],
  });
  expect(model.requests[3]?.messages.at(-1)).toMatchObject({ role: 'toolResult', toolName: 'skill', isError: true });
  const metrics = new DatabaseSync(join(box.agentDir, 'skill_metrics.sqlite3'), { readOnly: true });
  try {
    expect(metrics.prepare('SELECT skill_name, source, count FROM skill_activation_counts').all()).toEqual([
      { skill_name: 'sample', source: 'filesystem', count: 1 },
    ]);
  } finally {
    metrics.close();
  }
});
