import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type BuildSystemPromptOptions,
  type CustomEntry,
  SessionManager,
  type SessionStartEvent,
} from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIdentityProcessState, registerStartupPromptHooks } from './startup-hooks.js';

const execFileSync = vi.hoisted(() => vi.fn());
const templateDir = vi.hoisted((): { current?: string } => ({}));
const shippedTemplateDir = join(dirname(fileURLToPath(import.meta.url)), '../../packages/core/system-prompt');

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync,
}));
vi.mock('../../packages/core/src/system-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../packages/core/src/system-prompt.js')>();
  return {
    ...actual,
    loadSystemPromptTemplates: (dir?: string) => actual.loadSystemPromptTemplates(dir ?? templateDir.current),
  };
});
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  appendFileSync: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, stat: vi.fn(actual.stat), readFile: vi.fn(actual.readFile) };
});

function createPromptSession(
  cwd: string,
  identity?: string,
  mode: 'tui' | 'print' | 'json' = 'tui',
  promptChangeDiffDir?: string,
) {
  type Handler = (...args: readonly unknown[]) => unknown;
  const handlers = new Map<string, Handler>();
  const notify = vi.fn();
  const report = vi.fn();
  const setExitCode = vi.fn();
  let sessionManager = SessionManager.inMemory(cwd);
  const ctx = {
    cwd,
    mode,
    abort: vi.fn(),
    get sessionManager() {
      return sessionManager;
    },
    ui: { notify },
  };
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerFlag: vi.fn(),
    getFlag: (name: string) => (name === 'identity' ? identity : undefined),
    appendEntry: (customType: string, data?: unknown) => sessionManager.appendCustomEntry(customType, data),
    events: { on: () => () => {} },
    getAllTools: () => [],
  } as unknown as Parameters<typeof registerStartupPromptHooks>[0];
  let identityState = createIdentityProcessState();
  return {
    notify,
    report,
    setExitCode,
    input: () => handlers.get('input')?.({ type: 'input', text: 'hello' }, ctx),
    beforeCompact: () => handlers.get('session_before_compact')?.({ type: 'session_before_compact' }, ctx),
    beforeTree: (userWantsSummary: boolean) =>
      handlers.get('session_before_tree')?.({ type: 'session_before_tree', preparation: { userWantsSummary } }, ctx),
    navigate: async (entryId: string) => {
      const oldLeafId = sessionManager.getLeafId();
      sessionManager.branch(entryId);
      await handlers.get('session_tree')?.({ type: 'session_tree', oldLeafId, newLeafId: entryId }, ctx);
    },
    get sessionManager() {
      return sessionManager;
    },
    start: (reason: SessionStartEvent['reason'], nextSession = sessionManager) => {
      sessionManager = nextSession;
      if (reason === 'startup') identityState = createIdentityProcessState();
      handlers.clear();
      registerStartupPromptHooks(pi, {
        agentDir: cwd,
        promptChangeDiffDir,
        identityState,
        setExitCode,
        reporter: { report },
      });
      return handlers.get('session_start')?.({ type: 'session_start', reason }, ctx);
    },
    build: async (options: Partial<BuildSystemPromptOptions> = {}) => {
      const systemPromptOptions: BuildSystemPromptOptions = { cwd, ...options };
      await handlers.get('before_agent_start')?.({ systemPromptOptions }, ctx);
      return systemPromptOptions.customPrompt;
    },
  };
}

function identityEntries(sessionManager: SessionManager) {
  return sessionManager
    .getEntries()
    .filter((entry): entry is CustomEntry => entry.type === 'custom' && entry.customType === 'sandpiper:identity');
}

const sessionStartReasons = ['startup', 'reload', 'new', 'resume', 'fork'] as const;

