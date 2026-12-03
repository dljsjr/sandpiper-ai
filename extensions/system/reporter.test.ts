import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import { createReporter } from './reporter.js';

it.each(['tui', 'rpc', 'print'] as const)('routes outcomes from different domains in %s mode', async (mode) => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const write = vi.fn<(message: string) => void>();
  const reporter = createReporter(write);
  const probe: InlineExtension = {
    name: 'reporter-probe',
    factory(pi) {
      pi.on('session_start', (_event, ctx) => {
        reporter.report(ctx, {
          domain: 'identity',
          kind: 'saved-entry-invalid',
          level: 'error',
          recovery: 'restart-or-replace',
          entryId: 'bad',
        });
        reporter.report(ctx, { domain: 'github', kind: 'token-refresh-failed', level: 'warning' });
      });
    },
  };
  const proc = await startProcess(box, createModelScript(), { mode, extensions: [probe] });
  onTestFinished(() => proc.dispose());
  if (mode === 'print') {
    expect(proc.ui).toEqual([]);
    expect(write.mock.calls.map(([message]) => typeof message)).toEqual(['string', 'string']);
  } else {
    expect(proc.ui).toEqual([
      { kind: 'notify', level: 'error', message: expect.any(String) },
      { kind: 'notify', level: 'warning', message: expect.any(String) },
    ]);
    expect(write).not.toHaveBeenCalled();
  }
});
