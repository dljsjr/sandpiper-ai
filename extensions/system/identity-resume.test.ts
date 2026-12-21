import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { type ExtensionFactory, SessionManager } from '@earendil-works/pi-coding-agent';
import type { IdentityOutcome } from 'pi-identity/identity-outcome';
import { beforeEach, expect, it, onTestFinished } from 'vitest';
import {
  createModelScript,
  createSandbox,
  type HarnessProcess,
  type ModelScript,
  type ProcessOptions,
  runPrint,
  type Sandbox,
  startProcess,
} from '../../devtools/testing/session-harness.js';
import { createTestTattlerTransport } from '../../devtools/testing/tattler-transport.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createTestReporter } from '../../devtools/testing/test-reporter.js';
import { createSandpiperExtensionFactories } from '../../packages/cli/sandpiper_resources.js';
import { createOnePasswordStartup } from '../onepassword/startup.js';

const IDENTITY_A = '<identity>Branch A</identity>';
const IDENTITY_B = '<identity>Branch B</identity>';
const DEFAULT_IDENTITY = 'expert software engineer working as a coding agent';
const EARLIER_REPLY = 'answer from a previous invocation';
const IDENTITY_ENTRY = 'sandpiper:identity';

let box: Sandbox;
let model: ModelScript;

beforeEach(async () => {
  const sandbox = await createSandbox();
  onTestFinished(() => sandbox.dispose());
  box = sandbox;
  model = createModelScript();
});

function identityProcess(
  options: Omit<ProcessOptions, 'extensions' | 'flags'> = {},
  flag?: string,
  probe?: ExtensionFactory,
) {
  const { outcomes, reporter } = createTestReporter();
  const exitCodes: number[] = [];
  const { host } = createTestHost({ tmpDir: box.root, homeDir: box.root });
  const core = createSandpiperExtensionFactories({
    host: {
      ...host,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    },
    onePassword: createOnePasswordStartup(host),
    agentDir: box.agentDir,
    tattlerRuntimeDir: undefined,
    tattlerTransport: createTestTattlerTransport().transport,
    promptChangeDiffDir: undefined,
    reporter,
  }).find((extension) => typeof extension !== 'function' && extension.name === 'sandpiper-core');
  if (!core) throw new Error('The Sandpiper identity extension was not included');
  return {
    outcomes,
    exitCodes,
    sessionEnv: host.env,
    options: {
      ...options,
      flags: flag === undefined ? undefined : { identity: flag },
      extensions: probe ? [probe, core] : [core],
    },
  };
}

async function start(options: ProcessOptions): Promise<HarnessProcess> {
  const proc = await startProcess(box, model, options);
  onTestFinished(() => proc.dispose());
  return proc;
}

function fileOf(proc: HarnessProcess): string {
  const file = proc.sessionFile();
  if (!file) throw new Error('Expected a persisted session');
  return file;
}

async function seed(identity: string | null = IDENTITY_A) {
  model.enqueue({ text: EARLIER_REPLY });
  const proc = await start(identityProcess({ session: 'new-file' }, identity ?? undefined).options);
  await proc.prompt('Seed first reply');
  const file = fileOf(proc);
  await proc.dispose();
  return SessionManager.open(file, box.sessionDir);
}

function savedFile(session: SessionManager): string {
  const file = session.getSessionFile();
  if (!file) throw new Error('Expected a persisted session');
  return file;
}

function replies(count: number) {
  model.enqueue(...Array.from({ length: count }, () => ({ text: 'Answer' })));
}

