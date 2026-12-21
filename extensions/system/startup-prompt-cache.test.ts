import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createIdentityProcessState } from 'pi-identity';
import type { StartupPromptDependencies } from 'pi-system-prompt-ext/startup-prompt';
import { expect, it, vi } from 'vitest';
import {
  createModelScript,
  type HarnessProcess,
  type ModelScript,
  type ProcessOptions,
  type Sandbox,
} from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { loadSystemPromptTemplates } from '../../packages/core/src/system-prompt.js';
import type { Outcome } from './reporter.js';
import { registerStartupPromptHooks } from './startup-hooks.js';

const entryType = 'sandpiper:identity';
const defaultIdentity = 'expert software engineer working as a coding agent';
const jjArgs = ['git', 'colocation', 'status'];
const fakeTime = new Date(2026, 0, 1, 12).getTime();

function open(
  box: Sandbox,
  model: ModelScript,
  options: Omit<ProcessOptions, 'extensions'> = {},
  setup: {
    fake?: ReturnType<typeof createTestHost>;
    startupPrompt?: StartupPromptDependencies;
    diffDir?: string;
    append?: () => string;
    outcomes?: Outcome[];
  } = {},
) {
  const { fake = createTestHost({ now: fakeTime }), diffDir, startupPrompt, append, outcomes } = setup;
  const identityState = createIdentityProcessState();
  return testSession(box, model, {
    ...options,
    extensions: [
      (pi) => {
        if (append)
          pi.on('before_agent_start', (event) => {
            event.systemPromptOptions.appendSystemPrompt = append();
          });
        registerStartupPromptHooks(pi, {
          host: fake.host,
          startupPrompt,
          agentDir: box.agentDir,
          promptChangeDiffDir: diffDir,
          identityState,
          reporter: { report: (_ctx, outcome) => outcomes?.push(outcome) },
        });
      },
    ],
  });
}

function saved(proc: HarnessProcess): string {
  const file = proc.sessionFile();
  if (!file) throw new Error('Session was not saved');
  return file;
}

function identities(proc: HarnessProcess): unknown[] {
  return proc
    .entries()
    .flatMap((entry) => (entry.type === 'custom' && entry.customType === entryType ? [entry.data] : []));
}

