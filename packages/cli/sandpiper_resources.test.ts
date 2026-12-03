import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, InlineExtension } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// web-search's real adapter-selection resolves the Brave key via readSettingsKey, which reads
// the actual ~/.sandpiper/agent/settings.json -- and this developer's config resolves it through
// a `!op read ...` shell-out. Mock it the same way extensions/web-search/src/adapter-selection.test.ts
// does, so this cross-package test never touches real user config or invokes a real 1Password prompt.
vi.mock('../../extensions/web-search/src/config-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../extensions/web-search/src/config-resolver.js')>();
  return { ...actual, readSettingsKey: vi.fn(() => undefined) };
});

import { createNeutralCapabilityExtensionFactories, createSandpiperExtensionFactories } from './sandpiper_resources.js';

let runtimeDir: string;

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), 'sandpiper-resource-test-'));
  vi.stubEnv('BRAVE_API_KEY', undefined);
  vi.stubEnv('XDG_RUNTIME_DIR', runtimeDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(runtimeDir, { recursive: true, force: true });
});

function createExtensionCapture(): {
  readonly pi: Pick<
    ExtensionAPI,
    | 'appendEntry'
    | 'events'
    | 'getFlag'
    | 'on'
    | 'registerCommand'
    | 'registerEntryRenderer'
    | 'registerFlag'
    | 'registerMessageRenderer'
    | 'registerTool'
  >;
  readonly commands: string[];
  readonly events: string[];
  readonly flags: string[];
  readonly renderers: string[];
  readonly tools: string[];
  readonly exposures: Map<string, string | undefined>;
} {
  const commands: string[] = [];
  const events: string[] = [];
  const flags: string[] = [];
  const renderers: string[] = [];
  const tools: string[] = [];
  const exposures = new Map<string, string | undefined>();

  return {
    pi: {
      appendEntry: vi.fn() as ExtensionAPI['appendEntry'],
      events: {
        on: vi.fn(() => vi.fn()),
        emit: vi.fn(),
      } as unknown as ExtensionAPI['events'],
      getFlag: vi.fn(() => false) as ExtensionAPI['getFlag'],
      on: ((event: string) => {
        events.push(event);
        return () => {};
      }) as ExtensionAPI['on'],
      registerCommand: ((name: string) => {
        commands.push(name);
      }) as ExtensionAPI['registerCommand'],
      registerFlag: ((name: string) => {
        flags.push(name);
      }) as ExtensionAPI['registerFlag'],
      registerEntryRenderer: vi.fn() as ExtensionAPI['registerEntryRenderer'],
      registerMessageRenderer: ((customType: string) => {
        renderers.push(customType);
      }) as ExtensionAPI['registerMessageRenderer'],
      registerTool: ((tool: { readonly name: string; readonly exposure?: string }) => {
        tools.push(tool.name);
        exposures.set(tool.name, tool.exposure);
      }) as ExtensionAPI['registerTool'],
    },
    commands,
    events,
    flags,
    renderers,
    tools,
    exposures,
  };
}

async function applyFactories(
  factories: readonly InlineExtension[],
): Promise<ReturnType<typeof createExtensionCapture>> {
  const capture = createExtensionCapture();
  for (const factory of factories) {
    const fn = typeof factory === 'function' ? factory : factory.factory;
    await fn(capture.pi as ExtensionAPI);
  }
  return capture;
}

describe('Sandpiper resource adapter', () => {
  it('registers the 1Password secret provider before other neutral extensions', () => {
    expect(createNeutralCapabilityExtensionFactories({ agentDir: '/unused-agent-dir' })[0]).toMatchObject({
      name: 'onepassword',
    });
  });

  it('adds the clock reading at the start of every run and records each run when it settles', async () => {
    const events: string[] = [];
    const pi = {
      ...createExtensionCapture().pi,
      on: ((event: string) => {
        events.push(event);
        return () => {};
      }) as ExtensionAPI['on'],
    };
    const clock = createNeutralCapabilityExtensionFactories({ agentDir: '/unused-agent-dir' }).find(
      (extension) => typeof extension !== 'function' && extension.name === 'clock',
    );
    if (!clock || typeof clock === 'function') throw new Error('clock extension is missing');

    await clock.factory(pi as ExtensionAPI);

    expect(events).toEqual(['before_agent_start', 'agent_settled']);
  });

  it('can create neutral capability factories without Sandpiper identity behavior', async () => {
    const { commands, flags, tools } = await applyFactories(
      createNeutralCapabilityExtensionFactories({ agentDir: '/unused-agent-dir' }),
    );

    expect(tools).toEqual(expect.arrayContaining(['skill', 'start_background_process', 'check_background_process']));
    expect(tools).toEqual(expect.arrayContaining(['web_fetch']));
    // Chorus is parked until its rewrite: neither its tool nor its commands load.
    expect(tools).not.toContain('send_chorus_reply');
    expect(commands).not.toContain('chorus');
    expect(flags).not.toContain('identity');
  });

  it('defers the rarely used tools and keeps skill, done, and the background process tools loaded', async () => {
    const { exposures } = await applyFactories(
      createNeutralCapabilityExtensionFactories({ agentDir: '/unused-agent-dir' }),
    );

    for (const name of ['web_fetch', 'web_search', 'tattler_receive', 'stop_background_process']) {
      expect(exposures.get(name), name).toBe('deferred');
    }
    expect(exposures.has('skill')).toBe(true);
    expect(exposures.get('skill')).toBeUndefined();
    expect(exposures.has('done')).toBe(true);
    expect(exposures.get('done')).toBeUndefined();
    // Their guideline steers backgrounding away from bash, and Pi lists guidelines only for loaded tools.
    for (const name of ['start_background_process', 'check_background_process']) {
      expect(exposures.has(name), name).toBe(true);
      expect(exposures.get(name), name).toBeUndefined();
    }
  });

  it('adds the opt-in system prompt diagnostic command to the identity extension', async () => {
    const { commands } = await applyFactories(
      createSandpiperExtensionFactories({
        agentDir: join(runtimeDir, 'agent'),
        promptChangeDiffDir: undefined,
        sessionEnv: {},
        setExitCode: () => {},
        reporter: { report: () => {} },
        systemPromptDiagnostic: {
          commandName: '__sandpiper-system-prompt',
          onPrompt: vi.fn(),
        },
      }),
    );

    expect(commands).toContain('__sandpiper-system-prompt');
  });

  it('classifies every bundled flag as session-persisted or diagnostic-only', async () => {
    const persistedFlags = ['github-identity', 'identity', 'tattler-id'];
    const exemptFlags = { json: 'Only used by the in-memory system prompt diagnostic.' };

    const sandpiper = await applyFactories(
      createSandpiperExtensionFactories({
        agentDir: join(runtimeDir, 'agent'),
        promptChangeDiffDir: undefined,
        sessionEnv: {},
        setExitCode: () => {},
        reporter: { report: () => {} },
      }),
    );
    expect(sandpiper.flags.toSorted()).toEqual(persistedFlags.toSorted());

    const diagnostic = await applyFactories(
      createSandpiperExtensionFactories({
        agentDir: join(runtimeDir, 'agent'),
        promptChangeDiffDir: undefined,
        sessionEnv: {},
        setExitCode: () => {},
        reporter: { report: () => {} },
        systemPromptDiagnostic: { commandName: '__sandpiper-system-prompt', onPrompt: vi.fn() },
      }),
    );
    expect(diagnostic.flags.toSorted()).toEqual([...persistedFlags, ...Object.keys(exemptFlags)].sort());
  });
});
