import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { prepareIsolatedSpawn } from './harness.js';

it.each(['original paths', 'no original paths'] as const)(
  'clears inherited GitHub and 1Password exports before any child extension runs (%s)',
  (paths) => {
    const cwd = mkdtempSync(join(tmpdir(), 'sp-github-child-'));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    const write = (name: string, content: string) => {
      const path = join(cwd, name);
      writeFileSync(path, content);
      return path;
    };
    const originals =
      paths === 'original paths'
        ? {
            GIT_CONFIG_GLOBAL: write('stock.gitconfig', '[core]\npager = more\n'),
            JJ_CONFIG: write('stock-jj.toml', '[user]\nemail = "human@example.invalid"\n'),
          }
        : {};
    const snapshot = join(cwd, 'environment.json');
    const probe = write(
      'probe.mjs',
      `
import { writeFileSync } from 'node:fs';
const keys = [
  'GH_TOKEN', 'GITHUB_TOKEN', 'FIXTURE_ENV_KEY', 'KEEP_ME', 'GIT_CONFIG_GLOBAL', 'JJ_CONFIG',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1',
  'SANDPIPER_GITHUB_EXPORTS', 'PI_GITHUB_EXPORTS', 'SANDPIPER_GITHUB_ORIGINALS', 'PI_GITHUB_ORIGINALS',
  'SANDPIPER_ONEPASSWORD_EXPORTS', 'PI_ONEPASSWORD_EXPORTS',
];
function capture() {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}
export default (pi) => {
  const factory = capture();
  process.env.GH_TOKEN = 'child-owned-token';
  pi.on('session_start', () => {
    writeFileSync(${JSON.stringify(snapshot)}, JSON.stringify({ factory, session: capture() }));
  });
};
`,
    );
    const pathsOwnedByParent = 'GH_TOKEN,GITHUB_TOKEN,GIT_CONFIG_GLOBAL,JJ_CONFIG';
    const onePasswordExports = 'FIXTURE_ENV_KEY,GIT_CONFIG_VALUE_0';
    const child = prepareIsolatedSpawn({
      entry: 'sandpiper',
      cwd,
      extraExtensions: [probe],
      args: ['--no-session', '-p', 'Child probe'],
      env: {
        GH_TOKEN: 'parent-installation-token',
        GITHUB_TOKEN: 'parent-installation-token',
        KEEP_ME: 'unrelated-launch-value',
        FIXTURE_ENV_KEY: 'parent-secret',
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'user.email',
        GIT_CONFIG_VALUE_0: 'parent@example.invalid',
        GIT_CONFIG_KEY_1: 'core.pager',
        GIT_CONFIG_VALUE_1: 'more',
        SANDPIPER_ONEPASSWORD_EXPORTS: onePasswordExports,
        PI_ONEPASSWORD_EXPORTS: onePasswordExports,
        SANDPIPER_GITHUB_EXPORTS: pathsOwnedByParent,
        PI_GITHUB_EXPORTS: pathsOwnedByParent,
        SANDPIPER_GITHUB_ORIGINALS: JSON.stringify(originals),
        PI_GITHUB_ORIGINALS: JSON.stringify(originals),
      },
    });
    onTestFinished(child.cleanup);

    execFileSync(child.command, child.args, {
      cwd: child.cwd,
      env: { ...child.env, GIT_CONFIG_GLOBAL: join(cwd, 'parent-gitconfig'), JJ_CONFIG: join(cwd, 'parent-jj.toml') },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });

    const expected = {
      ...originals,
      KEEP_ME: 'unrelated-launch-value',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.pager',
      GIT_CONFIG_VALUE_0: 'more',
    };
    expect(JSON.parse(readFileSync(snapshot, 'utf8'))).toEqual({
      factory: expected,
      session: { ...expected, GH_TOKEN: 'child-owned-token' },
    });
  },
);
