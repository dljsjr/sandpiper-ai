import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONFIG_DIR_NAME,
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
  ProjectTrustStore,
  parseArgs,
  SessionManager,
} from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOnePasswordExtension } from '../../extensions/onepassword/index.js';
import { OnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { requestSecret } from '../core/src/secret-channel.js';
import { bootstrapOnePassword as bootstrap } from './onepassword_bootstrap.js';

function bootstrapOnePassword(
  args: string[],
  cwd: string,
  agentDir: string,
  startup: OnePasswordStartup,
  env: NodeJS.ProcessEnv,
) {
  const offline = args.includes('--offline') || /^(1|true|yes)$/i.test(env.PI_OFFLINE ?? '');
  return bootstrap({ offline, parsed: parseArgs(args) }, cwd, agentDir, startup);
}

const envName = 'SANDPIPER_TEST_ONEPASSWORD_KEY';
const reference = 'op://test/item/password';
const globalConfig = { keychainService: 'sandpiper-global', environmentId: 'global-env' };
const projectConfig = { keychainService: 'sandpiper-project', environmentId: 'project-env' };
let root: string;
let cwd: string;
let agentDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sandpiper-1password-'));
  cwd = join(root, 'project');
  agentDir = join(root, 'agent');
  mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
  mkdirSync(agentDir);
  vi.stubEnv(envName, 'old-value');
  vi.stubEnv('SANDPIPER_ONEPASSWORD_EXPORTS', undefined);
  vi.stubEnv('PI_OFFLINE', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function globalSettings(onepassword: unknown) {
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ onepassword }));
}

function projectSettings() {
  writeFileSync(join(cwd, CONFIG_DIR_NAME, 'settings.json'), JSON.stringify({ onepassword: projectConfig }));
}

function fakeStartup() {
  const load = vi.fn(async () => ({
    variables: [{ name: envName, value: 'exported-secret' }],
    readVariables: async () => [],
    resolveSecret: async () => 'referenced-secret',
  }));
  return { load, startup: new OnePasswordStartup({ loadEnvironment: load, env: process.env, now: Date.now }) };
}

