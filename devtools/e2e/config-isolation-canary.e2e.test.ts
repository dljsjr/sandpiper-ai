import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createIsolatedEnvironment, sourceArgs } from './harness.js';
import { runCli } from './run-cli.js';

it('does not load an ambient agent configuration or complete an unpinned, keyless turn', () => {
  const box = createIsolatedEnvironment();
  onTestFinished(box.cleanup);
  const ambient = join(box.root, 'ambient-agent');
  const probe = join(ambient, 'probe.mjs');
  const loaded = join(ambient, 'loaded');
  mkdirSync(ambient);
  writeFileSync(join(ambient, 'settings.json'), JSON.stringify({ extensions: [probe] }));
  writeFileSync(
    probe,
    `import { writeFileSync } from 'node:fs';
export default function () { writeFileSync(${JSON.stringify(loaded)}, ''); }
`,
  );
  const child = createIsolatedEnvironment({ SANDPIPER_CODING_AGENT_DIR: ambient, PI_CODING_AGENT_DIR: ambient });
  onTestFinished(child.cleanup);

  const result = runCli(child, 'bun', sourceArgs('-p', 'An unpinned prompt'));

  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(existsSync(loaded)).toBe(false);
});
