import { expect, it } from 'vitest';
import { renderTattlerOutcome, type TattlerOutcome } from './tattler-outcome.js';

it('renders the tattler outcomes', () => {
  const cases: readonly (readonly [TattlerOutcome, string])[] = [
    [
      { domain: 'tattler', kind: 'runtime-dir-unavailable', level: 'warning', cause: 'ENOTDIR' },
      "couldn't obtain usable runtime directory, Tattler will be unavailable for this agent session: ENOTDIR",
    ],
    [
      {
        domain: 'tattler',
        kind: 'unavailable',
        level: 'error',
        attempts: [{ socketPath: '/sandbox/a.sock', cause: 'EADDRINUSE' }],
      },
      "Couldn't create IPC server, Tattler will be unavailable for this agent session\nerror creating UDS IPC server at /sandbox/a.sock: EADDRINUSE",
    ],
    [
      { domain: 'tattler', kind: 'name-fallback', level: 'warning', name: 'Piper', fallback: 'session:abc' },
      'Tattler name "Piper" is in use or unusable; this session uses session:abc',
    ],
    [
      { domain: 'tattler', kind: 'endpoint-restore-failed', level: 'warning', cause: 'EACCES' },
      'Tattler could not restore its endpoint: EACCES',
    ],
    [
      { domain: 'tattler', kind: 'dispatch-failed', level: 'error', messageId: 'm', cause: 'delivery failed' },
      'Tattler socket error while dispatching message: delivery failed',
    ],
    [
      { domain: 'tattler', kind: 'dispatch-report-failed', level: 'error' },
      'Tattler could not dispatch the message or report the failure to the receiving session.',
    ],
    [
      {
        domain: 'tattler',
        kind: 'identity-file-skipped',
        level: 'warning',
        path: '/sandbox/piper.id',
        cause: 'invalid JSON',
      },
      'error processing identity file /sandbox/piper.id (skipping file): invalid JSON',
    ],
    [{ domain: 'tattler', kind: 'empty-message', level: 'error' }, 'Message is empty'],
    [
      { domain: 'tattler', kind: 'message-too-large', level: 'error', bytes: 10, limit: 5 },
      'Message length 10 bytes > 5 bytes (maximum allowed message size)',
    ],
    [
      { domain: 'tattler', kind: 'frame-too-large', level: 'error', bytes: 100, limit: 50 },
      'Message frame 100 bytes > 50 bytes once encoded; quotes, backslashes, and line breaks count double. Shorten the message.',
    ],
    [
      { domain: 'tattler', kind: 'peer-unavailable', level: 'error', peerId: 'Piper' },
      'No live peer with id Piper to receive message',
    ],
    [
      { domain: 'tattler', kind: 'send-failed', level: 'error', messageId: 'm', cause: 'Error: timeout' },
      'Error sending message m: Error: timeout',
    ],
  ];
  for (const [outcome, expected] of cases) expect(renderTattlerOutcome(outcome)).toBe(expected);
});
