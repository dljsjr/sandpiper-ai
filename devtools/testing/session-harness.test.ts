import { existsSync, readFileSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CURRENT_SESSION_VERSION, type InlineExtension } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, runPrint, type Sandbox, startProcess } from './session-harness.js';

async function sandbox() {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  return box;
}

it('writes fixtures under the sandbox and removes them on disposal', async () => {
  const box = await sandbox();
  const path = box.write('project/docs/guide.md', 'contents');
  expect(path).toBe(join(box.cwd, 'docs', 'guide.md'));
  expect(readFileSync(path, 'utf8')).toBe('contents');
  expect(() => box.write('../escaped.md', 'no')).toThrow();

  await box.dispose();

  expect(existsSync(box.root)).toBe(false);
});

it('discovers skills under the sandbox home and restores the previous home on disposal', async () => {
  const outer = await sandbox();
  outer.write(
    'home/.agents/skills/parent-skill/SKILL.md',
    '---\nname: parent-skill\ndescription: Parent fixture\n---\n',
  );
  const inner = await sandbox();
  inner.write(
    'home/.agents/skills/sandbox-skill/SKILL.md',
    '---\nname: sandbox-skill\ndescription: Inner fixture\n---\n',
  );

  const entered = await startProcess(inner, createModelScript(), { resources: { noSkills: false } });
  onTestFinished(() => entered.dispose());
  expect(entered.runtime.services.resourceLoader.getSkills().skills.map((skill) => skill.name)).toEqual([
    'sandbox-skill',
  ]);
  await entered.dispose();
  await inner.dispose();

  const restored = await startProcess(outer, createModelScript(), { resources: { noSkills: false } });
  onTestFinished(() => restored.dispose());
  expect(restored.runtime.services.resourceLoader.getSkills().skills.map((skill) => skill.name)).toEqual([
    'parent-skill',
  ]);
});

it('rejects disposing an outer sandbox before the inner sandbox', async () => {
  const outer = await sandbox();
  const inner = await sandbox();

  expect(() => outer.dispose()).toThrow();

  await inner.dispose();
  await outer.dispose();
  expect(existsSync(outer.root)).toBe(false);
  expect(existsSync(inner.root)).toBe(false);
});

it('records requests and tool results from real Pi turns', async () => {
  const box = await sandbox();
  const model = createModelScript({ toolCall: 'probe', arguments: { n: 5 } }, { text: 'answer' }, { text: 'wake' });
  const proc = await startProcess(box, model, {
    resources: { systemPrompt: 'Fixture prompt' },
    extensions: [
      (pi) =>
        pi.registerTool({
          name: 'probe',
          label: 'Probe',
          description: 'Probe the tool boundary',
          parameters: Type.Object({ n: Type.Number() }),
          async execute(_id, { n }) {
            return { content: [{ type: 'text', text: String(n * 2) }], details: { value: n * 2 } };
          },
        }),
    ],
  });
  onTestFinished(() => proc.dispose());

  await proc.prompt('hello');
  await proc.trigger({ customType: 'test:wake', content: 'wake now' });

  expect(model.requests).toHaveLength(3);
  expect(model.requests[0]?.systemPrompt).toContain('Fixture prompt');
  expect(model.requests[0]?.toolNames).toContain('probe');
  expect(model.requests[2]?.messages.at(-1)).toMatchObject({
    role: 'user',
    content: [{ type: 'text', text: 'wake now' }],
  });
  expect(proc.toolResults()).toMatchObject([{ toolName: 'probe', isError: false, result: { details: { value: 10 } } }]);
  expect(proc.errors).toEqual([]);
});

it('fails the operation when Pi makes an unscripted model request', async () => {
  const box = await sandbox();
  const model = createModelScript();
  const proc = await startProcess(box, model, {});
  onTestFinished(() => proc.dispose());

  await expect(proc.prompt('unscripted')).rejects.toBeInstanceOf(Error);
  expect(model.requests).toHaveLength(1);
});

it('also fails on an unscripted request from session_start', async () => {
  const box = await sandbox();
  const model = createModelScript();
  await expect(
    startProcess(box, model, {
      extensions: [
        (pi) => {
          pi.on('session_start', () => {
            pi.sendMessage({ customType: 'test:wake', content: 'wake now', display: false }, { triggerTurn: true });
          });
        },
      ],
    }),
  ).rejects.toBeInstanceOf(Error);
  expect(model.requests).toHaveLength(1);
});