function seed(box: Sandbox, identity: unknown): string {
  const session = SessionManager.create(box.cwd, box.sessionDir);
  session.appendCustomEntry(entryType, identity);
  session.appendMessage({
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'fixture',
    model: 'fixture',
    stopReason: 'stop',
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const path = session.getSessionFile();
  if (!path) throw new Error('Fixture session was not saved');
  return path;
}

it.each(['reload', 'new', 'resume', 'fork'] as const)(
  'refreshes cached VCS, profile and templates at %s, not between turns',
  async (transition) => {
    const box = await testSandbox();
    mkdirSync(join(box.cwd, '.jj'));
    const profile = box.write('agent/USER.md', 'Initial profile');
    const dir = join(box.root, 'templates');
    cpSync(dirname(loadSystemPromptTemplates().system_prompt.path), dir, { recursive: true });
    const fake = createTestHost({ now: fakeTime });
    const loadTemplates = vi.fn(() => loadSystemPromptTemplates(dir));
    fake.command('jj', jjArgs, { stdout: 'currently colocated with Git' });
    fake.command('jj', jjArgs, () => {
      throw new Error('fixture timeout');
    });
    const model = createModelScript({ text: 'first' }, { text: 'second' }, { text: 'after transition' });
    const proc = await open(
      box,
      model,
      { session: 'new-file', mode: 'tui' },
      { fake, startupPrompt: { loadTemplates } },
    );
    await proc.prompt('first');
    writeFileSync(profile, 'Updated profile');
    writeFileSync(join(dir, 'identity.md'), '<identity>Updated template</identity>\n');
    await proc.prompt('second');

    const first = model.requests[0]?.systemPrompt;
    expect(first).toContain('colocated_git="true"');
    expect(first).toContain('Initial profile');
    expect(first).toContain(defaultIdentity);
    expect(model.requests[1]?.systemPrompt).toBe(first);
    expect(fake.commands).toHaveLength(1);
    expect(loadTemplates).toHaveBeenCalledOnce();

    if (transition === 'reload') await proc.reload();
    if (transition === 'new') await proc.newSession();
    if (transition === 'resume')
      await proc.switchSession(seed(box, { version: 1, text: '<identity>saved</identity>' }));
    if (transition === 'fork') {
      const target = proc.entries().find((entry) => entry.type === 'message' && entry.message.role === 'user');
      if (!target) throw new Error('No fork target');
      await proc.fork(target.id, 'at');
    }
    await proc.prompt('after transition');
    const refreshed = model.requests[2]?.systemPrompt;
    expect(refreshed).toContain('system="jj"');
    expect(refreshed).not.toContain('colocated_git=');
    expect(refreshed).toContain('Updated profile');
    expect(refreshed).toContain(
      transition === 'resume' ? '<identity>saved</identity>' : '<identity>Updated template</identity>',
    );
    expect(fake.commands).toHaveLength(2);
    expect(loadTemplates).toHaveBeenCalledTimes(2);
    expect(proc.ui.filter(({ kind }) => kind === 'notify')).toEqual([]);
  },
);

it('caches unavailable jj results and a missing USER.md until reload', async () => {
  const box = await testSandbox();
  mkdirSync(join(box.cwd, '.jj'));
  const fake = createTestHost();
  fake.command('jj', jjArgs, { exitCode: 1 });
  fake.command('jj', jjArgs, { stdout: 'currently colocated with Git' });
  const model = createModelScript({ text: 'first' }, { text: 'second' }, { text: 'third' });
  const proc = await open(box, model, {}, { fake });
  await proc.prompt('first');
  box.write('agent/USER.md', 'New profile');
  await proc.prompt('second');
  expect(model.requests[0]?.systemPrompt).not.toContain('<user_profile>');
  expect(model.requests[1]?.systemPrompt).toBe(model.requests[0]?.systemPrompt);
  expect(fake.commands).toHaveLength(1);
  await proc.reload();
  await proc.prompt('after reload');
  expect(model.requests[2]?.systemPrompt).toContain('colocated_git="true"');
  expect(model.requests[2]?.systemPrompt).toContain('New profile');
  expect(fake.commands).toHaveLength(2);
});

it('does not reread an identity file across turns, reload, or a flagless resume', async () => {
  const box = await testSandbox();
  const text = '<identity>original</identity>';
  const path = box.write('identity.md', text);
  const model = createModelScript(...Array.from({ length: 4 }, () => ({ text: 'done' })));
  const first = await open(box, model, { flags: { identity: path }, session: 'new-file' });
  await first.prompt('before edits');
  writeFileSync(path, '<identity>edited</identity>');
  await first.prompt('after edits');
  await first.reload();
  await first.prompt('after reload');
  const file = saved(first);
  await first.dispose();
  rmSync(path);
  const resumed = await open(box, model, { session: { open: file } });
  await resumed.prompt('after resume');
  expect(identities(resumed)).toEqual([{ version: 1, text, path }]);
  expect(model.requests.every((request) => request.systemPrompt.includes(text))).toBe(true);
});

it('stores an explicit replacement only when the text or source differs', async () => {
  const box = await testSandbox();
  const text = '<identity>same text</identity>';
  const firstPath = box.write('first.md', text);
  const secondPath = box.write('second.md', text);
  const file = seed(box, { version: 1, text, path: firstPath });
  const proc = await open(box, createModelScript({ text: 'done' }), {
    flags: { identity: firstPath },
    session: { open: file },
  });
  expect(identities(proc)).toEqual([{ version: 1, text, path: firstPath }]);
  await proc.dispose();
  const replaced = await open(box, createModelScript({ text: 'done' }), {
    flags: { identity: secondPath },
    session: { open: file },
  });
  await replaced.prompt('save');
  expect(identities(replaced)).toEqual([
    { version: 1, text, path: firstPath },
    { version: 1, text, path: secondPath },
  ]);
});

it.each(['literal', 'long-literal', 'empty-file', 'empty-flag'] as const)('handles identity value %s', async (kind) => {
  const box = await testSandbox();
  const flag =
    kind === 'literal'
      ? join(box.root, 'missing.md')
      : kind === 'long-literal'
        ? 'repeat '.repeat(2_000)
        : kind === 'empty-file'
          ? box.write('empty.md', '')
          : '';
  const model = createModelScript({ text: 'done' }, { text: 'reload done' });
  const proc = await open(box, model, { flags: { identity: flag } });
  await proc.prompt('first');
  const expected =
    kind === 'empty-file'
      ? [{ version: 1, text: '', path: flag }]
      : kind === 'empty-flag'
        ? []
        : [{ version: 1, text: flag }];
  expect(identities(proc)).toEqual(expected);
  if (kind === 'literal') writeFileSync(flag, 'now a file');
  await proc.reload();
  await proc.prompt('second');
  expect(identities(proc)).toEqual(expected);
  expect(model.requests[1]?.systemPrompt).toBe(model.requests[0]?.systemPrompt);
});

it('recovers an unreadable flag on reload without persisting failed reads', async () => {
  const box = await testSandbox();
  const path = join(box.root, 'identity.md');
  symlinkSync(path, path);
  const outcomes: Outcome[] = [];
  const fake = createTestHost();
  const model = createModelScript({ text: 'after recovery' });
  const proc = await open(box, model, { flags: { identity: path } }, { outcomes, fake });
  await proc.prompt('blocked');
  expect(identities(proc)).toEqual([]);
  expect(model.requests).toEqual([]);
  expect(fake.exitCode).toBe(1);
  expect(outcomes).toMatchObject([
    { kind: 'flag-unreadable', recovery: 'reload-or-restart', cause: { code: 'ELOOP' } },
  ]);
  rmSync(path);
  const text = '<identity>recovered</identity>';
  writeFileSync(path, text);
  await proc.reload();
  await proc.prompt('after recovery');
  expect(identities(proc)).toEqual([{ version: 1, text, path }]);
  expect(model.requests[0]?.systemPrompt).toContain(text);
});

it('supersedes an unsupported saved identity with an explicit replacement', async () => {
  const box = await testSandbox();
  const unsupported = { version: 2, text: 'future format' };
  const text = '<identity>replacement</identity>';
  const model = createModelScript({ text: 'done' });
  const proc = await open(box, model, { flags: { identity: text }, session: { open: seed(box, unsupported) } });
  await proc.prompt('run');
  expect(identities(proc)).toEqual([unsupported, { version: 1, text }]);
  expect(model.requests[0]?.systemPrompt).toContain(text);
});

it('does not carry a saved identity to /new without an explicit flag', async () => {
  const box = await testSandbox();
  const text = '<identity>older session</identity>';
  const model = createModelScript({ text: 'before new' }, { text: 'after new' });
  const proc = await open(box, model, { session: { open: seed(box, { version: 1, text }) } });
  await proc.prompt('resume');
  await proc.newSession();
  await proc.prompt('new');
  expect(model.requests[0]?.systemPrompt).toContain(text);
  expect(model.requests[1]?.systemPrompt).toContain(defaultIdentity);
  expect(identities(proc)).toEqual([]);
});

it('blocks compaction and tree summaries when the current branch identity is invalid, without blocking navigation', async () => {
  const box = await testSandbox();
  const model = createModelScript({ text: 'first reply '.repeat(35) }, { text: 'second reply '.repeat(35) });
  const proc = await open(box, model, {
    settings: { compaction: { enabled: true, keepRecentTokens: 16, reserveTokens: 1_000 } },
  });
  await proc.prompt('first prompt '.repeat(35));
  await proc.prompt('second prompt '.repeat(35));
  const manager = proc.session.sessionManager;
  const target = proc.entries().find((entry) => entry.type === 'message' && entry.message.role === 'user');
  if (!target) throw new Error('Missing navigation target');
  const invalid = manager.appendCustomEntry(entryType, { version: 2, text: 'future format' });
  await expect(proc.session.compact()).rejects.toBeInstanceOf(Error);
  expect(proc.events.findLast((event) => event.type === 'compaction_end')).toMatchObject({ aborted: true });
  await proc.navigateTree(target.id, { summarize: true });
  expect(manager.getLeafId()).toBe(invalid);
  expect(model.requests).toHaveLength(2);
  await proc.navigateTree(target.id);
  expect(manager.getLeafId()).toBe(target.parentId);
});

it.each([true, false])(
  'warns on a changed Pi prompt and writes a diff only with a directory (%s)',
  async (hasDiffDir) => {
    const box = await testSandbox();
    const path = join(box.root, 'changes');
    mkdirSync(path);
    const model = createModelScript({ text: 'one' }, { text: 'two' }, { text: 'three' });
    let appendix = 'First Pi append';
    const outcomes: Outcome[] = [];
    const proc = await open(
      box,
      model,
      { mode: 'print' },
      { diffDir: hasDiffDir ? path : undefined, append: () => appendix, outcomes },
    );
    await proc.prompt('first');
    appendix = 'Changed Pi append';
    await proc.prompt('second');
    appendix = 'Third Pi append';
    await proc.prompt('third');
    expect(
      model.requests.map(({ systemPrompt }) => systemPrompt.match(/(?:First|Changed|Third) Pi append/)?.[0]),
    ).toEqual(['First Pi append', 'Changed Pi append', 'Third Pi append']);
    const file = `${fakeTime}-CHANGED-SYSPROMPT.diff`;
    const outcome = {
      domain: 'prompt',
      kind: 'changed',
      level: 'warning',
      diffPath: hasDiffDir ? join(path, file) : undefined,
    };
    expect(outcomes).toStrictEqual([outcome, outcome]);
    expect(readdirSync(path)).toEqual(hasDiffDir ? [file] : []);
    if (hasDiffDir) {
      const diff = readFileSync(join(path, file), 'utf8');
      expect(diff.match(/-<content>First Pi append<\/content>/g)).toHaveLength(2);
      expect(diff).toContain('+<content>Changed Pi append</content>');
      expect(diff).toContain('+<content>Third Pi append</content>');
    }
  },
);
