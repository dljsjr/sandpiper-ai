import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCurrentSystemPrompt, type TranscriptContext } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type IsolatedSpawn, prepareIsolatedSpawn } from './harness.js';
import { MOCK_RECORD_ENV_VAR, MOCK_REPLY_ENV_VAR } from './mock-provider.js';

const IDENTITY_A = '<identity>Branch A</identity>';
const IDENTITY_B = '<identity>Branch B</identity>';
const EARLIER_REPLY = 'answer from a previous invocation';

let isolated: IsolatedSpawn;
let sessionDir: string;
let record: string;
let earlyExtension: string;

beforeEach(() => {
  isolated = prepareIsolatedSpawn({ entry: 'sandpiper' });
  sessionDir = join(isolated.agentDir, 'sessions');
  record = join(isolated.cwd, 'requests.jsonl');
  earlyExtension = join(isolated.cwd, 'early-identity-turn.js');
  writeFileSync(
    earlyExtension,
    `export default (pi) => {
    const respond = () => new Promise(resolve => {
      const off = pi.on('agent_settled', () => { off(); resolve(); });
      pi.sendMessage({ customType: 'identity-test:wake', content: 'Early turn', display: false }, { triggerTurn: true });
    });
    pi.on('session_start', async (event) => {
      if (event.reason === 'new') {
        pi.sendMessage({ customType: 'identity-test:welcome', content: 'Welcome', display: true });
        await respond();
      } else if (process.env.IDENTITY_TEST_STARTUP_TURN === '1') {
        await respond();
      }
    });
    pi.registerCommand('identity-test-new', { handler: async (_args, ctx) => { await ctx.newSession(); } });
    const edit = process.env.IDENTITY_TEST_REPLY_EDIT;
    let turns = 0;
    if (edit) pi.on('turn_end', (event) => {
      if (edit === 'remove' && turns++ === 0) return;
      return { entries: [{
        type: 'context_edit',
        targetId: event.messageEntryId,
        replacement: edit === 'remove' ? null : { content: [{ type: 'text', text: 'REDACTED_FINAL' }] },
      }] };
    });
    let navigateAgain;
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
      handler: async (ids, ctx) => {
        const [target, nested] = ids.split(' ');
        if (nested) navigateAgain = () => ctx.navigateTree(nested);
        await ctx.navigateTree(target);
      },
    });
    pi.registerCommand('identity-test-no-turn', { handler: async () => {} });
    pi.registerCommand('identity-test-resume', {
      handler: async (path, ctx) => { await ctx.switchSession(path); },
    });
  };`,
  );
});

afterEach(() => isolated.cleanup());