it('rebinds commands, events, and flags after new, resume, fork, and reload', async () => {
  const box = await sandbox();
  const model = createModelScript({ text: 'seed reply' }, { text: 'after reload' });
  const commands: InlineExtension = (pi) => {
    pi.registerFlag('label', { type: 'string' });
    pi.on('session_start', () => {
      pi.appendEntry('test:flag', pi.getFlag('label'));
    });
    pi.registerCommand('new-test-session', {
      async handler(_args, ctx) {
        await ctx.newSession();
      },
    });
    pi.registerCommand('resume-test-session', {
      async handler(path, ctx) {
        await ctx.switchSession(path);
      },
    });
    pi.registerCommand('fork-test-session', {
      async handler(id, ctx) {
        await ctx.fork(id, { position: 'at' });
      },
    });
    pi.registerCommand('reload-test-session', {
      async handler(_args, ctx) {
        await ctx.reload();
      },
    });
    pi.registerCommand('navigate-test-session', {
      async handler(id, ctx) {
        await ctx.navigateTree(id);
      },
    });
  };
  const proc = await startProcess(box, model, {
    extensions: [commands],
    flags: { label: 'flag value' },
    session: 'new-file',
  });
  onTestFinished(() => proc.dispose());
  await proc.prompt('hello');
  const file = proc.sessionFile();
  const entry = proc.branch().find((item) => item.type === 'message' && item.message.role === 'user');
  if (!file || !entry) throw new Error('The prompt did not produce a saved session');

  await proc.command('new-test-session');
  await proc.command('resume-test-session', file);
  expect(proc.sessionFile()).toBe(file);
  await proc.command('navigate-test-session', entry.id);
  expect(proc.branch().at(-1)?.id).toBe(entry.parentId);
  await proc.command('fork-test-session', entry.id);
  expect(proc.sessionFile()).not.toBe(file);
  await proc.command('reload-test-session');
  await proc.prompt('hello again');

  expect(proc.lifecycle.filter((event) => event.type === 'session_start').map((event) => event.reason)).toEqual([
    'startup',
    'new',
    'resume',
    'fork',
    'reload',
  ]);
  expect(proc.entries().at(-1)).toMatchObject({ type: 'message', message: { role: 'assistant' } });
  expect(proc.entries().filter((item) => item.type === 'custom')).toEqual(
    expect.arrayContaining([expect.objectContaining({ customType: 'test:flag', data: 'flag value' })]),
  );
  expect(proc.events.filter((event) => event.type === 'agent_settled')).toHaveLength(2);
  expect(proc.errors).toEqual([]);
});

it('writes a new session under the sandbox session directory after opening a file from another directory', async () => {
  const box = await sandbox();
  const model = createModelScript({ text: 'seed' }, { text: 'new session' });
  const seed = await startProcess(box, model, { session: 'new-file' });
  onTestFinished(() => seed.dispose());
  await seed.prompt('start');
  const savedFile = seed.sessionFile();
  if (!savedFile) throw new Error('The seed session was not saved');
  await seed.dispose();
  const fromElsewhere = join(box.cwd, basename(savedFile));
  renameSync(savedFile, fromElsewhere);

  const proc = await startProcess(box, model, { session: { open: fromElsewhere } });
  onTestFinished(() => proc.dispose());
  await proc.newSession();
  await proc.prompt('create a new session');

  const newFile = proc.sessionFile();
  if (!newFile) throw new Error('The new session was not saved');
  expect(dirname(newFile)).toBe(box.sessionDir);
  expect(existsSync(newFile)).toBe(true);
});

function writeSessionFixture(box: Sandbox): string {
  const header = {
    type: 'session',
    version: CURRENT_SESSION_VERSION,
    id: 'fixture',
    cwd: box.cwd,
    timestamp: new Date(0).toISOString(),
  };
  return box.write('sessions/fixture.jsonl', `${JSON.stringify(header)}\n`);
}

it('rejects switching an in-memory process to a saved session without replacing it', async () => {
  const box = await sandbox();
  const file = writeSessionFixture(box);
  const proc = await startProcess(box, createModelScript(), { session: 'memory' });
  onTestFinished(() => proc.dispose());
  const initialSession = proc.session;

  await expect(proc.switchSession(file)).rejects.toBeInstanceOf(TypeError);
  expect(proc.session).toBe(initialSession);
  expect(proc.sessionFile()).toBeUndefined();
});

it('rejects importing a session from an in-memory process before opening the source', async () => {
  const box = await sandbox();
  const proc = await startProcess(box, createModelScript(), {});
  onTestFinished(() => proc.dispose());

  await expect(proc.runtime.importFromJsonl(join(box.sessionDir, 'missing.jsonl'))).rejects.toBeInstanceOf(TypeError);
  expect(proc.sessionFile()).toBeUndefined();
});

it('rejects switching an in-memory print session from an extension command', async () => {
  const box = await sandbox();
  const file = writeSessionFixture(box);
  const model = createModelScript();
  const command: InlineExtension = (pi) => {
    pi.registerCommand('switch-test-session', {
      async handler(_args, ctx) {
        await ctx.switchSession(file);
      },
    });
  };

  await expect(
    runPrint(box, model, { extensions: [command] }, { initialMessage: '/switch-test-session' }),
  ).rejects.toBeInstanceOf(Error);
  expect(model.requests).toEqual([]);
});

