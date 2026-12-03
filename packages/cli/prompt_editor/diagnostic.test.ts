import { describe, expect, it } from 'vitest';
import { createTestHost } from '../../../devtools/testing/test-host.js';
import { PromptDiagnosticError, parseDiagnosticOutput, runPromptDiagnostic } from './diagnostic.js';

describe('runPromptDiagnostic', () => {
  const command = {
    program: 'runtime',
    args: ['diagnostic', '--json', 'last-argument'],
    cwd: '/project',
    env: { EDITOR_PROBE: 'ready' },
  };

  it('runs in the given directory and environment and reads sources and warnings', async () => {
    const fake = createTestHost();
    const sources = { identity: '/project/identity.md', contextFiles: ['/project/AGENTS.md'], appendSystemPrompts: [] };
    fake.command(command.program, command.args, {
      stdout: JSON.stringify({ prompt: 'fixture prompt', warnings: ['diagnostic warning'], sources }),
      stderr: 'runner warning\nWarning: diagnostic warning\n',
    });

    expect(await runPromptDiagnostic(command, fake.host)).toEqual({
      prompt: 'fixture prompt',
      warnings: ['diagnostic warning', 'runner warning'],
      sources,
      editableSpans: [],
    });
    expect(fake.commands).toEqual([
      {
        command: command.program,
        args: command.args,
        options: { cwd: command.cwd, env: command.env, maxBuffer: Number.POSITIVE_INFINITY },
      },
    ]);
  });

  it('does not parse a successful-looking result when the diagnostic failed', async () => {
    const fake = createTestHost();
    fake.command(command.program, command.args, {
      exitCode: 3,
      stdout: JSON.stringify({ prompt: 'old value', sources: {} }),
    });
    await expect(runPromptDiagnostic(command, fake.host)).rejects.toBeInstanceOf(PromptDiagnosticError);
  });

  it('reports a command that did not start as a diagnostic failure', async () => {
    const fake = createTestHost();
    fake.command(command.program, command.args, () => {
      throw new Error('echo fixture start failure');
    });
    await expect(runPromptDiagnostic(command, fake.host)).rejects.toBeInstanceOf(PromptDiagnosticError);
  });
});

describe('parseDiagnosticOutput', () => {
  it('reads editable spans, ignores a codec field, and drops malformed ones', () => {
    const span = { start: 1, end: 5, path: '/tmp/a.md', sourceStart: 0, sourceEnd: 4 };
    const stdout = JSON.stringify({
      prompt: 'xabcd',
      warnings: [],
      sources: { appendSystemPrompts: [], contextFiles: [] },
      editableSpans: [span, { ...span, codec: 'direct' }, { ...span, start: -1 }, { ...span, sourceEnd: '4' }],
    });

    expect(parseDiagnosticOutput(stdout, '').editableSpans).toEqual([span, span]);
  });

  it('rejects output without a prompt', () => {
    expect(() => parseDiagnosticOutput(JSON.stringify({ sources: {} }), '')).toThrow(PromptDiagnosticError);
    expect(() => parseDiagnosticOutput('not json', '')).toThrow(PromptDiagnosticError);
  });
});
