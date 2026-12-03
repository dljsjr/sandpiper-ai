import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox } from '../../devtools/testing/test-session.js';
import { parseGitHubIdentity } from './identity.js';
import { createGitHubVersionControl } from './vcs.js';

async function setup() {
  const box = await testSandbox();
  const gh = box.write(
    'bin/gh',
    `#!/bin/sh
[ "$*" = 'auth git-credential get' ] || exit 1
while read -r line && [ -n "$line" ]; do :; done
printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"
`,
  );
  chmodSync(gh, 0o700);
  const env = {
    PATH: `${join(box.root, 'bin')}:${process.env.PATH ?? ''}`,
    HOME: box.root,
    TMPDIR: box.root,
    XDG_CONFIG_HOME: join(box.root, 'xdg'),
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    JJ_CONFIG: '',
  };
  const fake = createTestHost({ cwd: box.cwd, tmpDir: box.root, homeDir: box.root, env });
  const { host } = fake;
  const git = (args: string[], input?: string) =>
    execFileSync('git', args, { cwd: box.cwd, env: host.env, input, encoding: 'utf8' }).trim();
  const activate = async () => {
    const identity = parseGitHubIdentity({
      appId: 123,
      botUserId: 42,
      appSlug: 'test-app',
      privateKeyRef: '$APP_KEY',
      signingKeyRef: '$SSH_KEY',
      installationId: 901,
      committerName: 'Test Maintainer',
      committerEmail: 'test@example.invalid',
    });
    const { activateVersionControl } = createGitHubVersionControl(host);
    const dispose = await activateVersionControl(
      identity,
      'fixture signing key',
      'fixture-token',
      box.cwd,
      new AbortController().signal,
    );
    onTestFinished(() => {
      dispose();
    });
  };
  return { box, host, git, activate };
}

it('loads the user Git configs in order and scopes identity and signing to GitHub remotes', async () => {
  const { box, host, git, activate } = await setup();
  const xdg = box.write('xdg/git/config', '[user]\nname = XDG user\nemail = developer@example.invalid\n');
  const home = box.write(
    '.gitconfig',
    `[user]
name = Home user
[credential]
helper = !printf 'username=old-user\\npassword=old-password\\n'
[url "git@github.com:"]
insteadOf = https://github.com/
`,
  );
  git(['init', '--quiet']);
  git(['remote', 'add', 'origin', 'git@gitlab.com:owner/repo.git']);
  expect(git(['config', 'user.name'])).toBe('Home user');
  await activate();
  const global = host.env.GIT_CONFIG_GLOBAL;
  if (!global) throw new Error('Expected config path');
  expect(git(['config', '--file', global, '--get-all', 'include.path']).split('\n')).toEqual([xdg, home]);
  const credential = git(['credential', 'fill'], 'protocol=https\nhost=github.com\n\n');
  expect(Object.fromEntries(credential.split('\n').map((line) => line.split('=')))).toMatchObject({
    username: 'x-access-token',
    password: 'fixture-token',
  });
  expect(git(['remote', 'get-url', 'origin'])).toBe('git@gitlab.com:owner/repo.git');
  expect(git(['config', 'user.name'])).toBe('Home user');
  for (const url of [
    'https://github.com/Owner/repo.git',
    'git@github.com:Owner/repo.git',
    'ssh://git@github.com/Owner/repo.git',
  ]) {
    git(['remote', 'set-url', 'origin', url]);
    expect(git(['remote', 'get-url', 'origin'])).toBe('https://github.com/Owner/repo.git');
    expect(git(['config', 'author.name'])).toBe('test-app[bot]');
    expect(git(['config', 'committer.name'])).toBe('Test Maintainer');
    expect(git(['config', '--bool', 'commit.gpgSign'])).toBe('true');
  }
});

it.each(['git@github.com:Owner/repo.git', 'ssh://git@github.com/Owner/repo.git', 'https://github.com/Owner/repo.git'])(
  'rewrites both fetch and push for %s over competing Git config',
  async (url) => {
    const { box, git, activate } = await setup();
    box.write(
      '.gitconfig',
      `[url "ssh://git@ssh.github.com:443/"]
insteadOf = git@github.com:
insteadOf = ssh://git@github.com/
[url "git@github.com:"]
insteadOf = https://github.com/
pushInsteadOf = https://github.com/
`,
    );
    git(['init', '--quiet']);
    git(['remote', 'add', 'origin', url]);
    expect(git(['remote', 'get-url', 'origin'])).not.toBe('https://github.com/Owner/repo.git');
    await activate();
    expect(git(['remote', 'get-url', 'origin'])).toBe('https://github.com/Owner/repo.git');
    expect(git(['remote', 'get-url', '--push', 'origin'])).toBe('https://github.com/Owner/repo.git');
  },
);

it('includes only the explicit Git config when the environment sets it', async () => {
  const { box, host, git, activate } = await setup();
  mkdirSync(join(box.root, 'xdg'), { recursive: true });
  box.write('.gitconfig', '[user]\nname = Home\n');
  const explicit = box.write('user "global".gitconfig', '[user]\nname = Explicit\n');
  host.env.GIT_CONFIG_GLOBAL = explicit;
  git(['init', '--quiet']);
  await activate();
  expect(git(['config', '--get-all', 'include.path'])).toBe(explicit);
  expect(git(['config', 'user.name'])).toBe('Explicit');
});