function probeExtension({
  startupTurn = false,
  edit,
}: {
  startupTurn?: boolean;
  edit?: 'replace' | 'remove';
} = {}): ExtensionFactory {
  return (pi) => {
    function respond() {
      return new Promise<void>((resolve) => {
        const off = pi.on('agent_settled', () => {
          off();
          resolve();
        });
        pi.sendMessage(
          { customType: 'identity-test:wake', content: 'Early turn', display: false },
          { triggerTurn: true },
        );
      });
    }
    pi.on('session_start', async ({ reason }) => {
      if (reason === 'new') {
        pi.sendMessage({ customType: 'identity-test:welcome', content: 'Welcome', display: true });
        await respond();
      } else if (startupTurn) {
        await respond();
      }
    });
    pi.registerCommand('identity-test-new', {
      async handler(_args, ctx) {
        await ctx.newSession();
      },
    });
    pi.registerCommand('identity-test-no-turn', { async handler() {} });
    pi.registerCommand('identity-test-resume', {
      async handler(path, ctx) {
        await ctx.switchSession(path);
      },
    });
    let navigateAgain: (() => Promise<unknown>) | undefined;
    pi.on('session_tree', async () => {
      if (navigateAgain) {
        const navigate = navigateAgain;
        navigateAgain = undefined;
        await navigate();
      } else {
        await respond();
      }
    });
    pi.registerCommand('identity-test-tree', {
      async handler(ids, ctx) {
        const [target, nested] = ids.split(' ');
        if (!target) throw new Error('Expected a tree target');
        if (nested) navigateAgain = () => ctx.navigateTree(nested);
        await ctx.navigateTree(target);
      },
    });
    let turns = 0;
    if (edit) {
      pi.on('turn_end', (event) => {
        if (edit === 'remove' && turns++ === 0) return;
        return {
          entries: [
            {
              type: 'context_edit',
              targetId: event.messageEntryId,
              replacement: edit === 'remove' ? null : { content: [{ type: 'text', text: 'REDACTED_FINAL' }] },
            },
          ],
        };
      });
    }
  };
}

function expectIdentities(...identities: string[]) {
  const recorded = model.requests.map(({ systemPrompt }) => systemPrompt.match(/<identity>(.*?)<\/identity>/s)?.[0]);
  expect(recorded).toHaveLength(identities.length);
  for (const [index, identity] of identities.entries()) {
    expect(recorded[index]).toContain(identity);
  }
}

it('restores the saved identity for a turn started by an earlier session_start handler', async () => {
  const file = savedFile(await seed());
  replies(2);
  const proc = await start(
    identityProcess({ session: { open: file } }, undefined, probeExtension({ startupTurn: true })).options,
  );
  await proc.prompt('Continue branch A');

  expectIdentities(IDENTITY_A, IDENTITY_A, IDENTITY_A);
});

it('does not apply the invocation flag to a session switched into from a command', async () => {
  const file = savedFile(await seed());
  replies(2);
  const configured = identityProcess({ session: 'new-file' }, IDENTITY_B, probeExtension({ startupTurn: true }));
  const proc = await start(configured.options);
  await proc.command('identity-test-resume', file);

  expectIdentities(IDENTITY_A, IDENTITY_B, IDENTITY_A);
  expect(proc.sessionFile()).toBe(file);
  expect(configured.sessionEnv).toEqual({
    SANDPIPER_SESSION_FILE: file,
    SANDPIPER_SESSION_ID: proc.session.sessionManager.getSessionId(),
  });
});

it('applies the flag to an early /new turn after a welcome message', async () => {
  replies(1);
  const proc = await start(identityProcess({ session: 'new-file' }, IDENTITY_B, probeExtension()).options);
  await proc.command('identity-test-new');

  expectIdentities(IDENTITY_B);
  expect(model.requests[0]?.messages).toContainEqual(
    expect.objectContaining({
      role: 'user',
      content: [{ type: 'text', text: 'Welcome' }],
    }),
  );
});

it.each([false, true])(
  'applies the flag on in-process resume before the first reply (pending user: %s)',
  async (pending) => {
    const first = await seed(null);
    const setup = first.getBranch().find((entry) => entry.type === 'model_change');
    if (!setup) throw new Error('Expected a saved session with a model setup entry');
    first.branch(setup.id);
    first.appendCustomEntry('identity-test:setup', {});
    if (pending) first.appendMessage({ role: 'user', content: 'No reply yet', timestamp: 0 });
    replies(2);

    const proc = await start(
      identityProcess({ session: 'new-file' }, IDENTITY_B, probeExtension({ startupTurn: true })).options,
    );
    await proc.command('identity-test-resume', savedFile(first));

    expectIdentities(DEFAULT_IDENTITY, IDENTITY_B, IDENTITY_B);
  },
);

