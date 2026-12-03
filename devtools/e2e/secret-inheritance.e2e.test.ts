import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { encodeMockScript, MOCK_RECORD_ENV_VAR, MOCK_SCRIPT_ENV_VAR } from './mock-provider.js';
import { runPrintMode } from './print-mode-driver.js';

it('does not send inherited secrets from an offline Sandpiper child to the model', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'sandpiper-inherited-secrets-'));
  try {
    const record = join(scratch, 'model-requests.jsonl');
    const script = encodeMockScript([
      {
        type: 'toolCall',
        toolName: 'bash',
        arguments: {
          command: `printf "child snapshot: %s/%s/%s/%s" "\${SANDPIPER_PARENT_TEST_KEY-missing}" "\${PI_PARENT_TEST_KEY-missing}" "\${GH_TOKEN-missing}" "\${KEEP_TEST_VAR-missing}"`,
        },
      },
      { type: 'text', text: 'done' },
    ]);
    const run = runPrintMode({
      entry: 'sandpiper',
      prompt: 'Print the child environment probe.',
      env: {
        [MOCK_SCRIPT_ENV_VAR]: script,
        [MOCK_RECORD_ENV_VAR]: record,
        SANDPIPER_ONEPASSWORD_EXPORTS: 'SANDPIPER_PARENT_TEST_KEY',
        SANDPIPER_PARENT_TEST_KEY: 'inherited-onepassword-secret',
        PI_PARENT_TEST_KEY: 'inherited-alias-secret',
        SANDPIPER_GITHUB_EXPORTS: 'GH_TOKEN',
        GH_TOKEN: 'inherited-github-secret',
        KEEP_TEST_VAR: 'preserved',
      },
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe('done');
    const seen = readFileSync(record, 'utf8');
    expect(/"text":"child snapshot: ([^"]*)"/.exec(seen)?.[1]).toBe('missing/missing/missing/preserved');
    expect(/inherited-(onepassword|alias|github)-secret/.test(seen)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 30_000);
