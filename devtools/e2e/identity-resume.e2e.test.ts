import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCurrentSystemPrompt, type TranscriptContext } from '@earendil-works/pi-ai';
import { expect, it, onTestFinished } from 'vitest';
import { createIsolatedEnvironment, mockProviderArgs, sourceArgs } from './harness.js';
import { MOCK_RECORD_ENV_VAR } from './mock-provider.js';
import { runCli } from './run-cli.js';

it('passes the CLI identity flag to the first model request', () => {
  const box = createIsolatedEnvironment();
  onTestFinished(box.cleanup);
  const record = join(box.root, 'requests.jsonl');
  const identity = '<identity>Identity from the CLI</identity>';
  const result = runCli(
    { cwd: box.cwd, env: { ...box.env, [MOCK_RECORD_ENV_VAR]: record } },
    'bun',
    sourceArgs(...mockProviderArgs(), '--identity', identity, '-p', 'First request'),
  );

  expect(result.status, result.stderr).toBe(0);
  const requests = readFileSync(record, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as TranscriptContext);
  expect(requests).toHaveLength(1);
  expect(getCurrentSystemPrompt(requests[0]?.messages ?? [])).toContain(identity);
});
