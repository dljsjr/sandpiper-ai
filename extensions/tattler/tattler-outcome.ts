export type TattlerOutcome = { readonly domain: 'tattler' } & (
  | { readonly kind: 'runtime-dir-unavailable'; readonly level: 'warning'; readonly cause: string }
  | {
      readonly kind: 'unavailable';
      readonly level: 'error';
      readonly attempts: readonly { readonly socketPath: string; readonly cause: string }[];
    }
  | {
      readonly kind: 'name-fallback';
      readonly level: 'warning';
      readonly name: string;
      readonly fallback: string;
    }
  | { readonly kind: 'endpoint-restore-failed'; readonly level: 'warning'; readonly cause: string }
  | { readonly kind: 'dispatch-failed'; readonly level: 'error'; readonly messageId: string; readonly cause: string }
  | { readonly kind: 'dispatch-report-failed'; readonly level: 'error' }
  | {
      readonly kind: 'identity-file-skipped';
      readonly level: 'warning';
      readonly path: string;
      readonly cause: string;
    }
  | { readonly kind: 'empty-message'; readonly level: 'error' }
  | {
      readonly kind: 'message-too-large' | 'frame-too-large';
      readonly level: 'error';
      readonly bytes: number;
      readonly limit: number;
    }
  | { readonly kind: 'peer-unavailable'; readonly level: 'error'; readonly peerId: string }
  | { readonly kind: 'send-failed'; readonly level: 'error'; readonly messageId: string; readonly cause: string }
);

export type TattlerRuntimeDirWarning = Extract<TattlerOutcome, { kind: 'runtime-dir-unavailable' }>;

export function renderTattlerOutcome(outcome: TattlerOutcome): string {
  switch (outcome.kind) {
    case 'runtime-dir-unavailable':
      return `couldn't obtain usable runtime directory, Tattler will be unavailable for this agent session: ${outcome.cause}`;
    case 'unavailable':
      return [
        "Couldn't create IPC server, Tattler will be unavailable for this agent session",
        ...outcome.attempts.map(({ socketPath, cause }) => `error creating UDS IPC server at ${socketPath}: ${cause}`),
      ].join('\n');
    case 'name-fallback':
      return `Tattler name "${outcome.name}" is in use or unusable; this session uses ${outcome.fallback}`;
    case 'endpoint-restore-failed':
      return `Tattler could not restore its endpoint: ${outcome.cause}`;
    case 'dispatch-failed':
      return `Tattler socket error while dispatching message: ${outcome.cause}`;
    case 'dispatch-report-failed':
      return 'Tattler could not dispatch the message or report the failure to the receiving session.';
    case 'identity-file-skipped':
      return `error processing identity file ${outcome.path} (skipping file): ${outcome.cause}`;
    case 'empty-message':
      return 'Message is empty';
    case 'message-too-large':
      return `Message length ${outcome.bytes} bytes > ${outcome.limit} bytes (maximum allowed message size)`;
    case 'frame-too-large':
      return `Message frame ${outcome.bytes} bytes > ${outcome.limit} bytes once encoded; quotes, backslashes, and line breaks count double. Shorten the message.`;
    case 'peer-unavailable':
      return `No live peer with id ${outcome.peerId} to receive message`;
    case 'send-failed':
      return `Error sending message ${outcome.messageId}: ${outcome.cause}`;
  }
}