function run(args: readonly string[], startupTurn = false, replyEdit?: 'replace' | 'remove') {
  const result = spawnSync(
    isolated.command,
    [...isolated.args, '--session-dir', sessionDir, '-e', earlyExtension, '-p', ...args],
    {
      cwd: isolated.cwd,
      env: {
        ...isolated.env,
        IDENTITY_TEST_STARTUP_TURN: startupTurn ? '1' : '0',
        IDENTITY_TEST_REPLY_EDIT: replyEdit,
        [MOCK_RECORD_ENV_VAR]: record,
        [MOCK_REPLY_ENV_VAR]: replyEdit ? 'CANDIDATE_RAW' : EARLIER_REPLY,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  if (result.error) throw result.error;
  return result;
}

function seedSession(identity: string | null = IDENTITY_A) {
  const first = run([...(identity === null ? [] : ['--identity', identity]), 'Seed first reply']);
  expect(first.status, first.stderr).toBe(0);
  const [file] = readdirSync(sessionDir);
  if (!file) throw new Error('No session file was created');
  return SessionManager.open(join(sessionDir, file), sessionDir);
}

function recordedPrompts(): string[] {
  if (!existsSync(record)) return [];
  return readFileSync(record, 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      const { messages } = JSON.parse(line) as TranscriptContext;
      return getCurrentSystemPrompt(messages);
    });
}

describe('Sandpiper identity lifecycle', () => {
  it('restores the identity for a turn started by an earlier session_start handler', () => {
    const file = seedSession().getSessionFile();
    if (!file) throw new Error('Expected a persisted session');
    const resumed = run(['--session', file, 'Continue branch A'], true);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(recordedPrompts()).toHaveLength(3);
    expect(recordedPrompts()[1]).toContain(IDENTITY_A);
  });

  it('does not apply the process flag to an earlier session_start turn after switching sessions', () => {
    const file = seedSession().getSessionFile();
    if (!file) throw new Error('Expected a persisted session');
    const switched = run(['--identity', IDENTITY_B, `/identity-test-resume ${file}`], true);
    expect(switched.status, switched.stderr).toBe(0);
    const prompts = recordedPrompts();
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain(IDENTITY_B);
    expect(prompts[2]).toContain(IDENTITY_A);
  });

  it('applies the flag to an early /new turn after a welcome message', () => {
    const fresh = run(['--identity', IDENTITY_B, '/identity-test-new']);
    expect(fresh.status, fresh.stderr).toBe(0);
    const prompts = recordedPrompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(IDENTITY_B);
    expect(readFileSync(record, 'utf8')).toContain('Welcome');
  });

  it.each([false, true])(
    'applies the flag on in-process resume before any model reply (pending user: %s)',
    (pending) => {
      const first = seedSession(null);
      const file = first.getSessionFile();
      const setup = first.getBranch().find((entry) => entry.type === 'model_change');
      if (!file || !setup) throw new Error('Expected a saved session with a model setup entry');
      first.branch(setup.id);
      first.appendCustomEntry('identity-test:setup', {});
      if (pending) first.appendMessage({ role: 'user', content: 'No reply yet', timestamp: 0 });

      const resumed = run(['--identity', IDENTITY_B, `/identity-test-resume ${file}`], true);
      expect(resumed.status, resumed.stderr).toBe(0);
      const prompts = recordedPrompts();
      expect(prompts).toHaveLength(3);
      expect(prompts[2]).toContain(IDENTITY_B);
    },
  );

  it('keeps the default identity on in-process resume after a model reply', () => {
    const file = seedSession(null).getSessionFile();
    if (!file) throw new Error('Expected a persisted session');
    const resumed = run(['--identity', IDENTITY_B, `/identity-test-resume ${file}`], true);
    expect(resumed.status, resumed.stderr).toBe(0);
    const prompts = recordedPrompts();
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain('expert software engineer working as a coding agent');
  });

  it('does not send a request from an early session_start turn if the identity file cannot be read', () => {
    const path = join(isolated.cwd, 'identity-loop.md');
    symlinkSync(path, path);
    const failed = run(['--identity', path, 'Do not send'], true);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('ELOOP');
    expect(recordedPrompts()).toEqual([]);
  });

  it('uses the destination identity for a turn started by an earlier session_tree handler', () => {
    const first = seedSession();
    const file = first.getSessionFile();
    const target = first
      .getBranch()
      .findLast((entry) => entry.type === 'message' && entry.message.role === 'assistant');
    if (!file || !target) throw new Error('Expected a session and an assistant turn to branch from');
    const second = run(['--session', file, '--identity', IDENTITY_B, 'Branch B']);
    expect(second.status, second.stderr).toBe(0);
    const switched = run(['--session', file, `/identity-test-tree ${target.id}`]);
    expect(switched.status, switched.stderr).toBe(0);
    const prompts = recordedPrompts();
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain(IDENTITY_B);
    expect(prompts[2]).toContain(IDENTITY_A);
  });

  it.each([false, true])('reads the active branch after nested navigation (unsupported: %s)', (unsupported) => {
    const first = seedSession();
    const file = first.getSessionFile();
    const savedUser = first.getBranch().find((entry) => entry.type === 'message' && entry.message.role === 'user');
    if (!file || !savedUser?.parentId) throw new Error('Expected a user entry with a parent');
    let parentId = savedUser.parentId;
    let userId = savedUser.id;
    if (unsupported) {
      first.branch(parentId);
      parentId = first.appendCustomEntry('sandpiper:identity', { version: 2, text: 'Newer identity format' });
      userId = first.appendMessage({ role: 'user', content: 'Unsupported branch', timestamp: Date.now() });
    }
    const second = run(['--session', file, '--identity', IDENTITY_B, 'Branch B']);
    expect(second.status, second.stderr).toBe(0);

    const switched = run(['--session', file, `/identity-test-tree ${parentId} ${userId}`]);
    const prompts = recordedPrompts();
    expect(prompts[1]).toContain(IDENTITY_B);
    if (unsupported) {
      expect(switched.status).toBe(1);
      expect(prompts).toHaveLength(2);
    } else {
      expect(switched.status, switched.stderr).toBe(0);
      expect(prompts).toHaveLength(3);
      expect(prompts[2]).toContain(IDENTITY_A);
    }
  });

  it('keeps the historical print reply only if there was no attempted input', () => {
    const file = seedSession().getSessionFile();
    if (!file) throw new Error('Expected a persisted session');
    const noInput = run(['--session', file]);
    expect(noInput.status, noInput.stderr).toBe(0);
    expect(noInput.stdout.trim()).toBe(EARLIER_REPLY);

    const handled = run(['--session', file, '/identity-test-no-turn']);
    expect(handled.status, handled.stderr).toBe(0);
    expect(handled.stdout).toBe('');
    expect(recordedPrompts()).toHaveLength(1);
  });

  it('prints the final projected reply after a turn-end replacement', () => {
    const result = run(['Answer and replace'], false, 'replace');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('REDACTED_FINAL\n');
  });

  it('does not print a removed final reply or fall back to a reply from an earlier turn', () => {
    const result = run(['Keep this reply', 'Remove the final reply'], false, 'remove');
    expect(result.status, result.stderr).toBe(0);
    expect(recordedPrompts()).toHaveLength(2);
    expect(result.stdout).toBe('');
  });

  it('does not print or persist a turn rejected due to an invalid saved identity', () => {
    const first = seedSession();
    const file = first.getSessionFile();
    if (!file) throw new Error('Expected a persisted session');
    first.appendCustomEntry('sandpiper:identity', { version: 2, text: 'Newer identity format' });
    const failed = run(['--session', file, 'Do not send']);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toContain('restart');
    expect(failed.stderr).toContain('replacement --identity');
    expect(failed.stderr).not.toContain('/reload');
    expect(recordedPrompts()).toHaveLength(1);
    expect(readFileSync(file, 'utf8')).not.toContain('Do not send');

    const repaired = SessionManager.open(file, sessionDir);
    repaired.appendCustomEntry('sandpiper:identity', { version: 1, text: IDENTITY_A });
    const resumed = run(['--session', file, 'Send after repair']);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(recordedPrompts()).toHaveLength(2);
    expect(readFileSync(record, 'utf8')).not.toContain('Do not send');
  });
});
