import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { createIsolatedEnvironment, mockProviderArgs, OFFLINE_SESSION_ARGS } from './e2e/harness.js';
import { encodeMockScript, MOCK_SCRIPT_ENV_VAR } from './e2e/mock-provider.js';
import { runCli } from './e2e/run-cli.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const bun = process.env.BUN_EXECUTABLE ?? 'bun';

function makeReadOnly(path: string, modes: Map<string, number>): void {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink()) return;
  if (metadata.isDirectory()) {
    for (const entry of readdirSync(path)) makeReadOnly(join(path, entry), modes);
  }
  modes.set(path, metadata.mode & 0o777);
  chmodSync(path, metadata.mode & 0o555);
}

interface ProductManifest {
  readonly name: string;
  readonly version: string;
  readonly dependencies: Readonly<Record<string, string>>;
}

interface Diagnostic {
  readonly prompt: string;
  readonly editableSpans: readonly {
    readonly start: number;
    readonly end: number;
    readonly path: string;
    readonly sourceStart: number;
    readonly sourceEnd: number;
  }[];
}

it('installs offline and runs both shipped commands from a read-only installation under Node and Bun', () => {
  const reply = 'Reply from the packed CLI.';
  const box = createIsolatedEnvironment({
    [MOCK_SCRIPT_ENV_VAR]: encodeMockScript([{ type: 'text', text: reply }]),
  });
  onTestFinished(box.cleanup);
  const product = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as ProductManifest;
  const tarball = join(box.root, `${product.name}-${product.version}.tgz`);
  const consumer = join(box.root, 'consumer');
  mkdirSync(consumer);
  const installed = join(consumer, 'node_modules', product.name);
  const env = {
    ...box.env,
    BUN_INSTALL_CACHE_DIR: join(box.root, 'bun-cache'),
    npm_config_cache: join(box.root, 'npm-cache'),
    npm_config_userconfig: join(box.root, 'npmrc'),
    npm_config_globalconfig: join(box.root, 'global-npmrc'),
    npm_config_update_notifier: 'false',
  };
  execFileSync(bun, ['pm', 'pack', '--ignore-scripts', '--quiet', '--destination', box.root], {
    cwd: repoRoot,
    env,
    timeout: 60_000,
  });
  const entries = execFileSync('tar', ['-tzf', tarball], { env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
    .trim()
    .split('\n');
  expect(entries).toEqual(
    expect.arrayContaining([
      'package/LICENSE',
      'package/README.md',
      'package/CONTRIBUTING.md',
      'package/docs/README.md',
      'package/node_modules/@1password/sdk-core/nodejs/core_bg.wasm',
      'package/node_modules/@earendil-works/pi-mcp/package.json',
      'package/node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/template.html',
    ]),
  );
  expect(
    entries.filter((path) => !path.startsWith('package/') || /(^|\/)(\.sandpiper|\.pi|\.git|\.jj|\.\.)\//.test(path)),
  ).toEqual([]);
  expect(entries.filter((path) => /^package\/(devtools|extensions|packages\/resources|patches)\//.test(path))).toEqual(
    [],
  );
  execFileSync(
    'npm',
    ['install', tarball, '--offline', '--ignore-scripts', '--engine-strict', '--no-audit', '--no-fund'],
    {
      cwd: consumer,
      env,
      timeout: 60_000,
    },
  );

  for (const entry of entries.filter((path) => /^package\/dist\/.*\.(js|map)$/.test(path))) {
    expect(readFileSync(join(installed, entry.slice('package/'.length)), 'utf8')).not.toContain(repoRoot);
  }
  const mock = join(consumer, 'mock-provider.ts');
  writeFileSync(mock, readFileSync(new URL('./e2e/mock-provider.ts', import.meta.url)));
  const probe = join(consumer, 'runtime-probe.ts');
  const runtimePath = join(box.root, 'runtime.json');
  writeFileSync(
    probe,
    `import { writeFileSync } from 'node:fs';
import { getMarkdownTheme } from '@earendil-works/pi-coding-agent';
export default (pi) => pi.on('session_start', () => {
  getMarkdownTheme();
  writeFileSync(${JSON.stringify(runtimePath)}, JSON.stringify(process.versions.bun ?? null));
});
`,
  );
  const modes = new Map<string, number>();
  onTestFinished(() => {
    for (const [path, mode] of modes) chmodSync(path, mode);
  });
  makeReadOnly(consumer, modes);
  const installedPaths = readdirSync(consumer, { recursive: true }).sort();
  const version = `Sandpiper ${product.version}\nPi ${product.dependencies['@earendil-works/pi-coding-agent']}`;
  const bin = (name: string) => join(consumer, 'node_modules', '.bin', name);
  for (const name of ['sandpiper', 'sandpiper-system-prompt']) {
    expect(readFileSync(bin(name), 'utf8').split('\n')[0]).toBe('#!/usr/bin/env node');
  }

  for (const runtime of ['node', 'bun'] as const) {
    function run(name: string, ...args: string[]) {
      const [command, ...argv] = runtime === 'node' ? [bin(name), ...args] : [bun, bin(name), ...args];
      const result = runCli(box, command, argv);
      expect(result.status, `${runtime}, ${name}: ${result.stderr}`).toBe(0);
      return result.stdout.trimEnd();
    }

    expect(run('sandpiper', '--version')).toBe(version);
    expect(run('sandpiper', ...OFFLINE_SESSION_ARGS, ...mockProviderArgs(mock), '-e', probe, '-p', 'Reply.')).toBe(
      reply,
    );
    expect(JSON.parse(readFileSync(runtimePath, 'utf8'))).toEqual(runtime === 'node' ? null : expect.any(String));
    const diagnostic = JSON.parse(run('sandpiper-system-prompt', '--json', '--approve')) as Diagnostic;
    const templates = join(installed, 'packages', 'core', 'system-prompt');
    expect(diagnostic.editableSpans.map(({ path }) => path)).toContain(join(templates, 'identity.md'));
    for (const span of diagnostic.editableSpans) {
      expect(span.path.startsWith(`${templates}/`)).toBe(true);
      expect(diagnostic.prompt.slice(span.start, span.end)).toBe(
        readFileSync(span.path, 'utf8').slice(span.sourceStart, span.sourceEnd),
      );
    }
    expect(diagnostic.prompt).not.toContain(repoRoot);
  }
  expect(readdirSync(consumer, { recursive: true }).sort()).toEqual(installedPaths);
}, 150_000);
