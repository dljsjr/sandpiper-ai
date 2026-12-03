import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Host } from './host.js';

export type VersionControlSystem = 'jj' | 'git' | 'none' | 'unknown';

export interface SandpiperVersionControlContext {
  readonly system: VersionControlSystem;
  readonly colocatedGit?: boolean;
  readonly detection?: 'session_start';
}

export interface VersionControlDetectionDependencies extends Pick<Host, 'run'> {
  readonly fileExists?: (path: string) => boolean;
}

function findAncestorContaining(cwd: string, name: string, fileExists: (path: string) => boolean): string | undefined {
  let current = cwd;
  while (true) {
    if (fileExists(join(current, name))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function detectJjColocation(cwd: string, run: Host['run']): Promise<boolean | undefined> {
  try {
    const { exitCode, stdout } = await run('jj', ['git', 'colocation', 'status'], { cwd, timeoutMs: 1_000 });
    if (exitCode !== 0) return undefined;
    if (/not currently colocated/i.test(stdout)) return false;
    if (/currently colocated with Git/i.test(stdout)) return true;
  } catch {
    return undefined;
  }
  return undefined;
}

export async function detectVersionControl(
  cwd: string,
  dependencies: VersionControlDetectionDependencies,
): Promise<SandpiperVersionControlContext> {
  const syncFileExists = dependencies.fileExists ?? existsSync;

  const jjRoot = findAncestorContaining(cwd, '.jj', syncFileExists);
  if (jjRoot) {
    return {
      system: 'jj',
      colocatedGit: await detectJjColocation(jjRoot, dependencies.run),
      detection: 'session_start',
    };
  }

  if (findAncestorContaining(cwd, '.git', syncFileExists)) {
    return { system: 'git', detection: 'session_start' };
  }

  return { system: 'none', detection: 'session_start' };
}
