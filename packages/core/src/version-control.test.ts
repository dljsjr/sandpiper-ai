import { detectVersionControl } from 'pi-system-prompt-ext/version-control';
import { describe, expect, it } from 'vitest';
import { createTestHost } from '../../../devtools/testing/test-host.js';

describe('detectVersionControl', () => {
  const fileExists =
    (...paths: string[]) =>
    (path: string) =>
      paths.includes(path);
  const args = ['git', 'colocation', 'status'];

  it.each([
    ['Workspace is currently colocated with Git.', 0, true],
    ['Workspace is not currently colocated with Git.', 0, false],
    ['Workspace is currently colocated with Git.', 1, undefined],
    ['unrecognized version of jj output', 0, undefined],
  ])('detects colocated jj before git (%s, exit %d)', async (stdout, exitCode, colocatedGit) => {
    const fake = createTestHost();
    fake.command('jj', args, { stdout, exitCode });

    expect(
      await detectVersionControl('/repo/subdir', {
        fileExists: fileExists('/repo/.jj', '/repo/.git'),
        run: fake.host.run,
      }),
    ).toEqual({ system: 'jj', colocatedGit, detection: 'session_start' });
    expect(fake.commands).toEqual([{ command: 'jj', args, options: { cwd: '/repo', timeoutMs: 1_000 } }]);
  });

  it('keeps the jj context when the executable is unavailable', async () => {
    const fake = createTestHost();
    fake.command('jj', args, () => {
      throw new Error('unavailable');
    });
    await expect(
      detectVersionControl('/repo', { fileExists: fileExists('/repo/.jj'), run: fake.host.run }),
    ).resolves.toEqual({ system: 'jj', colocatedGit: undefined, detection: 'session_start' });
  });

  it('detects git when jj is absent', async () => {
    const fake = createTestHost();
    expect(
      await detectVersionControl('/repo/subdir', { fileExists: fileExists('/repo/.git'), run: fake.host.run }),
    ).toEqual({ system: 'git', detection: 'session_start' });
    expect(fake.commands).toEqual([]);
  });

  it.each(['.hg', '.svn', '.fslckout', '_FOSSIL_'])('does not detect %s workspaces', async (marker) => {
    const fake = createTestHost();
    expect(
      await detectVersionControl('/repo/subdir', { fileExists: fileExists(`/repo/${marker}`), run: fake.host.run }),
    ).toEqual({ system: 'none', detection: 'session_start' });
    expect(fake.commands).toEqual([]);
  });
});
