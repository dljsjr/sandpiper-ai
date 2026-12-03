import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createIsolatedEnvironment, sourceArgs } from './harness.js';
import { runCli } from './run-cli.js';

function plantProbe(directory: string) {
  const extension = join(directory, 'probe.mjs');
  const marker = join(directory, 'loaded');
  writeFileSync(
    extension,
    `import { writeFileSync } from 'node:fs';
export default function () { writeFileSync(${JSON.stringify(marker)}, ''); }
`,
  );
  return { extension, marker };
}

it('loads an explicit extension but not ambient configuration before an unpinned, keyless turn fails', () => {
  const box = createIsolatedEnvironment();
  onTestFinished(box.cleanup);
  const ambient = join(box.root, 'ambient-agent');
  mkdirSync(ambient);
  const ambientProbe = plantProbe(ambient);
  writeFileSync(join(ambient, 'settings.json'), JSON.stringify({ extensions: [ambientProbe.extension] }));
  const child = createIsolatedEnvironment({ SANDPIPER_CODING_AGENT_DIR: ambient, PI_CODING_AGENT_DIR: ambient });
  onTestFinished(child.cleanup);
  const isolatedProbe = plantProbe(child.cwd);

  const result = runCli(child, 'bun', sourceArgs('-e', isolatedProbe.extension, '-p', 'An unpinned prompt'));

  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(existsSync(isolatedProbe.marker)).toBe(true);
  expect(existsSync(ambientProbe.marker)).toBe(false);
});
