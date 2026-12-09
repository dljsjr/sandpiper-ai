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

const extensionStubProbe = [
  "import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';",
  'export const direct = { on() {} } as ExtensionAPI;',
  'export const double = { on() {} } as unknown as ExtensionAPI;',
  'export const angle = <ExtensionAPI>{ on() {} };',
  'export const union = { on() {} } as ExtensionAPI | undefined;',
  'export const partial = { on() {} } as Partial<ExtensionAPI>;',
  "export const pick = { on() {} } as Pick<ExtensionAPI, 'on' | 'registerTool'>;",
  "export const method = (() => {}) as ExtensionAPI['on'];",
  "export type On = ExtensionAPI['on'];",
];
const extensionStubFindings = ['2:plugin', '3:plugin', '4:plugin', '5:plugin', '6:plugin', '7:plugin', '8:plugin'];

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

  it('rejects ExtensionAPI casts in unit tests', () => {
    expect(findings('extensions/probe/extension-api.test.ts', extensionStubProbe)).toEqual(extensionStubFindings);
  });

  it('also rejects ExtensionAPI casts in test helpers', () => {
    expect(findings('extensions/probe/test-helpers.ts', extensionStubProbe)).toEqual(extensionStubFindings);
  });

  it('scopes the ExtensionAPI rule away from production files', () => {
    expect(findings('extensions/probe/extension-api.ts', extensionStubProbe)).toEqual([]);
  });

  it('honors the legacy ExtensionAPI stub allowlist', () => {
    expect(findings('extensions/chorus.test.ts', extensionStubProbe)).toEqual([]);
  });

  it('allows processes and output in contract tests, and still rejects module replacement', () => {
    expect(findings('extensions/probe/probe.contract.test.ts', testProbe)).toEqual(['4:plugin', '7:plugin']);
  });

  it('applies end-to-end lint rules to terminal tests', () => {
    const allowedFindings = ['4:plugin', '7:plugin'];
    expect(findings('devtools/probe.e2e.test.ts', testProbe)).toEqual(allowedFindings);
    expect(findings('devtools/probe.pty.test.ts', testProbe)).toEqual(allowedFindings);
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

  it('rejects a JSDOM without a virtual console in production code', () => {
    expect(
      findings('extensions/probe/dom.ts', [
        "import { JSDOM, VirtualConsole } from 'jsdom';",
        "export const bare = new JSDOM('<p></p>');",
        "export const withOptions = new JSDOM('<p></p>', { url: 'https://example.com/' });",
        "export const quiet = new JSDOM('<p></p>', { virtualConsole: new VirtualConsole() });",
      ]),
    ).toEqual(['2:plugin', '3:plugin']);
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
