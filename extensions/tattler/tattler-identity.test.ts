import { existsSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { testSandbox } from '../../devtools/testing/test-session.js';
import { listPeerSockets, sweepDeadEndpoints } from './tattler-identity.js';
import { buildMessage, type TattlerIdentityV0 } from './tattler-protocol.js';

it('lists identity files only for peers with a confirmed live socket', async () => {
  const { runtimeDir } = await testSandbox();
  const paths = new Map(
    ['alive', 'unknown', 'refused'].map((state) => [state, join(runtimeDir, `${state}.sock`)] as const),
  );
  for (const [name, socketPath] of paths) {
    writeFileSync(join(runtimeDir, `${name}.id`), JSON.stringify({ name, socketPath, shortId: name }));
  }
  const own: TattlerIdentityV0 = buildMessage('tattler.identity.v0', {
    name: 'self',
    socketPath: join(runtimeDir, 'self.sock'),
    shortId: 'self',
  });
  const probeSocket = vi.fn(async (path: string) =>
    path === paths.get('alive')
      ? ('alive' as const)
      : path === paths.get('unknown')
        ? ('unknown' as const)
        : ('refused' as const),
  );

  const { peers, warnings } = await listPeerSockets(runtimeDir, own, probeSocket);
  expect(warnings).toEqual([]);

  expect(peers.map(({ name }) => name)).toEqual(['alive']);
  expect(probeSocket.mock.calls.map(([path]) => path).sort()).toEqual([...paths.values()].sort());
});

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
