import { existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox } from '../../devtools/testing/test-session.js';
import { parseGitHubIdentity } from './identity.js';
import { createGitHubVersionControl } from './vcs.js';

const identity = parseGitHubIdentity({
  appId: 123,
  botUserId: 42,
  appSlug: 'test-app',
  privateKeyRef: '$APP_KEY',
  signingKeyRef: '$SSH_KEY',
  installationId: 901,
  committerName: 'Test Maintainer',
  committerEmail: 'test@example.invalid',
});

it('restores credentials immediately but keeps the exit hook when key cleanup needs a retry', async () => {
  const box = await testSandbox();
  const before = { JJ_CONFIG: '', GH_TOKEN: 'ambient-token' };
  const fake = createTestHost({ tmpDir: box.root, homeDir: box.root, env: before });
  const removeDirectory = vi.fn((path: string) => rmSync(path, { recursive: true, force: true }));
  removeDirectory.mockImplementationOnce(() => {
    throw new Error('fixture cleanup failed');
  });
  const vcs = createGitHubVersionControl(fake.host, { removeDirectory });
  const dispose = await vcs.activateVersionControl(
    identity,
    'fixture',
    'active-token',
    box.cwd,
    new AbortController().signal,
  );
  const path = fake.host.env.GIT_CONFIG_GLOBAL;
  if (!path) throw new Error('No overlay generated');
  const dir = dirname(path);
  expect(fake.exitHandlerCount).toBe(1);
  expect(dispose()).toBeDefined();
  expect(fake.host.env).toEqual(before);
  expect(existsSync(dir)).toBe(true);
  expect(fake.exitHandlerCount).toBe(1);

  vcs.retryStaleKeyCleanup();
  expect(removeDirectory.mock.calls).toEqual([[dir], [dir]]);
  expect(existsSync(dir)).toBe(false);
  expect(fake.exitHandlerCount).toBe(0);
});

it('removes each owned overlay on process exit without a session shutdown', async () => {
  const box = await testSandbox();
  const fake = createTestHost({ tmpDir: box.root, homeDir: box.root, env: { JJ_CONFIG: '' } });
  const vcs = createGitHubVersionControl(fake.host);
  await vcs.activateVersionControl(identity, 'fixture', 'active-token', box.cwd, new AbortController().signal);
  const path = fake.host.env.GIT_CONFIG_GLOBAL;
  if (!path) throw new Error('No overlay generated');
  expect(existsSync(path)).toBe(true);
  fake.exit();
  expect(existsSync(path)).toBe(false);
  expect(fake.exitHandlerCount).toBe(0);
});
