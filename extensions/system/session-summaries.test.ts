import { createCodemodeExtension } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import { createModelScript, type ScriptStep } from '../../devtools/testing/session-harness.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { createSessionSummaryExtension } from './extension-factories.js';
import { createSkillLoadingOperations, registerSkillLoadingTool } from './skill-loading-tool.js';

const long = (label: string) => `${label} ${'x'.repeat(1_600)}`;

async function open(...steps: ScriptStep[]) {
  return openWith([], ...steps);
}

async function openWith(extraSkills: readonly string[], ...steps: ScriptStep[]) {
  return openSession({ extraSkills }, ...steps);
}

async function openWithCodemode(...steps: ScriptStep[]) {
  return openSession({ extraSkills: [], codemode: true }, ...steps);
}

async function openSession(
  { extraSkills, codemode = false }: { readonly extraSkills: readonly string[]; readonly codemode?: boolean },
  ...steps: ScriptStep[]
) {
  const box = await testSandbox();
  const skill = box.write('skills/trail/SKILL.md', '---\nname: trail\ndescription: Task board\n---\nUse trail.\n');
  const extra = extraSkills.map((name) =>
    box.write(`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${name}\n---\nUse ${name}.\n`),
  );
  const model = createModelScript(...steps);
  const proc = await testSession(box, model, {
    extensions: [
      (pi) => registerSkillLoadingTool(pi, createSkillLoadingOperations(box.agentDir)),
      createSessionSummaryExtension(),
      ...(codemode ? [createCodemodeExtension({ models: false })] : []),
    ],
    resources: { additionalSkillPaths: [skill, ...extra] },
    settings: { compaction: { keepRecentTokens: 300 } },
    ...(codemode ? { tools: ['+codemode'] } : {}),
  });
  box.write('project/notes.txt', 'Notes');
  return { proc, model, box };
}

function compactions(proc: Awaited<ReturnType<typeof open>>['proc']) {
  return proc.entries().filter((entry) => entry.type === 'compaction');
}