it('records UI interactions, extension errors, and shutdown requests', async () => {
  const box = await sandbox();
  const proc = await startProcess(box, createModelScript(), {
    mode: 'tui',
    allowExtensionErrors: true,
    ui: { confirm: () => true },
    extensions: [
      (pi) => {
        pi.on('session_start', async (_event, ctx) => {
          if (await ctx.ui.confirm('Continue?', 'Test confirmation')) {
            ctx.ui.setStatus('test', 'confirmed');
            ctx.ui.notify('OK');
            ctx.shutdown();
          }
        });
        pi.registerCommand('fail', {
          async handler() {
            throw new Error('fixture error');
          },
        });
      },
    ],
  });
  onTestFinished(() => proc.dispose());

  await proc.command('fail');

  expect(proc.ui).toEqual([
    { kind: 'dialog', method: 'confirm', title: 'Continue?', answer: true },
    { kind: 'status', key: 'test', text: 'confirmed' },
    { kind: 'notify', message: 'OK', level: 'info' },
  ]);
  expect(proc.shutdownRequests).toBe(1);
  expect(proc.errors).toMatchObject([{ extensionPath: 'command:fail', event: 'command' }]);
});

it('records when extensions install and restore a custom header', async () => {
  const box = await sandbox();
  const proc = await startProcess(box, createModelScript(), {
    mode: 'tui',
    extensions: [
      (pi) => {
        pi.on('session_start', (_event, ctx) => {
          ctx.ui.setHeader(() => ({ render: () => [], invalidate: () => {} }));
          ctx.ui.setHeader(undefined);
        });
      },
    ],
  });
  onTestFinished(() => proc.dispose());

  expect(proc.ui).toEqual([
    { kind: 'header', installed: true },
    { kind: 'header', installed: false },
  ]);
});

it('rejects when an extension factory fails at startup', async () => {
  const box = await sandbox();
  await expect(
    startProcess(box, createModelScript(), {
      extensions: [
        {
          name: 'broken',
          factory() {
            throw new Error('fixture factory failure');
          },
        },
      ],
    }),
  ).rejects.toBeInstanceOf(AggregateError);
});

it('rejects when an extension factory fails on reload', async () => {
  const box = await sandbox();
  let loads = 0;
  const proc = await startProcess(box, createModelScript(), {
    extensions: [
      {
        name: 'broken-on-reload',
        factory() {
          if (++loads === 2) throw new Error('fixture reload failure');
        },
      },
    ],
  });
  onTestFinished(() => proc.dispose());

  await expect(proc.reload()).rejects.toBeInstanceOf(AggregateError);
  expect(loads).toBe(2);
});

const brokenTurn: InlineExtension = (pi) => {
  pi.on('before_agent_start', () => {
    throw new Error('fixture turn failure');
  });
};

it('rejects on unexpected extension handler errors', async () => {
  const box = await sandbox();
  const proc = await startProcess(box, createModelScript({ text: 'reply' }), { extensions: [brokenTurn] });
  onTestFinished(() => proc.dispose());

  await expect(proc.prompt('hello')).rejects.toMatchObject({ cause: { event: 'before_agent_start' } });
  expect(proc.errors).toMatchObject([{ event: 'before_agent_start' }]);
});

it('rejects an unscripted UI dialog even when extension errors are allowed', async () => {
  const box = await sandbox();
  await expect(
    startProcess(box, createModelScript(), {
      mode: 'tui',
      allowExtensionErrors: true,
      extensions: [
        (pi) => {
          pi.on('session_start', async (_event, ctx) => {
            await ctx.ui.input('Need an answer');
          });
        },
      ],
    }),
  ).rejects.toBeInstanceOf(Error);
});

it('rejects extension handler errors from real print mode', async () => {
  const box = await sandbox();
  const model = createModelScript({ text: 'reply' });
  await expect(runPrint(box, model, { extensions: [brokenTurn] }, { initialMessage: 'hello' })).rejects.toBeInstanceOf(
    Error,
  );
  expect(model.requests).toHaveLength(1);
});

it('returns the failing print exit code and error output when allowed', async () => {
  const box = await sandbox();
  const model = createModelScript({ error: 'scripted provider failure' });
  const result = await runPrint(box, model, { allowPrintErrors: true }, { initialMessage: 'hello' });

  expect(result).toEqual({ exitCode: 1, reply: '', errorOutput: expect.any(String) });
  expect(model.requests).toHaveLength(1);
});

it('rejects an unscripted request in real print mode even when print errors are allowed', async () => {
  const box = await sandbox();
  const model = createModelScript();
  await expect(
    runPrint(box, model, { allowPrintErrors: true }, { initialMessage: 'unscripted' }),
  ).rejects.toBeInstanceOf(Error);
  expect(model.requests).toHaveLength(1);
});

it('runs real print mode with one startup event and returns the reply', async () => {
  const box = await sandbox();
  const model = createModelScript({ text: 'printed answer' });
  let starts = 0;
  let shutdowns = 0;

  const result = await runPrint(
    box,
    model,
    {
      extensions: [
        (pi) => {
          pi.on('session_start', () => {
            starts++;
          });
          pi.on('session_shutdown', () => {
            shutdowns++;
          });
        },
      ],
    },
    { initialMessage: 'say something' },
  );

  expect(result).toEqual({ exitCode: 0, reply: 'printed answer\n' });
  expect(starts).toBe(1);
  expect(shutdowns).toBe(1);
});
