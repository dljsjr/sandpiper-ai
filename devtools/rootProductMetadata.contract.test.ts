import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createIsolatedEnvironment } from './e2e/harness.js';
import { runCli } from './e2e/run-cli.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bun = process.env.BUN_EXECUTABLE ?? 'bun';

interface ProductManifest {
  readonly name: string;
  readonly version: string;
  readonly packageManager: string;
  readonly engines: { readonly bun: string };
  readonly piConfig: { readonly name: string; readonly configDir: string; readonly bin: string };
  readonly bin: Readonly<Record<string, string>>;
  readonly files: readonly string[];
  readonly dependencies: Readonly<Record<string, string>>;
  readonly devDependencies: Readonly<Record<string, string>>;
  readonly bundledDependencies: readonly string[];
  readonly scripts: Readonly<Record<string, string>> & { readonly build: string };
}

function manifest(): ProductManifest {
  return JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as ProductManifest;
}

describe('root Sandpiper product', () => {
  it('owns the existing installed identity and stable command paths without a duplicate CLI product', () => {
    expect(manifest()).toMatchObject({
      name: 'sandpiper-ai-cli',
      version: '0.0.1',
      private: true,
      piConfig: { name: 'sandpiper', configDir: '.sandpiper', bin: 'sandpiper' },
      bin: {
        sandpiper: './packages/cli/bin/sandpiper',
        'sandpiper-system-prompt': './packages/cli/bin/sandpiper-system-prompt',
      },
    });
    expect(manifest()).not.toHaveProperty('workspaces');
    for (const directory of [
      'packages/cli',
      'packages/core',
      'packages/capability-autotoon',
      'extensions/autotoon',
      'extensions/system',
      'extensions/web-fetch',
      'extensions/web-search',
    ]) {
      expect(existsSync(join(repoRoot, directory, 'package.json'))).toBe(false);
    }
    expect(existsSync(join(repoRoot, 'packages/capability-autotoon'))).toBe(false);
  });

  it('ships all pinned external runtime dependencies and keeps bundled source dependencies build-only', () => {
    const product = manifest();
    expect(product.dependencies).toEqual({
      '@1password/sdk': '0.6.0',
      '@earendil-works/pi-ai': '1.10.0',
      '@earendil-works/pi-coding-agent': '1.10.0',
      '@earendil-works/pi-mcp': '1.10.0',
      '@earendil-works/pi-tui': '1.10.0',
      jsdom: '30.0.1',
      'quickjs-wasi': '3.6.2',
    });
    expect([...product.bundledDependencies].sort()).toEqual(Object.keys(product.dependencies).sort());
    expect(product.scripts.build).toContain('--external @1password/sdk');
    for (const retired of ['mcporter', 'sandpiper-ai-core', 'syncpack']) {
      expect(product.devDependencies).not.toHaveProperty(retired);
    }
    for (const name of [
      'pi-autotoon',
      'pi-background',
      'pi-identity',
      'pi-session',
      'pi-system-notifications',
      'pi-system-prompt-ext',
      'pi-tattler',
      'pi-web',
    ]) {
      const [source, revision] = (product.devDependencies[name] ?? '').split('#');
      expect(source).toBe(`git+https://git.dougstephen.dev/git/sandpiper/${name}`);
      expect(revision).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(product.devDependencies).toMatchObject({
      diff: '9.0.0',
      'sanitize-filename': '1.6.4',
    });
    expect(product.scripts).not.toHaveProperty('check:deps');
    expect(product.scripts.check).toBe(
      'bun run check:tsc && bun run check:biome-check && bun run check:knip && bun run check:markdown',
    );
  });

  it('builds both commands and the monitor worker into a clean root dist without a workspace build graph', () => {
    const box = createIsolatedEnvironment();
    onTestFinished(box.cleanup);
    const { cwd: root, env } = box;
    mkdirSync(join(root, 'packages/cli'), { recursive: true });
    mkdirSync(join(root, 'dist/resources'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(root, 'dist/obsolete.js'), 'retired chunk');
    writeFileSync(join(root, 'dist/resources/retired.txt'), 'retired payload');
    writeFileSync(join(root, 'packages/cli/sandpiper_standalone.ts'), 'export const cli = true;\n');
    writeFileSync(join(root, 'packages/cli/sandpiper_system_prompt.ts'), 'export const prompt = true;\n');
    mkdirSync(join(root, 'node_modules/pi-background/src'), { recursive: true });
    writeFileSync(join(root, 'node_modules/pi-background/src/monitor-worker.js'), 'export const worker = true;\n');
    execFileSync(bun, ['exec', manifest().scripts.build], { cwd: root, env, stdio: 'pipe' });
    expect(existsSync(join(root, 'dist/monitor-worker.js'))).toBe(true);
    expect(existsSync(join(root, 'dist/obsolete.js'))).toBe(false);
    expect(existsSync(join(root, 'dist/resources'))).toBe(false);
    for (const entrypoint of ['sandpiper_standalone.js', 'sandpiper_system_prompt.js']) {
      expect(runCli(box, 'node', [join(root, 'dist', entrypoint)]).status).toBe(0);
    }
  });

  it('packs root-owned output and public files with the tested Bun toolchain and no install build', () => {
    const product = manifest();
    expect(product.files).toEqual([
      'packages/cli/bin/',
      'packages/core/system-prompt/',
      'dist/**/*.js',
      'dist/**/*.js.map',
      'docs/',
      'LICENSE',
      'README.md',
      'CONTRIBUTING.md',
    ]);
    expect(product.packageManager).toBe('bun@1.4.4');
    expect(product.engines.bun).toBe('>=1.4.4');
    expect(product.scripts['pack:cli']).toBe('bun run build && bun pm pack --ignore-scripts --destination ./dist');
    for (const lifecycle of ['preinstall', 'install', 'postinstall', 'prepare']) {
      expect(product.scripts[lifecycle]).toBeUndefined();
    }
  });

  it.each([
    ['packages/core', 'src/utils.ts'],
    ['extensions/system', 'extension-factories.ts'],
  ])('%s keeps source modules without a package barrel or emitted build', (directory, source) => {
    expect(existsSync(join(repoRoot, directory, source))).toBe(true);
    expect(existsSync(join(repoRoot, directory, 'src/index.ts'))).toBe(false);
    expect(existsSync(join(repoRoot, directory, 'dist'))).toBe(false);
  });

  it.each(['sandpiper', 'sandpiper-system-prompt'])('%s exits with status 1 when its bundle is missing', (command) => {
    const box = createIsolatedEnvironment();
    onTestFinished(box.cleanup);
    writeFileSync(join(box.cwd, 'package.json'), JSON.stringify({ type: 'module' }));
    const binDir = join(box.cwd, 'packages/cli/bin');
    mkdirSync(binDir, { recursive: true });
    const bin = join(binDir, command);
    cpSync(join(repoRoot, 'packages/cli/bin', command), bin);

    expect(runCli(box, 'node', [bin]).status).toBe(1);
  });

  it('packs entrypoints and chunk maps without old archives or private output on a direct repack', () => {
    const box = createIsolatedEnvironment();
    onTestFinished(box.cleanup);
    const { cwd: root, env } = box;
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'sandpiper-pack-fixture', version: '0.0.1', private: true, files: manifest().files }),
    );
    const runtimeFiles = [
      'dist/sandpiper_standalone.js',
      'dist/sandpiper_standalone.js.map',
      'dist/sandpiper_system_prompt.js',
      'dist/sandpiper_system_prompt.js.map',
      'dist/chunks/shared.js',
      'dist/chunks/shared.js.map',
    ];
    for (const path of [...runtimeFiles, 'dist/previous-build.tgz', 'dist/private.txt']) {
      const destination = join(root, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, 'fixture\n');
    }
    const pack = () =>
      execFileSync(bun, ['pm', 'pack', '--ignore-scripts', '--quiet', '--destination', './dist'], {
        cwd: root,
        env,
        encoding: 'utf8',
      });
    pack();
    pack();
    const entries = execFileSync('tar', ['-tzf', join(root, 'dist/sandpiper-pack-fixture-0.0.1.tgz')], {
      env,
      encoding: 'utf8',
    })
      .trim()
      .split('\n');
    expect(entries).toEqual(expect.arrayContaining(runtimeFiles.map((path) => `package/${path}`)));
    expect(entries.filter((entry) => entry.endsWith('.tgz'))).toEqual([]);
    expect(entries).not.toContain('package/dist/private.txt');
  });
});
