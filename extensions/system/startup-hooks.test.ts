import { join } from 'node:path';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL } from 'pi-system-prompt-ext/prompt-contributions';
import type { RenderedText } from 'pi-system-prompt-ext/prompt-template';
import type { StartupPromptDependencies } from 'pi-system-prompt-ext/startup-prompt';
import { expect, it, vi } from 'vitest';
import {
  createModelScript,
  type ModelScript,
  type ProcessOptions,
  type Sandbox,
} from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createTestReporter } from '../../devtools/testing/test-reporter.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import {
  registerSessionContinuityHooks,
  registerStartupPromptHooks,
  type StartupPromptHookOptions,
} from './startup-hooks.js';

const dateEntry = 'sandpiper:session-start-date';
const text = '<system_prompt>sandpiper</system_prompt>';
const build = (result: RenderedText = { text, spans: [] }) =>
  vi.fn<NonNullable<StartupPromptDependencies['buildSystemPrompt']>>(() => ({ ...result, blocks: [] }));

async function open(
  box: Sandbox,
  model: ModelScript,
  options: Omit<ProcessOptions, 'extensions'> = {},
  overrides: Partial<StartupPromptHookOptions> = {},
  extra: ExtensionFactory[] = [],
) {
  const fake = createTestHost({ now: new Date(2026, 8, 9, 10).getTime() });
  const buildSystemPrompt = build();
  const proc = await testSession(box, model, {
    ...options,
    extensions: [
      (pi) => {
        registerStartupPromptHooks(pi, {
          agentDir: box.agentDir,
          host: fake.host,
          promptChangeDiffDir: undefined,
          reporter: { report: () => {} },
          ...overrides,
          startupPrompt: { buildSystemPrompt, ...overrides.startupPrompt },
        });
        registerSessionContinuityHooks(pi, fake.host.env);
      },
      ...extra,
    ],
  });
  return { proc, fake, buildSystemPrompt };
}

it('uses the sandbox project and agent settings to build the first prompt', async () => {
  const box = await testSandbox();
  const model = createModelScript({ text: 'done' });
  const detectVersionControl = vi.fn(async () => ({ system: 'none' as const }));
  const readUserProfile = vi.fn(() => 'profile');
  const { proc, buildSystemPrompt } = await open(
    box,
    model,
    {},
    { startupPrompt: { detectVersionControl, readUserProfile } },
  );
  await proc.prompt('hello');

  expect(detectVersionControl.mock.calls).toMatchObject([[box.cwd, { run: expect.any(Function) }]]);
  expect(readUserProfile.mock.calls).toMatchObject([[{ agentDir: box.agentDir }]]);
  expect(buildSystemPrompt).toHaveBeenCalledWith(
    expect.objectContaining({
      userProfile: 'profile',
      userProfilePath: join(box.agentDir, 'USER.md'),
      versionControl: { system: 'none' },
    }),
    expect.objectContaining({ cwd: box.cwd }),
  );
  expect(model.requests[0]?.systemPrompt).toContain(text);
});

it('aborts the turn before a model request and sets a print exit status when construction fails', async () => {
  const model = createModelScript();
  const cause = new Error('fixture render failure');
  const { proc, fake } = await open(
    await testSandbox(),
    model,
    {},
    {
      startupPrompt: {
        buildSystemPrompt: () => {
          throw cause;
        },
      },
    },
  );
  await expect(proc.prompt('do not send')).rejects.toMatchObject({ cause: { event: 'before_agent_start' } });
  expect(fake.exitCode).toBe(1);
  expect(model.requests).toEqual([]);
});

it.each([undefined, 'User-provided prompt'])(
  'preserves the original start date and session paths across turns and resume (initial prompt: %s)',
  async (systemPrompt) => {
    const box = await testSandbox();
    const model = createModelScript({ text: 'first' }, { text: 'second' }, { text: 'resumed' });
    const first = await open(box, model, { session: 'new-file', resources: { systemPrompt } });
    await first.proc.prompt('hello');
    first.fake.setTime(new Date(2026, 8, 10, 10).getTime());
    await first.proc.prompt('again');
    const file = first.proc.sessionFile();
    if (!file) throw new Error('Session not saved');
    expect(first.fake.host.env).toEqual({
      SANDPIPER_SESSION_ID: first.proc.session.sessionManager.getSessionId(),
      SANDPIPER_SESSION_FILE: file,
    });
    await first.proc.dispose();
    const nextHost = createTestHost({ now: new Date(2026, 8, 11, 10).getTime() });
    const next = await open(box, model, { session: { open: file } }, { host: nextHost.host });
    await next.proc.prompt('resume');
    expect(
      next.proc.entries().filter((entry) => entry.type === 'custom' && entry.customType === dateEntry),
    ).toMatchObject([{ data: { version: 1, date: '2026-09-09' } }]);
    expect(
      [...first.buildSystemPrompt.mock.calls, ...next.buildSystemPrompt.mock.calls].map(
        ([input]) => input.sessionStartDate,
      ),
    ).toEqual(Array(systemPrompt ? 1 : 3).fill('2026-09-09'));
  },
);