it('keeps the default identity on in-process resume after a model reply', async () => {
  const file = savedFile(await seed(null));
  replies(2);
  const proc = await start(
    identityProcess({ session: 'new-file' }, IDENTITY_B, probeExtension({ startupTurn: true })).options,
  );
  await proc.command('identity-test-resume', file);

  expectIdentities(DEFAULT_IDENTITY, IDENTITY_B, DEFAULT_IDENTITY);
});

it.each(['print', 'json'] as const)(
  'blocks an early session_start turn and reports an unreadable identity once (%s)',
  async (mode) => {
    const path = join(box.cwd, 'identity-loop.md');
    symlinkSync(path, path);
    const configured = identityProcess({ mode }, path, probeExtension({ startupTurn: true }));
    const proc = await start(configured.options);
    await proc.prompt('Do not send');

    expect(configured.exitCodes).toEqual([1]);
    expect(configured.outcomes).toEqual([
      {
        domain: 'identity',
        level: 'error',
        kind: 'flag-unreadable',
        flag: path,
        cause: { code: 'ELOOP', message: expect.any(String) },
        recovery: 'reload-or-restart',
      },
    ]);
    expectIdentities();
  },
);

function savedIdentityFailure(entryId: string): IdentityOutcome {
  return { domain: 'identity', level: 'error', kind: 'saved-entry-invalid', entryId, recovery: 'restart-or-replace' };
}

it('uses the destination identity for a turn started by an earlier session_tree handler', async () => {
  const first = await seed();
  const file = savedFile(first);
  const target = first.getBranch().findLast((entry) => entry.type === 'message' && entry.message.role === 'assistant');
  if (!target) throw new Error('Expected an assistant turn to branch from');
  replies(2);

  const second = await start(identityProcess({ session: { open: file } }, IDENTITY_B).options);
  await second.prompt('Branch B');
  await second.dispose();
  const switched = await start(identityProcess({ session: { open: file } }, undefined, probeExtension()).options);
  await switched.command('identity-test-tree', target.id);

  expectIdentities(IDENTITY_A, IDENTITY_B, IDENTITY_A);
});

it.each([false, true])('reads the active branch after nested navigation (unsupported: %s)', async (unsupported) => {
  const first = await seed();
  const file = savedFile(first);
  const savedUser = first.getBranch().find((entry) => entry.type === 'message' && entry.message.role === 'user');
  if (!savedUser?.parentId) throw new Error('Expected a user entry with a parent');
  let parentId = savedUser.parentId;
  let userId = savedUser.id;
  if (unsupported) {
    first.branch(parentId);
    parentId = first.appendCustomEntry(IDENTITY_ENTRY, { version: 2, text: 'Newer identity format' });
    userId = first.appendMessage({ role: 'user', content: 'Unsupported branch', timestamp: Date.now() });
  }
  replies(unsupported ? 1 : 2);
  const second = await start(identityProcess({ session: { open: file } }, IDENTITY_B).options);
  await second.prompt('Branch B');
  await second.dispose();

  const configured = identityProcess({ session: { open: file } }, undefined, probeExtension());
  const switched = await start(configured.options);
  await switched.command('identity-test-tree', `${parentId} ${userId}`);

  if (unsupported) {
    expect(configured.exitCodes).toEqual([1]);
    expect(configured.outcomes).toEqual([savedIdentityFailure(parentId)]);
    expectIdentities(IDENTITY_A, IDENTITY_B);
  } else {
    expect(configured.exitCodes).toEqual([]);
    expectIdentities(IDENTITY_A, IDENTITY_B, IDENTITY_A);
  }
});

