import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clearInheritedSecretExports,
  configurePiEnvironment,
  findPackageRoot,
  mirrorPiSandpiperEnvironment,
  resolveStandalonePaths,
} from './standalone_bootstrap.js';

describe('standalone bootstrap', () => {
  it('redacts inherited extension variables and their mirror aliases before bootstrapping', () => {
    const env = {
      SANDPIPER_ONEPASSWORD_EXPORTS: 'MODEL_KEY,SANDPIPER_TOOL_KEY,PI_OTHER_KEY',
      PI_ONEPASSWORD_EXPORTS: 'MODEL_KEY,SANDPIPER_TOOL_KEY,PI_OTHER_KEY',
      SANDPIPER_GITHUB_EXPORTS: 'GH_TOKEN,GITHUB_TOKEN,GIT_CONFIG_GLOBAL,JJ_CONFIG',
      PI_GITHUB_EXPORTS: 'GH_TOKEN',
      SANDPIPER_GITHUB_ORIGINALS: JSON.stringify({
        GIT_CONFIG_GLOBAL: '/user/gitconfig',
        JJ_CONFIG: '/user/config:/user/conf.d',
      }),
      PI_GITHUB_ORIGINALS: '{}',
      GH_TOKEN: 'inherited-gh-token',
      GITHUB_TOKEN: 'inherited-gh-token',
      MODEL_KEY: 'inherited-secret',
      SANDPIPER_TOOL_KEY: 'inherited-key',
      PI_TOOL_KEY: 'mirrored-key',
      PI_OTHER_KEY: 'inherited-other-key',
      SANDPIPER_OTHER_KEY: 'mirrored-other-key',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'maintainer',
      GIT_CONFIG_GLOBAL: '/parent/gitconfig',
      JJ_CONFIG: '/user/config:/parent/jj.toml:/user/conf.d',
      KEEP_ME: 'unrelated',
    };

    clearInheritedSecretExports(env);
    mirrorPiSandpiperEnvironment(env);

    expect(env).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'maintainer',
      GIT_CONFIG_GLOBAL: '/user/gitconfig',
      JJ_CONFIG: '/user/config:/user/conf.d',
      KEEP_ME: 'unrelated',
    });
  });

  it('unsets synthesized paths and does not restore a path owned by 1Password', () => {
    const env = {
      SANDPIPER_GITHUB_EXPORTS: 'GH_TOKEN,GITHUB_TOKEN,GIT_CONFIG_GLOBAL,JJ_CONFIG',
      SANDPIPER_GITHUB_ORIGINALS: JSON.stringify({ JJ_CONFIG: '/not-restored' }),
      SANDPIPER_ONEPASSWORD_EXPORTS: 'JJ_CONFIG',
      GH_TOKEN: 'inherited-gh-token',
      GITHUB_TOKEN: 'inherited-gh-token',
      GIT_CONFIG_GLOBAL: '/parent/gitconfig',
      JJ_CONFIG: '/parent/jj.toml',
    };
    clearInheritedSecretExports(env);
    expect(env).toEqual({});
  });

  it.each(['KEY', 'VALUE'])('compacts the whole Git config pair when 1Password owns its %s', (part) => {
    const env = {
      SANDPIPER_ONEPASSWORD_EXPORTS: `GIT_CONFIG_${part}_0,OTHER_SECRET`,
      OTHER_SECRET: 'exported-secret',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.editor',
      GIT_CONFIG_VALUE_0: 'do-not-inherit',
      GIT_CONFIG_KEY_1: 'core.pager',
      GIT_CONFIG_VALUE_1: 'keep-this-pair',
    };
    clearInheritedSecretExports(env);
    expect(env).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.pager',
      GIT_CONFIG_VALUE_0: 'keep-this-pair',
    });
  });

  it('restores explicitly empty path variables', () => {
    const env = {
      SANDPIPER_GITHUB_EXPORTS: 'GIT_CONFIG_GLOBAL,JJ_CONFIG',
      SANDPIPER_GITHUB_ORIGINALS: JSON.stringify({ GIT_CONFIG_GLOBAL: '', JJ_CONFIG: '' }),
      GIT_CONFIG_GLOBAL: '/parent/gitconfig',
      JJ_CONFIG: '/parent/jj.toml',
    };
    clearInheritedSecretExports(env);
    expect(env).toEqual({ GIT_CONFIG_GLOBAL: '', JJ_CONFIG: '' });
  });

  it('does not mirror private export markers in either direction', () => {
    const env = {
      SANDPIPER_ONEPASSWORD_EXPORTS: 'TEST_KEY',
      SANDPIPER_GITHUB_EXPORTS: 'GH_TOKEN',
      PI_GITHUB_ORIGINALS: '{}',
    };
    mirrorPiSandpiperEnvironment(env);
    expect(env).toEqual({
      SANDPIPER_ONEPASSWORD_EXPORTS: 'TEST_KEY',
      SANDPIPER_GITHUB_EXPORTS: 'GH_TOKEN',
      PI_GITHUB_ORIGINALS: '{}',
    });
  });

  it('finds the nearest package root by package name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandpiper-standalone-bootstrap-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'sandpiper-ai' }));
      const nested = join(dir, 'packages', 'cli');
      mkdirSync(nested, { recursive: true });
      expect(findPackageRoot(nested, 'sandpiper-ai')).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the installed product root without a repository root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandpiper-installed-bootstrap-'));
    try {
      const packageDir = join(dir, 'node_modules', 'sandpiper-ai-cli');
      const startDir = join(packageDir, 'dist');
      mkdirSync(startDir, { recursive: true });
      const manifest = JSON.stringify({ name: 'sandpiper-ai-cli', version: '1.2.3' });
      writeFileSync(join(packageDir, 'package.json'), manifest);
      expect(resolveStandalonePaths({ startDir, env: {} })).toEqual({ packageDir });
      expect(readFileSync(join(packageDir, 'package.json'), 'utf8')).toBe(manifest);
      expect(existsSync(join(dir, 'dist', 'standalone-package'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves source and built modules to the same real product metadata', () => {
    const packageDir = mkdtempSync(join(tmpdir(), 'sandpiper-source-bootstrap-'));
    try {
      const manifest = JSON.stringify({
        name: 'sandpiper-ai-cli',
        version: '1.2.3',
        piConfig: { name: 'sandpiper', configDir: '.sandpiper', bin: 'sandpiper' },
      });
      writeFileSync(join(packageDir, 'package.json'), manifest);
      for (const startDir of [join(packageDir, 'packages', 'cli'), join(packageDir, 'dist')]) {
        mkdirSync(startDir, { recursive: true });
        expect(resolveStandalonePaths({ startDir, env: {} })).toEqual({ packageDir });
        expect(readFileSync(join(packageDir, 'package.json'), 'utf8')).toBe(manifest);
      }
      expect(existsSync(join(packageDir, 'packages', 'cli', 'package.json'))).toBe(false);
    } finally {
      rmSync(packageDir, { recursive: true, force: true });
    }
  });

  it('does not fall back to an ancestor checkout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandpiper-missing-resources-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'sandpiper-ai-cli' }));
      const packageDir = join(dir, 'node_modules', 'sandpiper-ai-cli');
      const startDir = join(packageDir, 'dist');
      mkdirSync(startDir, { recursive: true });
      writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'sandpiper-ai-cli' }));
      expect(resolveStandalonePaths({ startDir, env: {} })).toEqual({ packageDir });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts an existing package directory override without generating files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandpiper-bootstrap-overrides-'));
    try {
      const packageDir = join(dir, 'metadata');
      mkdirSync(packageDir);
      const paths = resolveStandalonePaths({
        startDir: join(dir, 'ignored'),
        env: { SANDPIPER_STANDALONE_PACKAGE_DIR: packageDir },
      });
      expect(paths).toEqual({ packageDir });
      expect(existsSync(join(packageDir, 'package.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('anchors the product root to an explicit metadata package instead of the module location', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandpiper-package-override-'));
    try {
      const packageDir = join(dir, 'metadata');
      mkdirSync(packageDir);
      const paths = resolveStandalonePaths({
        startDir: join(dir, 'unrelated', 'dist'),
        env: { SANDPIPER_STANDALONE_PACKAGE_DIR: packageDir },
      });
      expect(paths).toEqual({ packageDir });
      expect(existsSync(join(packageDir, 'package.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sets Pi environment before importing Pi', () => {
    const env: Record<string, string | undefined> = {};
    configurePiEnvironment(
      { cwd: process.cwd(), packageDir: '/bundle', piPackageDir: '/pi-package', piVersion: '1.3.0' },
      env,
    );
    expect(env.PI_PACKAGE_DIR).toBe('/bundle');
    expect(env.PI_CODING_AGENT_PACKAGE).toBe('/pi-package');
    expect(env.PI_CODING_AGENT_VERSION).toBe('1.3.0');
    expect(env.SANDPIPER_CODING_AGENT_PACKAGE).toBe('/bundle');
  });

  it.each([
    ['PI_SKIP_VERSION_CHECK', '1'],
    ['SANDPIPER_SKIP_VERSION_CHECK', '1'],
  ])("leaves Pi's version check on unless %s turns it off", (key, value) => {
    const env: Record<string, string | undefined> = {};
    configurePiEnvironment(
      { cwd: process.cwd(), packageDir: '/bundle', piPackageDir: '/pi-package', piVersion: '1.3.0' },
      env,
    );
    mirrorPiSandpiperEnvironment(env);
    expect(env.PI_SKIP_VERSION_CHECK).toBeUndefined();

    env[key] = value;
    mirrorPiSandpiperEnvironment(env);
    expect(env.PI_SKIP_VERSION_CHECK).toBe('1');
  });

  it('keeps the default Journal directory anchored to launch cwd in child processes', () => {
    const root = mkdtempSync(join(tmpdir(), 'sandpiper-journal-env-'));
    try {
      const env: NodeJS.ProcessEnv = {};
      configurePiEnvironment(
        { cwd: process.cwd(), packageDir: '/bundle', piPackageDir: '/pi-package', piVersion: '1.3.0' },
        env,
      );
      const journalDir = join(process.cwd(), '.sandpiper');
      expect(env.AGENT_JOURNAL_DIR).toBe(journalDir);
      const childValue = execFileSync(process.execPath, ['-e', 'console.log(process.env.AGENT_JOURNAL_DIR)'], {
        cwd: root,
        env,
        encoding: 'utf8',
      });
      expect(childValue.trim()).toBe(journalDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['/custom/notes', '../relative-notes', ''])('preserves the supplied Journal directory %j', (value) => {
    const env: NodeJS.ProcessEnv = { AGENT_JOURNAL_DIR: value };
    configurePiEnvironment(
      { cwd: process.cwd(), packageDir: '/bundle', piPackageDir: '/pi-package', piVersion: '1.3.0' },
      env,
    );
    expect(env.AGENT_JOURNAL_DIR).toBe(value);
  });

  it('mirrors user-facing Pi and Sandpiper environment variables', () => {
    const env: Record<string, string | undefined> = {
      PI_OFFLINE: '1',
      PI_FOO: 'pi-value',
      SANDPIPER_FOO: 'sandpiper-value',
      SANDPIPER_BAR: 'bar-value',
      SANDPIPER_CODING_AGENT_PACKAGE: '/sandpiper-package',
      PI_CODING_AGENT_PACKAGE: '/pi-package',
      PI_PACKAGE_DIR: '/explicit-package-dir',
    };
    mirrorPiSandpiperEnvironment(env);
    expect(env.SANDPIPER_OFFLINE).toBe('1');
    expect(env.PI_FOO).toBe('sandpiper-value');
    expect(env.SANDPIPER_FOO).toBe('sandpiper-value');
    expect(env.PI_BAR).toBe('bar-value');
    expect(env.PI_CODING_AGENT_PACKAGE).toBe('/pi-package');
    expect(env.SANDPIPER_CODING_AGENT_PACKAGE).toBe('/sandpiper-package');
    expect(env.SANDPIPER_PACKAGE_DIR).toBeUndefined();
  });
});