it('lists a skill loaded before the compaction cut in the summary', async () => {
  const { proc } = await open(
    { toolCall: 'skill', arguments: { name: 'trail' } },
    { text: 'Loaded' },
    { text: 'ok' },
    { text: 'Summary of the work.' },
  );
  await proc.prompt('Load the trail skill.');
  await proc.prompt(long('Keep this'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).toContain('<skills-loaded>\nThese skills were loaded before this summary.');
  expect(compactions(proc).at(-1)?.summary).toContain('<skill>trail</skill>\n</skills-loaded>');
});

it('leaves out a skill loaded again after the compaction cut', async () => {
  const { proc } = await open(
    { toolCall: 'skill', arguments: { name: 'trail' } },
    { text: 'Loaded' },
    { toolCall: 'skill', arguments: { name: 'trail' } },
    { text: 'Loaded again' },
    { text: 'Summary of the work.' },
  );
  await proc.prompt('Load the trail skill.');
  await proc.prompt(long('Load it again'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).toBe('Summary of the work.');
});

it('keeps listing a skill from an earlier compaction', async () => {
  const { proc } = await open(
    { toolCall: 'skill', arguments: { name: 'trail' } },
    { text: 'Loaded' },
    { text: 'ok' },
    { text: 'First summary.' },
    { text: 'ok' },
    { text: 'Second summary.' },
  );
  await proc.prompt('Load the trail skill.');
  await proc.prompt(long('First'));
  await proc.compact();
  await proc.prompt(long('Second'));

  await proc.compact();

  expect(compactions(proc)).toHaveLength(2);
  expect(compactions(proc).at(-1)?.summary).toContain('<skill>trail</skill>');
});

it('keeps the file lists from an earlier compaction', async () => {
  const { proc } = await open(
    { toolCall: 'read', arguments: { path: 'notes.txt' } },
    { text: 'Read' },
    { text: 'ok' },
    { text: 'First summary.' },
    { text: 'ok' },
    { text: 'Second summary.' },
  );
  await proc.prompt('Read the notes.');
  await proc.prompt(long('First'));
  await proc.compact();
  await proc.prompt(long('Second'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).toContain('<read-files>\nnotes.txt\n</read-files>');
});

it('lists a skill loaded on the branch that a tree navigation leaves', async () => {
  const { proc } = await open(
    { text: 'Hello' },
    { toolCall: 'skill', arguments: { name: 'trail' } },
    { text: 'Loaded' },
    { text: 'Branch summary.' },
  );
  await proc.prompt('Hello.');
  const target = proc.branch().at(-1)?.id ?? '';
  await proc.prompt('Load the trail skill.');

  await proc.navigateTree(target, { summarize: true });

  const summary = proc.entries().findLast((entry) => entry.type === 'branch_summary');
  expect(summary?.type === 'branch_summary' && summary.summary).toContain('<skill>trail</skill>');
});

it('leaves out a skill that is still loaded on the branch a tree navigation enters', async () => {
  const { proc } = await open(
    { toolCall: 'skill', arguments: { name: 'trail' } },
    { text: 'Loaded' },
    { toolCall: 'skill', arguments: { name: 'trail' } },
    { text: 'Loaded again' },
    { text: 'Branch summary.' },
  );
  await proc.prompt('Load the trail skill.');
  const target = proc.branch().at(-1)?.id ?? '';
  await proc.prompt('Load it again.');

  await proc.navigateTree(target, { summarize: true });

  const summary = proc.entries().findLast((entry) => entry.type === 'branch_summary');
  expect(summary?.type === 'branch_summary' && summary.summary).not.toContain('<skills-loaded>');
});

it('keeps the file lists from an earlier branch summary on the branch it leaves', async () => {
  const { proc } = await open(
    { text: 'Hello' },
    { toolCall: 'read', arguments: { path: 'notes.txt' } },
    { text: 'Read' },
    { text: 'First branch summary.' },
    { text: 'ok' },
    { text: 'Second branch summary.' },
  );
  await proc.prompt('Hello.');
  const target = proc.branch().at(-1)?.id ?? '';
  await proc.prompt('Read the notes.');
  await proc.navigateTree(target, { summarize: true });
  await proc.prompt('More.');

  await proc.navigateTree(target, { summarize: true });

  const summary = proc.entries().findLast((entry) => entry.type === 'branch_summary');
  expect(summary?.type === 'branch_summary' && summary.summary).toContain(
    'Second branch summary.\n\n<read-files>\nnotes.txt\n</read-files>',
  );
});

it('points to rutter for the earlier conversation when the rutter skill is available', async () => {
  const { proc } = await openWith(['rutter'], { text: 'ok' }, { text: 'ok' }, { text: 'Summary of the work.' });
  await proc.prompt('Start.');
  await proc.prompt(long('Keep this'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).toBe(
    'Summary of the work.\n\n<earlier-conversation>\n' +
      'The full conversation before this summary is still in the session file. ' +
      'To recall its details, use the rutter skill and add --include-active to rutter commands.\n' +
      '</earlier-conversation>',
  );
});

it('lists a skill expanded from a /skill: command', async () => {
  const { proc } = await open({ text: 'Using it' }, { text: 'ok' }, { text: 'Summary of the work.' });
  await proc.prompt('/skill:trail');
  await proc.prompt(long('Keep this'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).toContain('<skill>trail</skill>');
});

const script = (code: string): ScriptStep => ({ toolCall: 'codemode', arguments: { code } });

it('lists a skill loaded from a codemode script', async () => {
  const { proc } = await openWithCodemode(
    script("return await tools.skill({ name: 'trail' });"),
    { text: 'Loaded' },
    { text: 'ok' },
    { text: 'Summary of the work.' },
  );
  await proc.prompt('Load the trail skill.');
  await proc.prompt(long('Keep this'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).toContain('<skill>trail</skill>');
});

it('names the file of a skill a codemode script loaded from outside the catalog', async () => {
  const { proc, box, model } = await openWithCodemode();
  const path = box.write('project/local/SKILL.md', '---\nname: local\ndescription: Local\n---\nUse local.\n');
  model.enqueue(
    script(`return await tools.skill({ source: 'filesystem', path: ${JSON.stringify(path)} });`),
    { text: 'Loaded' },
    { text: 'ok' },
    { text: 'Summary of the work.' },
  );
  await proc.prompt('Load the local skill.');
  await proc.prompt(long('Keep this'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).toContain(`<skill path="${path}">local</skill>`);
});

it('leaves out a skill a codemode script failed to load', async () => {
  const { proc } = await openWithCodemode(
    script("return await tools.skill({ name: 'missing' }).catch(() => 'none');"),
    { text: 'Not loaded' },
    { text: 'ok' },
    { text: 'Summary of the work.' },
  );
  await proc.prompt('Load the missing skill.');
  await proc.prompt(long('Keep this'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).not.toContain('<skills-loaded>');
});

it('leaves out a skill a codemode script loads again after the compaction cut', async () => {
  const { proc } = await openWithCodemode(
    { toolCall: 'skill', arguments: { name: 'trail' } },
    { text: 'Loaded' },
    script("return await tools.skill({ name: 'trail' });"),
    { text: 'Loaded again' },
    { text: 'Summary of the work.' },
  );
  await proc.prompt('Load the trail skill.');
  await proc.prompt(long('Load it again'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).toBe('Summary of the work.');
});

it('names the file of a skill loaded from outside the catalog', async () => {
  const { proc, box, model } = await open();
  const path = box.write('project/local/SKILL.md', '---\nname: local\ndescription: Local\n---\nUse local.\n');
  model.enqueue(
    { toolCall: 'skill', arguments: { source: 'filesystem', path } },
    { text: 'Loaded' },
    { text: 'ok' },
    { text: 'Summary of the work.' },
  );
  await proc.prompt('Load the local skill.');
  await proc.prompt(long('Keep this'));

  await proc.compact();

  expect(compactions(proc).at(-1)?.summary).toContain(`<skill path="${path}">local</skill>`);
});
