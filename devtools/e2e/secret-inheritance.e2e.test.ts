import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createIsolatedEnvironment, mockProviderArgs, sourceArgs } from './harness.js';
import { encodeMockScript, MOCK_SCRIPT_ENV_VAR } from './mock-provider.js';
import { runCli } from './run-cli.js';

it('clears inherited secrets before loading extensions and before any shell tool inherits the environment', () => {
  const box = createIsolatedEnvironment({
    SANDPIPER_ONEPASSWORD_EXPORTS: 'SANDPIPER_FIXTURE_SECRET',
    SANDPIPER_FIXTURE_SECRET: 'parent 1Password secret',
    PI_FIXTURE_SECRET: 'parent alias',
    SANDPIPER_GITHUB_EXPORTS: 'GH_TOKEN',
    GH_TOKEN: 'parent GitHub token',
    KEEP_ME: 'unrelated launch value',
    [MOCK_SCRIPT_ENV_VAR]: encodeMockScript([
      { type: 'toolCall', toolName: 'bash', arguments: { command: 'node shell-probe.mjs' } },
      { type: 'text', text: 'Done.' },
    ]),
  });
  onTestFinished(box.cleanup);
  const factorySnapshot = join(box.cwd, 'factory.json');
  const shellSnapshot = join(box.cwd, 'shell.json');
  const extension = join(box.cwd, 'factory-probe.mjs');
  const capture = `import { writeFileSync } from 'node:fs';
function save(path) {
  const keys = ['GH_TOKEN', 'SANDPIPER_FIXTURE_SECRET', 'PI_FIXTURE_SECRET', 'KEEP_ME'];
  writeFileSync(path, JSON.stringify(Object.fromEntries(keys.map((key) => [key, process.env[key]]))));
}
`;
  writeFileSync(extension, `${capture}export default () => save(${JSON.stringify(factorySnapshot)});`);
  writeFileSync(join(box.cwd, 'shell-probe.mjs'), `${capture}save(${JSON.stringify(shellSnapshot)});`);

  const result = runCli(box, 'bun', sourceArgs(...mockProviderArgs(), '-e', extension, '-p', 'Run the shell probe.'));

  expect(result.status, result.stderr).toBe(0);
  for (const path of [factorySnapshot, shellSnapshot]) {
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ KEEP_ME: 'unrelated launch value' });
  }
});
