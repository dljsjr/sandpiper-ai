import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOCK_MODEL_ID, MOCK_PROVIDER_ID } from './mock-provider.js';

const sourceEntry = fileURLToPath(new URL('../../packages/cli/sandpiper_standalone.ts', import.meta.url));
const mockProvider = fileURLToPath(new URL('./mock-provider.ts', import.meta.url));
const jjFixture = fileURLToPath(new URL('../test-fixtures/jj-test-config.toml', import.meta.url));

export interface IsolatedEnvironment {
  readonly root: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly runtimeDir: string;
  readonly env: NodeJS.ProcessEnv;
  cleanup(): void;
}

export function createIsolatedEnvironment(overrides: Readonly<NodeJS.ProcessEnv> = {}): IsolatedEnvironment {
  // Keep the runtime path below the macOS Unix-socket path limit.
  const root = realpathSync(mkdtempSync('/tmp/sp-e2e-'));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent');
  const runtimeDir = join(root, 'runtime');
  const home = join(root, 'home');
  const temp = join(root, 'tmp');
  for (const directory of [cwd, agentDir, runtimeDir, home, temp]) mkdirSync(directory);
  return {
    root,
    cwd,
    agentDir,
    runtimeDir,
    env: {
      PATH: process.env.PATH,
      ...overrides,
      HOME: home,
      TMPDIR: temp,
      TMP: temp,
      TEMP: temp,
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_CACHE_HOME: join(root, 'cache'),
      XDG_STATE_HOME: join(root, 'state'),
      XDG_DATA_HOME: join(root, 'data'),
      XDG_RUNTIME_DIR: runtimeDir,
      SANDPIPER_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_SKIP_VERSION_CHECK: '1',
      AGENT_JOURNAL_DIR: join(root, 'journal'),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      JJ_CONFIG: jjFixture,
      JITI_FS_CACHE: 'false',
    },
    cleanup: () => rmSync(root, { force: true, recursive: true }),
  };
}

export function mockProviderArgs(path = mockProvider): string[] {
  return ['-e', path, '--provider', MOCK_PROVIDER_ID, '--model', MOCK_MODEL_ID];
}

export const OFFLINE_SESSION_ARGS = ['--offline', '--no-session'] as const;

export function sourceArgs(...args: string[]): string[] {
  return [sourceEntry, ...OFFLINE_SESSION_ARGS, ...args];
}
