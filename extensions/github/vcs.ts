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
import { delimiter, join, resolve } from 'node:path';
import type { Host } from '../../packages/core/src/host.js';
import {
  GITHUB_CONFIG_PATHS,
  GITHUB_EXPORTS_ENV,
  GITHUB_ORIGINALS_ENV,
  ONEPASSWORD_EXPORTS_ENV,
} from '../../packages/core/src/secret-exports.js';
import { type GitHubIdentity, GitHubIdentityError } from './identity.js';
import { jjConfigWithOverlay, jjOverlay } from './jj.js';

const DIRECTORY_PREFIX = 'sandpiper-github-';
const tokenNames = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;
const keyCleanupWarning = 'Could not remove the temporary GitHub signing key.';
export function publishToken(value: string, { env }: Pick<Host, 'env'>): void {
  for (const name of tokenNames) env[name] = value;
}

function reclaimCrashedKeyDirectories(host: Pick<Host, 'tmpDir' | 'pid' | 'uid' | 'isProcessAlive'>): void {
  for (const entry of readdirSync(host.tmpDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(DIRECTORY_PREFIX)) continue;
    const pid = Number(/^([1-9]\d*)-[a-zA-Z0-9]{6}$/.exec(entry.name.slice(DIRECTORY_PREFIX.length))?.[1]);
    if (!Number.isSafeInteger(pid) || pid > 2 ** 31 - 1 || pid === host.pid) continue;
    const path = join(host.tmpDir, entry.name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info === undefined || (host.uid !== undefined && info.uid !== host.uid)) continue;
    if (!host.isProcessAlive(pid)) rmSync(path, { recursive: true, force: true });
  }
}

export function checkVersionControlRequirements(cwd: string, { env }: Pick<Host, 'env'>): void {
  const gitOverrides = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'].filter(
    (name) => env[name] !== undefined,
  );
  if (gitOverrides.length) {
    throw new GitHubIdentityError(
      `Unset ${gitOverrides.join(', ')} before using a GitHub identity. These variables override the configured Git author or committer.`,
    );
  }
  if (env.JJ_USER !== undefined || env.JJ_EMAIL !== undefined) {
    throw new GitHubIdentityError(
      'Unset JJ_USER or JJ_EMAIL before using a GitHub identity. These variables override jj commit and push authorship.',
    );
  }
  const ghAvailable = env.PATH?.split(delimiter).some((dir) => {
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

function gitConfigPaths(cwd: string, { env, homeDir }: Pick<Host, 'env' | 'homeDir'>): string[] {
  const configured = env.GIT_CONFIG_GLOBAL;
  if (configured !== undefined) return configured ? [resolve(cwd, configured)] : [];
  // Git finds its global files through $HOME, which os.homedir() stops following on Bun after startup.
  const home = env.HOME ?? homeDir;
  const xdg = env.XDG_CONFIG_HOME || join(home, '.config');
  return [resolve(cwd, xdg, 'git/config'), join(home, '.gitconfig')].filter((path) => existsSync(path));
}

function gitConfig(cwd: string, host: Pick<Host, 'env' | 'homeDir'>): string {
  const defaults = gitConfigPaths(cwd, host).map((path) => `[include]\npath = ${gitQuote(path)}\n`);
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

export function createGitHubVersionControl(
  host: Pick<Host, 'env' | 'pid' | 'uid' | 'tmpDir' | 'homeDir' | 'onExit' | 'isProcessAlive' | 'run'>,
  {
    removeDirectory = (path) => rmSync(path, { recursive: true, force: true }),
  }: { readonly removeDirectory?: (directory: string) => void } = {},
) {
  let stopExitCleanup: (() => void) | undefined;
  const keyDirectories = new Map<string, 'active' | 'stale'>();

  function removeKeyDirectory(directory: string): boolean {
    try {
      removeDirectory(directory);
    } catch {
      keyDirectories.set(directory, 'stale');
      return false;
    }
    keyDirectories.delete(directory);
    if (keyDirectories.size === 0) {
      stopExitCleanup?.();
      stopExitCleanup = undefined;
    }
    return true;
  }

  function removeKeysOnExit(): void {
    for (const directory of keyDirectories.keys()) removeKeyDirectory(directory);
  }

  function retryStaleKeyCleanup(): void {
    for (const [directory, state] of keyDirectories) {
      if (state === 'stale') removeKeyDirectory(directory);
    }
  }

  async function activateVersionControl(
    identity: GitHubIdentity,
    signingKey: string,
    token: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<() => string | undefined> {
    const temp = host.tmpDir;
    reclaimCrashedKeyDirectories(host);
    const directory = mkdtempSync(join(temp, `${DIRECTORY_PREFIX}${host.pid}-`));
    if (keyDirectories.size === 0) stopExitCleanup = host.onExit(removeKeysOnExit);
    keyDirectories.set(directory, 'active');
    let previous: Map<string, string | undefined> | undefined;
    const dispose = () => {
      if (previous) {
        for (const [name, value] of previous) {
          if (value === undefined) delete host.env[name];
          else host.env[name] = value;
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
        JJ_CONFIG: await jjConfigWithOverlay(overlay, cwd, directory, signal, host),
      };
      signal.throwIfAborted();
      const write = (path: string, value: string) => writeFileSync(path, value, { flag: 'wx', mode: 0o600 });
      write(global, gitConfig(cwd, host));
      write(join(directory, 'identity.gitconfig'), gitIdentity(identity, key));
      write(overlay, jjOverlay(identity, key));
      write(key, signingKey.endsWith('\n') ? signingKey : `${signingKey}\n`);

      const exports = [...GITHUB_CONFIG_PATHS, ...tokenNames];
      const onePasswordExports = new Set(host.env[ONEPASSWORD_EXPORTS_ENV]?.split(','));
      const originals = Object.fromEntries(
        GITHUB_CONFIG_PATHS.filter((name) => !onePasswordExports.has(name)).map((name) => [name, host.env[name]]),
      );
      previous = new Map([...exports, GITHUB_ORIGINALS_ENV, GITHUB_EXPORTS_ENV].map((name) => [name, host.env[name]]));
      Object.assign(host.env, config, {
        [GITHUB_ORIGINALS_ENV]: JSON.stringify(originals),
        [GITHUB_EXPORTS_ENV]: exports.join(','),
      });
      publishToken(token, host);
      return dispose;
    } catch (error) {
      const warning = dispose();
      const reason =
        error instanceof GitHubIdentityError ? error.message : 'Could not prepare the Git and jj configuration.';
      throw new GitHubIdentityError(warning ? `${reason} ${warning}` : reason);
    }
  }

  return { activateVersionControl, retryStaleKeyCleanup };
}
