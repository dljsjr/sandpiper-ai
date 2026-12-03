import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox } from '../../devtools/testing/test-session.js';
import { resolveTattlerRuntimeDir } from './tattler-runtime-dir.js';

it('prefers the explicit XDG directory and environment namespace, even on macOS', async () => {
  const box = await testSandbox();
  const xdg = join(box.root, 'xdg');
  const { host } = createTestHost({
    platform: 'darwin',
    tmpDir: join(box.root, 'unused'),
    env: {
      XDG_RUNTIME_DIR: xdg,
      TATTLER_RUNTIME_NAMESPACE: '.sample',
    },
  });
  const paths = { processTitle: 'node', userRunDir: undefined, fallbackTmpDir: join(box.root, 'fallback') };
  const warn = vi.fn();
  expect(await resolveTattlerRuntimeDir(host, paths, warn)).toBe(join(xdg, 'sample'));
  expect(existsSync(join(xdg, 'sample'))).toBe(true);
  expect(existsSync(host.tmpDir)).toBe(false);
  expect(warn).not.toHaveBeenCalled();
});

it('uses the system temporary directory on macOS without an XDG override', async () => {
  const box = await testSandbox();
  const tmpDir = join(box.root, 'os-tmp');
  const { host } = createTestHost({ platform: 'darwin', tmpDir });
  const paths = { processTitle: 'fixture', userRunDir: box.runtimeDir, fallbackTmpDir: join(box.root, 'fallback') };
  const warn = vi.fn();

  expect(await resolveTattlerRuntimeDir(host, paths, warn)).toBe(join(tmpDir, 'fixture'));
  expect(existsSync(join(tmpDir, 'fixture'))).toBe(true);
  expect(existsSync(join(box.runtimeDir, 'fixture'))).toBe(false);
  expect(warn).not.toHaveBeenCalled();
});

it('uses the provided fallback on Linux when the per-user directory is unavailable', async () => {
  const box = await testSandbox();
  const { host } = createTestHost({ platform: 'linux' });
  const fallbackTmpDir = join(box.root, 'temp');
  const paths = { processTitle: 'sandpiper-fixture', userRunDir: join(box.root, 'not-a-directory'), fallbackTmpDir };
  writeFileSync(paths.userRunDir, 'fixture conflict');
  const warn = vi.fn();
  expect(await resolveTattlerRuntimeDir(host, paths, warn)).toBe(join(fallbackTmpDir, 'sandpiper-fixture'));
  expect(warn).not.toHaveBeenCalled();
  expect(await resolveTattlerRuntimeDir(host, { ...paths, fallbackTmpDir: paths.userRunDir }, warn)).toBeUndefined();
  expect(warn).toHaveBeenCalledExactlyOnceWith({
    domain: 'tattler',
    kind: 'runtime-dir-unavailable',
    level: 'warning',
    cause: expect.any(String),
  });
});
