import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import {
  GITHUB_CONFIG_PATHS,
  GITHUB_EXPORTS_ENV,
  GITHUB_ORIGINALS_ENV,
  ONEPASSWORD_EXPORTS_ENV,
} from '../../packages/core/src/secret-exports.js';
import { isRecord } from '../../packages/core/src/utils.js';
import { type GitHubIdentity, GitHubIdentityError } from './identity.js';
import { jjConfigWithOverlay, jjOverlay } from './jj.js';

const DIRECTORY_PREFIX = 'sandpiper-github-';
const tokenNames = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;
const keyCleanupWarning = 'Could not remove the temporary GitHub signing key.';
const keyDirectories = new Map<string, 'active' | 'stale'>();

function removeKeyDirectory(directory: string): boolean {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    keyDirectories.set(directory, 'stale');
    return false;
  }
  keyDirectories.delete(directory);
  if (keyDirectories.size === 0) process.removeListener('exit', removeKeysOnExit);
  return true;
}

function removeKeysOnExit(): void {
  for (const directory of keyDirectories.keys()) removeKeyDirectory(directory);
}

export function retryStaleKeyCleanup(): void {
  for (const [directory, state] of keyDirectories) {
    if (state === 'stale') removeKeyDirectory(directory);
  }
}

export function publishToken(value: string): void {
  for (const name of tokenNames) process.env[name] = value;
}

function reclaimCrashedKeyDirectories(temp: string): void {
  for (const entry of readdirSync(temp, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(DIRECTORY_PREFIX)) continue;
    const pid = Number(/^([1-9]\d*)-[a-zA-Z0-9]{6}$/.exec(entry.name.slice(DIRECTORY_PREFIX.length))?.[1]);
    if (!Number.isSafeInteger(pid) || pid > 2 ** 31 - 1 || pid === process.pid) continue;
    const path = join(temp, entry.name);
    try {
      if (process.getuid && lstatSync(path).uid !== process.getuid()) continue;
      process.kill(pid, 0);
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ESRCH') continue;
      rmSync(path, { recursive: true, force: true });
    }
  }
}

export function checkVersionControlRequirements(cwd: string): void {
  const gitOverrides = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'].filter(
    (name) => process.env[name] !== undefined,
  );
  if (gitOverrides.length) {
    throw new GitHubIdentityError(
      `Unset ${gitOverrides.join(', ')} before using a GitHub identity. These variables override the configured Git author or committer.`,
    );
  }
  if (process.env.JJ_USER !== undefined || process.env.JJ_EMAIL !== undefined) {
    throw new GitHubIdentityError(
      'Unset JJ_USER or JJ_EMAIL before using a GitHub identity. These variables override jj commit and push authorship.',
    );
  }
  const ghAvailable = process.env.PATH?.split(delimiter).some((dir) => {
    const binary = resolve(cwd, dir, 'gh');
    try {
      accessSync(binary, constants.X_OK);
      return statSync(binary).isFile();
    } catch {
      return false;
    }
  });
  if (!ghAvailable) throw new GitHubIdentityError('Install gh and put gh on PATH before using a GitHub identity.');
}

function gitQuote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\t', '\\t')}"`;
}

function gitConfigPaths(cwd: string): string[] {
  const configured = process.env.GIT_CONFIG_GLOBAL;
  if (configured !== undefined) return configured ? [resolve(cwd, configured)] : [];
  // Git finds its global files through $HOME, which os.homedir() stops following on Bun after startup.
  const home = process.env.HOME ?? homedir();
  const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config');
  return [resolve(cwd, xdg, 'git/config'), join(home, '.gitconfig')].filter((path) => existsSync(path));
}

function gitConfig(cwd: string): string {
  const defaults = gitConfigPaths(cwd).map((path) => `[include]\npath = ${gitQuote(path)}\n`);
  const https = 'https://github.com/';
  const ssh = ['git@github.com:', 'ssh://git@github.com/'];
  const prefixes = [https, ...ssh];
  const rewrite = (target: string, sources: string[]) =>
    `[url "${target}"]\n${sources.map((url) => `insteadOf = ${url}\npushInsteadOf = ${url}\n`).join('')}`;
  const rewrites = Array.from('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', (char) =>
    rewrite(
      `${https}${char}`,
      prefixes.map((url) => `${url}${char}`),
    ),
  );
  const identityIncludes = prefixes.map(
    (url) => `[includeIf "hasconfig:remote.*.url:${url}*/**"]\npath = identity.gitconfig\n`,
  );
  return [
    ...defaults,
    rewrite(https, ssh),
    ...rewrites,
    '[credential "https://github.com"]\nhelper =\nhelper = !gh auth git-credential\n',
    ...identityIncludes,
  ].join('\n');
}

function gitIdentity(identity: GitHubIdentity, key: string): string {
  return `[author]
name = ${gitQuote(identity.botName)}
email = ${gitQuote(identity.botEmail)}

[committer]
name = ${gitQuote(identity.committerName)}
email = ${gitQuote(identity.committerEmail)}

[gpg]
format = ssh

[gpg "ssh"]
program = ssh-keygen

[user]
signingKey = ${gitQuote(key)}

[commit]
gpgSign = true
`;
}

export async function activateVersionControl(
  identity: GitHubIdentity,
  signingKey: string,
  token: string,
  cwd: string,
  signal: AbortSignal,
): Promise<() => string | undefined> {
  const temp = tmpdir();
  reclaimCrashedKeyDirectories(temp);
  const directory = mkdtempSync(join(temp, `${DIRECTORY_PREFIX}${process.pid}-`));
  if (keyDirectories.size === 0) process.on('exit', removeKeysOnExit);
  keyDirectories.set(directory, 'active');
  let previous: Map<string, string | undefined> | undefined;
  const dispose = () => {
    if (previous) {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    return removeKeyDirectory(directory) ? undefined : keyCleanupWarning;
  };
  try {
    const overlay = join(directory, 'jj.toml');
    const key = join(directory, 'signing-key');
    const global = join(directory, 'gitconfig');
    const config = {
      GIT_CONFIG_GLOBAL: global,
      JJ_CONFIG: await jjConfigWithOverlay(overlay, cwd, directory, signal),
    };
    signal.throwIfAborted();
    const write = (path: string, value: string) => writeFileSync(path, value, { flag: 'wx', mode: 0o600 });
    write(global, gitConfig(cwd));
    write(join(directory, 'identity.gitconfig'), gitIdentity(identity, key));
    write(overlay, jjOverlay(identity, key));
    write(key, signingKey.endsWith('\n') ? signingKey : `${signingKey}\n`);

    const exports = [...GITHUB_CONFIG_PATHS, ...tokenNames];
    const onePasswordExports = new Set(process.env[ONEPASSWORD_EXPORTS_ENV]?.split(','));
    const originals = Object.fromEntries(
      GITHUB_CONFIG_PATHS.filter((name) => !onePasswordExports.has(name)).map((name) => [name, process.env[name]]),
    );
    previous = new Map([...exports, GITHUB_ORIGINALS_ENV, GITHUB_EXPORTS_ENV].map((name) => [name, process.env[name]]));
    Object.assign(process.env, config, {
      [GITHUB_ORIGINALS_ENV]: JSON.stringify(originals),
      [GITHUB_EXPORTS_ENV]: exports.join(','),
    });
    publishToken(token);
    return dispose;
  } catch (error) {
    const warning = dispose();
    const reason =
      error instanceof GitHubIdentityError ? error.message : 'Could not prepare the Git and jj configuration.';
    throw new GitHubIdentityError(warning ? `${reason} ${warning}` : reason);
  }
}