async function bindExtension(startup: OnePasswordStartup, diagnostic = false, hasUI = true) {
  const events = createEventBus();
  const notify = vi.fn();
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const pi = {
    events,
    on(name: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI;
  await createOnePasswordExtension({ diagnostic }, startup)(pi);
  const ctx = { hasUI, ui: { notify } } satisfies Pick<ExtensionContext, 'hasUI'> & { ui: { notify: typeof notify } };
  await handlers.get('session_start')?.({ type: 'session_start', reason: 'startup' }, ctx);
  return { events, handlers, notify };
}

describe('1Password CLI bootstrap', () => {
  it('uses an explicit agent profile and makes its model available at startup and resume', () => {
    const selectedAgentDir = join(root, 'selected-agent');
    const home = join(root, 'home');
    const runtimeDir = join(root, 'runtime');
    const sessionDir = join(root, 'sessions');
    for (const path of [selectedAgentDir, home, runtimeDir, sessionDir]) mkdirSync(path);
    globalSettings(globalConfig);
    writeFileSync(
      join(selectedAgentDir, 'settings.json'),
      JSON.stringify({
        defaultProvider: 'selected',
        defaultModel: 'fake',
        onepassword: projectConfig,
        defaultProjectTrust: 'always',
      }),
    );
    mkdirSync(join(cwd, '.sandpiper'), { recursive: true });
    writeFileSync(join(cwd, '.sandpiper', 'settings.json'), JSON.stringify({ onepassword: globalConfig }));
    mkdirSync(join(selectedAgentDir, 'extensions'));
    writeFileSync(
      join(selectedAgentDir, 'extensions', 'deny-trust.ts'),
      `export default function (pi) {
      pi.on('project_trust', () => ({ trusted: 'no' }));
    }`,
    );
    writeFileSync(
      join(selectedAgentDir, 'models.json'),
      JSON.stringify({
        providers: {
          selected: {
            baseUrl: 'http://127.0.0.1:9',
            api: 'openai-completions',
            apiKey: `$${envName}`,
            models: [{ id: 'fake' }, { id: 'saved' }],
          },
        },
      }),
    );
    const preload = join(root, 'preload.ts');
    writeFileSync(
      preload,
      `
import * as child from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { mock } from 'bun:test';
const execFile = child.execFile.bind(child);
execFile[promisify.custom] = async (command, args, options) => {
  const loginKeychain = join(homedir(), 'Library', 'Keychains', 'login.keychain-db');
  if (command !== '/usr/bin/security' || args.join(' ') !== 'find-generic-password -s ${projectConfig.keychainService} -w ' + loginKeychain) {
    throw Error('Unexpected token lookup');
  }
  if (JSON.stringify(options.env) !== '{}') throw Error('Keychain lookup inherited the environment');
  return { stdout: 'fake-keychain-token\\n', stderr: '' };
};
mock.module('node:child_process', () => ({ ...child, execFile }));
mock.module(${JSON.stringify(import.meta.resolve('@1password/sdk'))}, () => {
  console.error('fake SDK imported');
  return { async createClient({ auth }) {
    if (auth !== 'fake-keychain-token') throw Error('Unexpected token');
    return {
      environments: { async listSecrets(id, reveal) {
        if (id !== '${projectConfig.environmentId}' || reveal !== true) throw Error('Unexpected Environment request');
        return [{ name: '${envName}', value: 'fake-model-key', concealed: true }];
      } },
      secrets: { async resolve() { return 'fake-secret-value'; } },
    };
  } };
});
globalThis.fetch = async () => { throw Error('Network is disabled for the probe'); };
`,
    );
    const probe = join(root, 'probe.ts');
    writeFileSync(
      probe,
      `
export default function (pi) {
  pi.on('session_start', async (_event, ctx) => {
    const value = await new Promise((resolve, reject) => {
      let claimed = false;
      pi.events.emit('sandpiper:secret-request', {
        reference: 'op://test/vault/key', claim() { claimed = true; }, resolve, reject,
      });
      if (!claimed) reject(Error('No secret provider claimed the request'));
    });
    for (const reference of ['$FALLBACK', 'file:/tmp/fallback']) {
      pi.events.emit('sandpiper:secret-request', {
        reference, claim() { throw Error('Claimed a fallback reference'); }, resolve() {}, reject() {},
      });
    }
    console.error('1Password probe:', ctx.model?.provider, ctx.model?.id, process.env.${envName}, value);
    console.error('Child environment:', ctx.isProjectTrusted(), process.env.PARENT_ONLY_KEY, process.env.SANDPIPER_ONEPASSWORD_EXPORTS);
  });
}
`,
    );
    const runner = fileURLToPath(new URL('./sandpiper_standalone.ts', import.meta.url));
    function spawn(args: string[], entry = runner) {
      return spawnSync(process.env.BUN_EXECUTABLE ?? 'bun', ['--preload', preload, entry, ...args], {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          PI_CODING_AGENT_DIR: agentDir,
          SANDPIPER_CODING_AGENT_DIR: agentDir,
          XDG_RUNTIME_DIR: runtimeDir,
          SANDPIPER_ONEPASSWORD_EXPORTS: 'PARENT_ONLY_KEY',
          PARENT_ONLY_KEY: 'parent-key-must-not-survive',
          OSC7577_TOKEN: 'must-not-reach-keychain-subprocess',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      });
    }
    function run(args: string[], model: string) {
      const result = spawn(['--agent-dir', selectedAgentDir, '-p', '-e', probe, ...args]);
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
      expect(result.stderr).toContain(`1Password probe: selected ${model} fake-model-key fake-secret-value`);
      expect(result.stderr).toContain(`Child environment: false undefined ${envName}`);
      expect(result.stderr).not.toMatch(/No models available|Claimed a fallback reference/);
    }

    run(['--no-session'], 'fake');
    const version = spawn(['--agent-dir', selectedAgentDir, '--version']);
    expect(version.status, version.stderr).toBe(0);
    expect(version.stderr).not.toContain('fake SDK imported');
    const diagnostic = spawn(['--json'], fileURLToPath(new URL('./sandpiper_system_prompt.ts', import.meta.url)));
    expect(diagnostic.status, diagnostic.stderr).toBe(0);
    expect(diagnostic.stderr).not.toContain('fake SDK imported');
    const session = SessionManager.create(cwd, sessionDir);
    session.appendMessage({
      role: 'assistant',
      api: 'openai-completions',
      provider: 'selected',
      model: 'saved',
      content: [{ type: 'text', text: 'saved response' }],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    });
    const sessionFile = session.getSessionFile();
    if (!sessionFile) throw new Error('Expected a saved session');
    run(['--session-dir', sessionDir, '--session', sessionFile], 'saved');
  }, 25_000);

  it('exports the Environment before main, replaces existing values, and reuses the client and masks on rebinding', async () => {
    globalSettings(globalConfig);
    const { startup, load } = fakeStartup();

    await bootstrapOnePassword([], cwd, agentDir, startup, process.env);

    expect(process.env[envName]).toBe('exported-secret');
    expect(process.env.SANDPIPER_ONEPASSWORD_EXPORTS).toBe(envName);
    expect(load).toHaveBeenCalledExactlyOnceWith(globalConfig);
    for (let runtime = 0; runtime < 2; runtime++) {
      const { events, handlers } = await bindExtension(startup);
      const request = requestSecret(events, reference);
      if (!request.claimed) throw new Error('The request was not claimed');
      await expect(request.value).resolves.toBe('referenced-secret');
      expect(handlers.get('tool_result')?.({ content: [{ type: 'text', text: 'exported-secret' }] })).toEqual({
        content: [{ type: 'text', text: `[masked:${envName}]` }],
      });
    }
    expect(load).toHaveBeenCalledOnce();
  });

  it('does nothing when neither settings file configures 1Password', async () => {
    const { startup, load } = fakeStartup();

    await bootstrapOnePassword([], cwd, agentDir, startup, process.env);
    const { events, notify } = await bindExtension(startup);

    expect(load).not.toHaveBeenCalled();
    expect(process.env[envName]).toBe('old-value');
    expect(requestSecret(events, reference)).toEqual({ claimed: false });
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(['--help', '--version', '--offline'])('does not load settings or export on %s', async (arg) => {
    globalSettings(globalConfig);
    const { startup, load } = fakeStartup();
    await bootstrapOnePassword([arg], cwd, agentDir, startup, process.env);
    expect(load).not.toHaveBeenCalled();
    expect(process.env[envName]).toBe('old-value');
  });

  it('skips loading when PI_OFFLINE enables offline mode', async () => {
    vi.stubEnv('PI_OFFLINE', 'YeS');
    globalSettings(globalConfig);
    const { startup, load } = fakeStartup();
    await bootstrapOnePassword([], cwd, agentDir, startup, process.env);
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    { args: [], savedTrust: undefined, expected: globalConfig },
    { args: ['--approve'], savedTrust: undefined, expected: globalConfig },
    { args: [], savedTrust: true, expected: projectConfig },
    { args: ['--no-approve'], savedTrust: true, expected: globalConfig },
  ])('only uses project settings when trusted ($args, saved=$savedTrust)', async ({ args, savedTrust, expected }) => {
    globalSettings(globalConfig);
    projectSettings();
    if (savedTrust !== undefined) new ProjectTrustStore(agentDir).set(cwd, savedTrust);
    const { startup, load } = fakeStartup();

    await bootstrapOnePassword(args, cwd, agentDir, startup, process.env);

    expect(load).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it('does not use the implicit defaultProjectTrust policy before Pi can run trust handlers', async () => {
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ onepassword: globalConfig, defaultProjectTrust: 'always' }),
    );
    projectSettings();
    const { startup, load } = fakeStartup();

    await bootstrapOnePassword([], cwd, agentDir, startup, process.env);

    expect(load).toHaveBeenCalledExactlyOnceWith(globalConfig);
  });

  it('reports one startup error in the UI, rejects op:// requests with it, and does not export', async () => {
    globalSettings(globalConfig);
    const { startup, load } = fakeStartup();
    load.mockRejectedValue(new Error('The 1Password Environment request timed out.'));

    await bootstrapOnePassword([], cwd, agentDir, startup, process.env);
    const first = await bindExtension(startup);
    const replacement = await bindExtension(startup);

    expect(first.notify).toHaveBeenCalledExactlyOnceWith('The 1Password Environment request timed out.', 'error');
    expect(replacement.notify).not.toHaveBeenCalled();
    for (const { events } of [first, replacement]) {
      const request = requestSecret(events, reference);
      if (!request.claimed) throw new Error('The request was not claimed');
      await expect(request.value).rejects.toThrow('The 1Password Environment request timed out.');
    }
    expect(process.env[envName]).toBe('old-value');
  });

  it('fails startup without a partial export when the Environment cannot be exported', async () => {
    globalSettings(globalConfig);
    const { startup, load } = fakeStartup();
    load.mockResolvedValue({
      variables: [
        { name: envName, value: 'new-plausible-secret' },
        { name: 'NAME,WITH_COMMA', value: 'not representable' },
      ],
      readVariables: async () => [],
      resolveSecret: async () => 'unused',
    });

    await bootstrapOnePassword([], cwd, agentDir, startup, process.env);

    expect(startup.error).toBeDefined();
    expect(process.env[envName]).toBe('old-value');
    expect(process.env.SANDPIPER_ONEPASSWORD_EXPORTS).toBeUndefined();
  });

  it('reports a malformed configuration on stderr without reading secrets when there is no UI', async () => {
    globalSettings({ ...globalConfig, environmentId: '' });
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { startup, load } = fakeStartup();

    await bootstrapOnePassword([], cwd, agentDir, startup, process.env);
    const { notify } = await bindExtension(startup, false, false);

    expect(load).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('environmentId'));
  });

  it('keeps the inline extension inert in diagnostic mode even if a client is loaded', async () => {
    globalSettings(globalConfig);
    const { startup } = fakeStartup();
    await bootstrapOnePassword([], cwd, agentDir, startup, process.env);

    const { events, handlers } = await bindExtension(startup, true);

    expect(requestSecret(events, reference)).toEqual({ claimed: false });
    expect(handlers.size).toBe(0);
  });
});
