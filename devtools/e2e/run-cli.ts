import { spawnSync } from 'node:child_process';
import type { IsolatedEnvironment } from './harness.js';

export function runCli(box: Pick<IsolatedEnvironment, 'cwd' | 'env'>, command: string, args: readonly string[]) {
  // Print mode reads stdin before running the model. Give it EOF rather than an open pipe.
  const result = spawnSync(command, args, {
    cwd: box.cwd,
    env: box.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  return result;
}