it('keeps the historical print reply only if there was no attempted input', async () => {
  const file = savedFile(await seed());
  const print = (initialMessage?: string) =>
    runPrint(box, model, identityProcess({ session: { open: file } }, undefined, probeExtension()).options, {
      initialMessage,
    });

  expect(await print()).toEqual({ exitCode: 0, reply: `${EARLIER_REPLY}\n` });
  expect(await print('/identity-test-no-turn')).toEqual({ exitCode: 0, reply: '' });
  expectIdentities(IDENTITY_A);
});

it('prints the final projected reply after a turn-end replacement', async () => {
  replies(1);
  const result = await runPrint(
    box,
    model,
    identityProcess({}, undefined, probeExtension({ edit: 'replace' })).options,
    { initialMessage: 'Answer and replace' },
  );

  expect(result).toEqual({ exitCode: 0, reply: 'REDACTED_FINAL\n' });
});

it('does not print a removed final reply or fall back to a reply from an earlier turn', async () => {
  replies(2);
  const result = await runPrint(
    box,
    model,
    identityProcess({}, undefined, probeExtension({ edit: 'remove' })).options,
    { initialMessage: 'Keep this reply', messages: ['Remove the final reply'] },
  );

  expect(result).toEqual({ exitCode: 0, reply: '' });
  expect(model.requests).toHaveLength(2);
});

it('does not print or persist a turn rejected due to an invalid saved identity', async () => {
  const first = await seed();
  const file = savedFile(first);
  const entryId = first.appendCustomEntry(IDENTITY_ENTRY, { version: 2, text: 'Newer identity format' });
  const configured = identityProcess({ session: { open: file } });
  const result = await runPrint(box, model, configured.options, { initialMessage: 'Do not send' });

  expect(configured.exitCodes).toEqual([1]);
  expect(result.reply).toBe('');
  expect(configured.outcomes).toEqual([savedIdentityFailure(entryId)]);
  expectIdentities(IDENTITY_A);
  const repaired = SessionManager.open(file, box.sessionDir);
  repaired.appendCustomEntry(IDENTITY_ENTRY, { version: 1, text: IDENTITY_A });
  replies(1);
  const resumed = await start(identityProcess({ session: { open: file } }).options);
  await resumed.prompt('Send after repair');

  const users = resumed
    .entries()
    .flatMap((entry) => (entry.type === 'message' && entry.message.role === 'user' ? [entry.message.content] : []));
  expect(users).toEqual([[{ type: 'text', text: 'Seed first reply' }], [{ type: 'text', text: 'Send after repair' }]]);
  expectIdentities(IDENTITY_A, IDENTITY_A);
});

it('does not send an extension-triggered request with an invalid saved identity', async () => {
  const first = await seed();
  const file = savedFile(first);
  const entryId = first.appendCustomEntry(IDENTITY_ENTRY, { version: 2, text: 'Newer identity format' });
  const configured = identityProcess({ session: { open: file } });
  const proc = await start(configured.options);
  await proc.trigger({ customType: 'identity-test:wake', content: 'Do not send' });
  await proc.reload();

  expect(configured.exitCodes).toEqual([1]);
  expect(configured.outcomes).toEqual([savedIdentityFailure(entryId)]);
  expectIdentities(IDENTITY_A);
});

it.each(['rpc', 'tui'] as const)('continues reporting failures on later attempts in %s mode', async (mode) => {
  const first = await seed();
  const file = savedFile(first);
  const entryId = first.appendCustomEntry(IDENTITY_ENTRY, { version: 2, text: 'Newer identity format' });
  const configured = identityProcess({ mode, session: { open: file } });
  const proc = await start(configured.options);
  await proc.prompt('Do not send');

  expect(configured.exitCodes).toEqual([]);
  const failure = savedIdentityFailure(entryId);
  expect(configured.outcomes).toEqual([failure, failure]);
  expectIdentities(IDENTITY_A);
});
