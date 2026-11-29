import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { promisify } from 'node:util';
import { type GitHubIdentity, GitHubIdentityError } from './identity.js';

const execute = promisify(execFile);

async function jjUserPaths(cwd: string, signal: AbortSignal): Promise<string[]> {
  if (process.env.JJ_CONFIG !== undefined) return process.env.JJ_CONFIG.split(delimiter).filter(Boolean);
  try {
    const { stdout } = await execute('jj', ['--color=never', '--no-pager', 'config', 'path', '--user'], {
      cwd,
      signal,
      timeout: 5_000,
    });
    return stdout.split(/\r?\n/).filter(Boolean);
  } catch {
    throw new GitHubIdentityError('Could not read the jj user configuration paths. Make sure jj is available.');
  }
}

export async function jjConfigWithOverlay(
  overlay: string,
  cwd: string,
  configQueryDirectory: string,
  signal: AbortSignal,
): Promise<string> {
  const paths = await jjUserPaths(configQueryDirectory, signal);
  const directoryIndex = paths.findIndex((path) =>
    statSync(resolve(cwd, path), { throwIfNoEntry: false })?.isDirectory(),
  );
  paths.splice(directoryIndex === -1 ? paths.length : directoryIndex, 0, overlay);
  return paths.join(delimiter);
}

export function jjOverlay(identity: GitHubIdentity, keyPath: string): string {
  const quote = JSON.stringify;
  const signOnPush = `author_email(exact:${quote(identity.botEmail)}) & ~signed()`;
  return `[user]
name = ${quote(identity.botName)}
email = ${quote(identity.botEmail)}

[signing]
backend = "ssh"
key = ${quote(keyPath)}
behavior = "drop"

[signing.backends.ssh]
program = "ssh-keygen"

[revsets]
git-sign-on-push = ${quote(signOnPush)}

[[--scope]]
--when.commands = ["git push"]

[--scope.user]
name = ${quote(identity.committerName)}
email = ${quote(identity.committerEmail)}
`;
}
