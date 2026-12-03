import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCurrentSystemPrompt, type TranscriptContext } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { MOCK_RECORD_ENV_VAR } from './mock-provider.js';
import { runPrintMode } from './print-mode-driver.js';

it('passes the CLI identity flag to the first model request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-identity-'));
  const record = join(dir, 'requests.jsonl');
  const identity = '<identity>Identity from the CLI</identity>';
  try {
    const result = runPrintMode({
      entry: 'sandpiper',
      prompt: 'First request',
      extraArgs: ['--identity', identity],
      env: { [MOCK_RECORD_ENV_VAR]: record },
    });

    expect(result.exitCode).toBe(0);
    const requests = readFileSync(record, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as TranscriptContext);
    expect(requests).toHaveLength(1);
    expect(getCurrentSystemPrompt(requests[0]?.messages ?? [])).toContain(identity);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