describe('session-scoped startup prompt inputs', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sandpiper-prompt-cache-'));
    vi.mocked(execFileSync).mockReset();
    vi.mocked(appendFileSync).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    templateDir.current = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it.each(sessionStartReasons)(
    'keeps the first jj detection for two builds and refreshes it at session_start (%s)',
    async (reason) => {
      mkdirSync(join(root, '.jj'));
      vi.mocked(execFileSync).mockReturnValue('currently colocated with Git');
      const session = createPromptSession(root);
      await session.start('startup');
      const first = await session.build();
      expect(first).toContain('colocated_git="true"');

      vi.mocked(execFileSync).mockImplementation(() => {
        throw new Error('jj timed out');
      });
      expect(await session.build()).toBe(first);
      expect(execFileSync).toHaveBeenCalledTimes(1);
      expect(session.notify).not.toHaveBeenCalled();
      expect(appendFileSync).not.toHaveBeenCalled();

      await session.start(reason);
      const refreshed = await session.build();
      expect(refreshed).not.toContain('colocated_git=');
      expect(refreshed).toContain('system="jj"');
      expect(execFileSync).toHaveBeenCalledTimes(2);
    },
  );

  it.each(sessionStartReasons)(
    'keeps USER.md unchanged for two builds and reads edits after session_start (%s)',
    async (reason) => {
      const profile = join(root, 'USER.md');
      writeFileSync(profile, 'Original user profile');
      const session = createPromptSession(root);
      await session.start('startup');
      const first = await session.build();
      expect(first).toContain('Original user profile');

      writeFileSync(profile, 'Edited user profile');
      expect(await session.build()).toBe(first);

      await session.start(reason);
      const refreshed = await session.build();
      expect(refreshed).toContain('Edited user profile');
      expect(refreshed).not.toContain('Original user profile');
    },
  );

  it.each(sessionStartReasons)(
    'keeps the prompt templates unchanged for two builds and reads edits after session_start (%s)',
    async (reason) => {
      templateDir.current = join(root, 'templates');
      cpSync(shippedTemplateDir, templateDir.current, { recursive: true });
      const session = createPromptSession(root);
      await session.start('startup');
      const first = await session.build();
      expect(first).toContain('expert software engineer working as a coding agent');

      writeFileSync(join(templateDir.current, 'identity.md'), '<identity>Edited template</identity>\n');
      expect(await session.build()).toBe(first);

      await session.start(reason);
      const refreshed = await session.build();
      expect(refreshed).toContain('<identity>Edited template</identity>');
      expect(refreshed).not.toContain('expert software engineer working as a coding agent');
    },
  );

  it('restores a stored identity without the flag or its source file', async () => {
    const path = join(root, 'identity.md');
    const text = '<identity>Original identity</identity>';
    writeFileSync(path, text);
    const original = createPromptSession(root, path);
    await original.start('startup');
    expect(await original.build()).toContain(text);
    expect(identityEntries(original.sessionManager)).toMatchObject([{ data: { version: 1, text, path } }]);

    rmSync(path);
    expect(await original.build()).toContain(text);
    const resumed = createPromptSession(root);
    await resumed.start('startup', original.sessionManager);
    const prompt = await resumed.build({ appendSystemPrompt: 'New prompt input' });
    expect(prompt).toContain('New prompt input');
    expect(prompt).toContain(text);
    expect(identityEntries(resumed.sessionManager)).toHaveLength(1);
  });

  it('uses the default identity on flagless startup of a session with no stored override', async () => {
    const session = createPromptSession(root);
    await session.start('startup');

    expect(await session.build()).toContain('expert software engineer working as a coding agent');
    expect(identityEntries(session.sessionManager)).toHaveLength(0);
  });

  it('appends an explicit startup override only when it differs and restores the latest one', async () => {
    const path = join(root, 'identity.md');
    const original = createPromptSession(root, path);
    writeFileSync(path, '<identity>Previous</identity>');
    await original.start('startup');
    await original.start('startup');
    expect(identityEntries(original.sessionManager)).toHaveLength(1);

    writeFileSync(path, '<identity>Replacement</identity>');
    await original.start('startup');
    expect(await original.build()).toContain('<identity>Replacement</identity>');
    expect(identityEntries(original.sessionManager)).toHaveLength(2);

    const resumed = createPromptSession(root);
    await resumed.start('startup', original.sessionManager);
    expect(await resumed.build()).toContain('<identity>Replacement</identity>');
    expect(identityEntries(resumed.sessionManager)).toHaveLength(2);
  });

  it('updates the source path when startup sets the same identity text from another file', async () => {
    const text = '<identity>Same text</identity>';
    const originalPath = join(root, 'identity.md');
    const replacementPath = join(root, 'replacement.md');
    writeFileSync(originalPath, text);
    writeFileSync(replacementPath, text);
    const original = createPromptSession(root, originalPath);
    await original.start('startup');

    const replacement = createPromptSession(root, replacementPath);
    await replacement.start('startup', original.sessionManager);
    expect(identityEntries(replacement.sessionManager).map((entry) => entry.data)).toEqual([
      { version: 1, text, path: originalPath },
      { version: 1, text, path: replacementPath },
    ]);
  });

  it('restores the identity from the active branch, not a newer entry on another branch', async () => {
    const originalIdentity = '<identity>On this branch</identity>';
    const original = createPromptSession(root, originalIdentity);
    await original.start('startup');
    const manager = original.sessionManager;
    const branchPoint = manager.appendMessage({ role: 'user', content: 'Branch point', timestamp: 0 });

    const otherBranch = createPromptSession(root, '<identity>On another branch</identity>');
    await otherBranch.start('startup', manager);
    manager.branch(branchPoint);
    manager.appendMessage({ role: 'user', content: 'Continue on the original branch', timestamp: 1 });

    const resumed = createPromptSession(root);
    await resumed.start('startup', manager);
    expect(await resumed.build()).toContain(originalIdentity);
  });

  it('switches identity on tree navigation and resets the prompt comparison baseline', async () => {
    const first = createPromptSession(root, '<identity>Identity A</identity>');
    await first.start('startup');
    const target = first.sessionManager.appendMessage({ role: 'user', content: 'First branch', timestamp: 0 });
    const second = createPromptSession(root, '<identity>Identity B</identity>');
    await second.start('startup', first.sessionManager);
    expect(await second.build()).toContain('<identity>Identity B</identity>');

    await second.navigate(target);
    expect(await second.build()).toContain('<identity>Identity A</identity>');
    expect(second.notify).not.toHaveBeenCalled();
    expect(appendFileSync).not.toHaveBeenCalled();
    expect(identityEntries(second.sessionManager)).toHaveLength(2);
  });

  it.each([
    ['stat', stat],
    ['readFile', readFile],
  ] as const)(
    'blocks prompts if %s fails and retries on reload without persisting bad data',
    async (_operation, fsCall) => {
      const path = join(root, 'unreadable.md');
      const text = '<identity>File identity</identity>';
      writeFileSync(path, text);
      vi.mocked(fsCall).mockRejectedValueOnce(
        Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
      );
      const session = createPromptSession(root, path);

      await session.start('startup');
      expect(identityEntries(session.sessionManager)).toHaveLength(0);
      expect(await session.input()).toEqual({ action: 'handled' });
      expect(session.report).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          kind: 'flag-unreadable',
          recovery: 'reload-or-restart',
          cause: expect.objectContaining({ code: 'EACCES' }),
        }),
      );

      await session.start('reload');
      expect(await session.input()).toBeUndefined();
      expect(await session.build()).toContain(text);
      expect(identityEntries(session.sessionManager)).toHaveLength(1);
    },
  );

  it('treats long text as a literal identity', async () => {
    const text = 'literal identity '.repeat(500);
    const session = createPromptSession(root, text);
    await session.start('startup');
    expect(identityEntries(session.sessionManager).map((entry) => entry.data)).toEqual([{ version: 1, text }]);
  });

  it('supersedes an unsupported stored identity when an explicit flag is given', async () => {
    const manager = SessionManager.inMemory(root);
    manager.appendCustomEntry('sandpiper:identity', { version: 2, text: 'Future identity' });
    const session = createPromptSession(root, '<identity>Replacement</identity>');
    await session.start('startup', manager);

    expect(await session.build()).toContain('<identity>Replacement</identity>');
    expect(identityEntries(manager).map((entry) => entry.data)).toEqual([
      { version: 2, text: 'Future identity' },
      { version: 1, text: '<identity>Replacement</identity>' },
    ]);
  });

  it.each(['print', 'json'] as const)(
    'blocks prompts and reports failure in %s mode for an unsupported entry',
    async (mode) => {
      const session = createPromptSession(root, undefined, mode);
      const entryId = session.sessionManager.appendCustomEntry('sandpiper:identity', {
        version: 2,
        text: 'Future identity',
      });

      await session.start('startup');
      expect(await session.input()).toEqual({ action: 'handled' });
      expect(session.setExitCode).toHaveBeenCalledWith(1);
      expect(session.report).toHaveBeenCalledWith(expect.anything(), {
        domain: 'identity',
        level: 'error',
        kind: 'saved-entry-invalid',
        recovery: 'restart-or-replace',
        entryId,
      });
    },
  );

  it('blocks Pi summarization requests but allows tree navigation without a summary after an identity failure', async () => {
    const session = createPromptSession(root);
    session.sessionManager.appendCustomEntry('sandpiper:identity', { version: 2, text: 'Future identity' });
    await session.start('startup');

    expect(await session.beforeCompact()).toEqual({ cancel: true });
    expect(await session.beforeTree(true)).toEqual({ cancel: true });
    expect(await session.beforeTree(false)).toBeUndefined();
  });

  it('treats an empty flag value as unset', async () => {
    const session = createPromptSession(root, '');
    await session.start('startup');
    expect(await session.build()).toContain('expert software engineer working as a coding agent');
    expect(identityEntries(session.sessionManager)).toHaveLength(0);
  });

  it('stores a valid empty file as an identity override', async () => {
    const path = join(root, 'empty.md');
    writeFileSync(path, '');
    const fromFile = createPromptSession(root, path);
    await fromFile.start('startup');
    expect(await fromFile.build()).not.toContain('expert software engineer working as a coding agent');
    expect(identityEntries(fromFile.sessionManager).map((entry) => entry.data)).toEqual([
      { version: 1, text: '', path },
    ]);
  });

  it('applies the process flag to a new session after visiting another session', async () => {
    const processIdentity = '<identity>From the flag</identity>';
    const session = createPromptSession(root, processIdentity);
    await session.start('startup');
    await session.start('resume', SessionManager.inMemory(root));
    await session.start('new', SessionManager.inMemory(root));

    expect(await session.build()).toContain(processIdentity);
    expect(identityEntries(session.sessionManager)).toMatchObject([{ data: { version: 1, text: processIdentity } }]);
  });

  it('does not carry a resumed identity to a new session without the flag', async () => {
    const original = createPromptSession(root, '<identity>Stored identity</identity>');
    await original.start('startup');
    const session = createPromptSession(root);
    await session.start('startup', original.sessionManager);
    expect(await session.build()).toContain('<identity>Stored identity</identity>');

    await session.start('new', SessionManager.inMemory(root));
    expect(await session.build()).toContain('expert software engineer working as a coding agent');
    expect(identityEntries(session.sessionManager)).toHaveLength(0);
  });

  it.each(['resume', 'fork'] as const)('uses the target identity on %s instead of the flag', async (reason) => {
    const targetIdentity = '<identity>Target identity</identity>';
    const target = createPromptSession(root, targetIdentity);
    await target.start('startup');

    const session = createPromptSession(root, '<identity>Process identity</identity>');
    await session.start('startup');
    await session.start(reason, target.sessionManager);
    expect(await session.build()).toContain(targetIdentity);
    expect(identityEntries(target.sessionManager)).toHaveLength(1);
  });

  it('does not read the startup identity file again on reload', async () => {
    const path = join(root, 'identity.md');
    const text = '<identity>Original identity</identity>';
    writeFileSync(path, text);
    const session = createPromptSession(root, path);
    await session.start('startup');
    expect(await session.build()).toContain(text);

    writeFileSync(path, '<identity>Edited identity</identity>');
    await session.start('reload');
    expect(await session.build()).toContain(text);
    expect(identityEntries(session.sessionManager)).toHaveLength(1);
  });

  it.each(sessionStartReasons)('resets the prompt-change baseline at session_start (%s)', async (reason) => {
    const session = createPromptSession(root);
    await session.start('startup');
    await session.build({ appendSystemPrompt: 'Previous session prompt' });

    await session.start(reason);
    const refreshed = await session.build({ appendSystemPrompt: 'Current session prompt' });
    expect(refreshed).toContain('Current session prompt');
    expect(session.notify).not.toHaveBeenCalled();
    expect(appendFileSync).not.toHaveBeenCalled();
  });

  it('keeps a failed detection until the next session even if jj recovers', async () => {
    mkdirSync(join(root, '.jj'));
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error('jj timed out');
    });
    const session = createPromptSession(root);
    await session.start('startup');
    const first = await session.build();
    expect(first).toContain('system="jj"');
    expect(first).not.toContain('colocated_git=');

    vi.mocked(execFileSync).mockReturnValue('currently colocated with Git');
    expect(await session.build()).toBe(first);
    expect(execFileSync).toHaveBeenCalledTimes(1);

    await session.start('reload');
    expect(await session.build()).toContain('colocated_git="true"');
  });

  it('keeps an absent USER.md frozen until the next session', async () => {
    const session = createPromptSession(root);
    await session.start('startup');
    const first = await session.build();
    expect(first).not.toContain('<user_profile>');

    writeFileSync(join(root, 'USER.md'), 'New user profile');
    expect(await session.build()).toBe(first);

    await session.start('reload');
    expect(await session.build()).toContain('New user profile');
  });

  it('keeps the literal identity fallback if the file appears mid-session', async () => {
    const identity = join(root, 'identity.md');
    const session = createPromptSession(root, identity);
    await session.start('startup');
    const first = await session.build();
    expect(first).toContain(identity);

    writeFileSync(identity, '<identity>New identity</identity>');
    expect(await session.build()).toBe(first);

    await session.start('reload');
    expect(await session.build()).toBe(first);
  });

  it('still rebuilds from Pi options and reports changes against the first prompt of the session', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(123);
    const diffDir = join(root, 'diffs');
    const session = createPromptSession(root, undefined, 'tui', diffDir);
    await session.start('startup');
    const first = await session.build({ appendSystemPrompt: 'First Pi append' });
    const second = await session.build({ appendSystemPrompt: 'Changed Pi append' });
    expect(second).not.toBe(first);
    expect(second).toContain('Changed Pi append');
    expect(session.notify).toHaveBeenCalledWith(
      expect.stringContaining(join(diffDir, '123-CHANGED-SYSPROMPT.diff')),
      'warning',
    );
    expect(appendFileSync).toHaveBeenCalledWith(
      join(diffDir, '123-CHANGED-SYSPROMPT.diff'),
      expect.stringContaining('-<content>First Pi append</content>'),
      { encoding: 'utf8' },
    );

    await session.build({ appendSystemPrompt: 'Third Pi append' });
    expect(appendFileSync).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.stringContaining('-<content>First Pi append</content>'),
      { encoding: 'utf8' },
    );
  });

  it('warns about a prompt change without writing a diff when it has no diff directory', async () => {
    const session = createPromptSession(root);
    await session.start('startup');
    await session.build({ appendSystemPrompt: 'First Pi append' });

    expect(await session.build({ appendSystemPrompt: 'Changed Pi append' })).toContain('Changed Pi append');
    expect(session.notify).toHaveBeenCalledWith(expect.not.stringContaining('CHANGED-SYSPROMPT'), 'warning');
    expect(appendFileSync).not.toHaveBeenCalled();
  });
});
