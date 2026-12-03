import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const biome = join(repositoryRoot, 'node_modules', '.bin', 'biome');

interface BiomeReport {
  readonly diagnostics: ReadonlyArray<{
    readonly category: string;
    readonly location: { readonly path: string; readonly start: { readonly line: number } };
  }>;
}

let workspace: string;

beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), 'sandpiper-lint-gate-'));
  cpSync(join(repositoryRoot, 'biome.json'), join(workspace, 'biome.json'));
  cpSync(join(repositoryRoot, 'devtools', 'lint'), join(workspace, 'devtools', 'lint'), { recursive: true });
});

afterAll(() => rmSync(workspace, { recursive: true, force: true }));

function findings(path: string, lines: readonly string[]): string[] {
  mkdirSync(dirname(join(workspace, path)), { recursive: true });
  writeFileSync(join(workspace, path), `${lines.join('\n')}\n`);
  const result = spawnSync(biome, ['lint', '--reporter=json', '--max-diagnostics=none', path], {
    cwd: workspace,
    encoding: 'utf8',
  });
  const report = JSON.parse(result.stdout) as BiomeReport;
  return report.diagnostics.map((diagnostic) => `${diagnostic.location.start.line}:${diagnostic.category}`).sort();
}

const testProbe = [
  "import { execFileSync } from 'node:child_process';",
  "import { env } from 'node:process';",
  "import { expect, it, vi } from 'vitest';",
  "vi.mock('./dependency.js');",
  "it('probe', () => {",
  '  expect(execFileSync("true").stdout).toBe(process.env.PROBE);',
  "  vi.spyOn(console, 'error');",
  "  Bun.spawn(['true']);",
  '  expect(globalThis.process.env).toBe(env);',
  '});',
];

describe('lint gate', () => {
  it('rejects processes, module replacement, and output assertions in unit tests', () => {
    expect(findings('extensions/probe/probe.test.ts', testProbe)).toEqual([
      '1:lint/style/noRestrictedImports',
      '2:lint/style/noRestrictedImports',
      '4:plugin',
      '6:lint/style/noRestrictedGlobals',
      '6:plugin',
      '7:plugin',
      '8:lint/style/noRestrictedGlobals',
      '9:plugin',
    ]);
  });

  it('allows processes and output in contract tests, and still rejects module replacement', () => {
    expect(findings('extensions/probe/probe.contract.test.ts', testProbe)).toEqual(['4:plugin', '7:plugin']);
  });

  it('rejects the global process, Bun, the console, and direct OS access in production code', () => {
    expect(
      findings('extensions/probe/probe.ts', [
        "import { spawn } from 'node:child_process';",
        "import { homedir } from 'node:os';",
        "import * as os from 'node:os';",
        "import { env } from 'node:process';",
        "import { getAgentDir } from '@earendil-works/pi-coding-agent';",
        'export const pid = process.pid;',
        'export function report(): void {',
        '  console.error(homedir(), os.tmpdir(), env, getAgentDir(), spawn, globalThis.process.pid, Bun.version);',
        '}',
      ]),
    ).toEqual([
      '1:lint/style/noRestrictedImports',
      '2:lint/style/noRestrictedImports',
      '3:lint/style/noRestrictedImports',
      '4:lint/style/noRestrictedImports',
      '5:lint/style/noRestrictedImports',
      '6:lint/style/noRestrictedGlobals',
      '8:lint/style/noRestrictedGlobals',
      '8:plugin',
      '8:plugin',
    ]);
  });

  it('lets the Host adapter access the process and OS, but not Bun or Pi paths', () => {
    expect(
      findings('packages/core/src/node-host.ts', [
        "import { spawn } from 'node:child_process';",
        "import { tmpdir } from 'node:os';",
        "import { getAgentDir } from '@earendil-works/pi-coding-agent';",
        'export const host = { spawn, tmpdir, pid: process.pid, home: getAgentDir(), version: Bun.version };',
      ]),
    ).toEqual(['3:lint/style/noRestrictedImports', '4:lint/style/noRestrictedGlobals']);
  });

  it('accepts a local variable named process and the os constants in production code', () => {
    expect(
      findings('extensions/probe/shadowed.ts', [
        "import { constants } from 'node:os';",
        'export function pidOf(process: { readonly pid: number }): number {',
        '  return process.pid + constants.signals.SIGTERM;',
        '}',
      ]),
    ).toEqual([]);
  });
});
