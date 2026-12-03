import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import { renderIdentityOutcome } from './identity-outcome.js';
import { createReporter } from './reporter.js';

it('renders identity failures with the recovery action for each kind', () => {
  expect([
    renderIdentityOutcome({
      domain: 'identity',
      kind: 'flag-unreadable',
      level: 'error',
      recovery: 'reload-or-restart',
      flag: '/sandbox/identity.md',
      cause: { message: 'ELOOP: symbolic link loop', code: 'ELOOP' },
    }),
    renderIdentityOutcome({
      domain: 'identity',
      kind: 'saved-entry-invalid',
      level: 'error',
      recovery: 'restart-or-replace',
      entryId: 'bad',
    }),
  ]).toEqual([
    'Could not load the Sandpiper identity: ELOOP: symbolic link loop. Fix the identity file, then run /reload or restart.',
    'Could not load the Sandpiper identity: Invalid or unsupported sandpiper:identity session entry. Repair the session entry and restart, or start with a replacement --identity.',
  ]);
});

it('notifies the UI when present and writes to the output port otherwise', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const emitted: string[] = [];
  const reporter = createReporter((message) => {
    emitted.push(message);
  });
  const probe: InlineExtension = (pi) => {
    pi.on('session_start', (_event, ctx) =>
      reporter.report(ctx, {
        domain: 'identity',
        kind: 'saved-entry-invalid',
        level: 'error',
        recovery: 'restart-or-replace',
        entryId: 'bad',
      }),
    );
  };
  const model = createModelScript();
  const tui = await startProcess(box, model, { mode: 'tui', extensions: [probe] });
  onTestFinished(() => tui.dispose());

  expect(tui.ui).toMatchObject([{ kind: 'notify', level: 'error' }]);
  expect(emitted).toEqual([]);

  const headless = await startProcess(box, model, { extensions: [probe] });
  onTestFinished(() => headless.dispose());

  expect(headless.ui).toEqual([]);
  expect(emitted).toHaveLength(1);
});
