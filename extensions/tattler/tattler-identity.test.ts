import { existsSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { testSandbox } from '../../devtools/testing/test-session.js';
import { sweepDeadEndpoints } from './tattler-identity.js';

it('removes old identity files whose socket is gone but leaves unreadable files alone', async () => {
  const { runtimeDir } = await testSandbox();
  const orphan = join(runtimeDir, 'orphan.id');
  const unreadable = join(runtimeDir, 'garbled.id');
  const now = Date.now();
  const old = new Date(now - 60_000);
  writeFileSync(orphan, JSON.stringify({ socketPath: join(runtimeDir, 'missing.sock') }));
  writeFileSync(unreadable, 'not json');
  for (const path of [orphan, unreadable]) utimesSync(path, old, old);
  const probeSocket = vi.fn();

  expect(await sweepDeadEndpoints(runtimeDir, { minAgeMs: 10_000, probeSocket, now: () => now })).toEqual([orphan]);
  expect(probeSocket).not.toHaveBeenCalled();
  expect(existsSync(unreadable)).toBe(true);
});