it('collects public startup contributions once, deduplicates ids and orders phases', async () => {
  const model = createModelScript({ text: 'first' }, { text: 'second' });
  const getContent = vi.fn(() => '<memory>recent facts</memory>');
  const { proc } = await open(await testSandbox(), model, {}, {}, [
    (pi) => {
      pi.on('session_start', () => {
        pi.events.emit(SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL, {
          id: 'header',
          phase: 'prepend',
          getContent: () => '<header/>',
        });
        pi.events.emit(SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL, {
          id: 'header',
          phase: 'prepend',
          getContent: () => '<duplicate/>',
        });
        pi.events.emit(SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL, { id: 'yaams-memory-bootstrap', getContent });
      });
    },
  ]);
  await proc.prompt('first');
  await proc.prompt('second');
  expect(getContent).toHaveBeenCalledOnce();
  expect(model.requests).toHaveLength(2);
  for (const request of model.requests)
    expect(request.systemPrompt.startsWith(`<header/>\n\n${text}\n\n<memory>recent facts</memory>`)).toBe(true);
});

it('reports a failed contribution once, without dropping other contributions or aborting the turn', async () => {
  const model = createModelScript({ text: 'first' }, { text: 'second' });
  const { reporter, outcomes } = createTestReporter();
  const { proc } = await open(await testSandbox(), model, { mode: 'print' }, { reporter }, [
    (pi) => {
      pi.on('session_start', () => {
        pi.events.emit(SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL, {
          id: 'broken',
          getContent: async () => {
            throw new Error('fixture contribution failure');
          },
        });
        pi.events.emit(SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL, { id: 'valid', getContent: () => '<memory/>' });
      });
    },
  ]);
  await proc.prompt('first');
  await proc.prompt('second');
  expect(outcomes).toEqual([
    {
      domain: 'prompt',
      kind: 'contribution-failed',
      level: 'error',
      contributionId: 'broken',
      cause: 'fixture contribution failure',
    },
  ]);
  expect(model.requests.map(({ messages }) => getCurrentSystemMessage(messages)?.sections?.preamble)).toEqual(
    Array(2).fill(`${text}\n\n<memory/>`),
  );
});

it('runs the diagnostic command without a model request and maps spans past prepended contributions', async () => {
  const model = createModelScript({ text: 'done' });
  const onPrompt = vi.fn();
  const onPreamble = vi.fn();
  const span = { start: 15, end: 24, path: '/fixture/template.md', sourceStart: 0, sourceEnd: 9 };
  const parts = [{ content: 'appended', path: '/fixture/append.md' }];
  const buildSystemPrompt = build({ text, spans: [span] });
  const { proc } = await open(
    await testSandbox(),
    model,
    {},
    {
      startupPrompt: { buildSystemPrompt },
      diagnosticCommand: { commandName: 'diagnose', onPrompt, onPreamble, appendSystemPromptParts: () => parts },
    },
    [
      (pi) => {
        pi.on('session_start', () => {
          pi.events.emit(SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL, {
            id: 'header',
            phase: 'prepend',
            getContent: () => '<header/>',
          });
        });
      },
    ],
  );
  await proc.command('diagnose');
  expect(onPrompt).toHaveBeenCalledExactlyOnceWith(`<header/>\n\n${text}`, { identity: undefined });
  expect(model.requests).toEqual([]);
  await proc.prompt('send');
  expect(onPreamble).toHaveBeenCalledExactlyOnceWith(
    {
      text: `<header/>\n\n${text}`,
      spans: [{ ...span, start: 26, end: 35 }],
    },
    [],
  );
  expect(buildSystemPrompt.mock.calls.map(([input]) => input.appendSystemPromptParts)).toEqual([parts, parts]);
});
