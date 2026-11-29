import { isRecord } from './utils.js';

export const SANDPIPER_SECRET_REQUEST_CHANNEL = 'sandpiper:secret-request';
export const SANDPIPER_SECRET_MASK_CHANNEL = 'sandpiper:secret-mask';

/** Pi's `pi.events`, reduced to what the secret channels use. */
export interface SecretEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

/**
 * Sent on {@link SANDPIPER_SECRET_REQUEST_CHANNEL}. A provider calls `claim()` before its first `await`:
 * Pi's event bus runs handlers synchronously, so the requester knows when `emit()` returns whether any
 * provider will answer.
 */
export interface SandpiperSecretRequest {
  /** A 1Password secret reference, `op://<vault>/<item>/<field>`. */
  readonly reference: string;
  claim(): void;
  resolve(value: string): void;
  reject(error: Error): void;
}

/** Sent on {@link SANDPIPER_SECRET_MASK_CHANNEL}: a secret value that tool output must not show. */
export interface SandpiperSecretMask {
  readonly name: string;
  readonly value: string;
}

export function isSandpiperSecretRequest(value: unknown): value is SandpiperSecretRequest {
  return (
    isRecord(value) &&
    typeof value.reference === 'string' &&
    value.reference.length > 0 &&
    typeof value.claim === 'function' &&
    typeof value.resolve === 'function' &&
    typeof value.reject === 'function'
  );
}

export function isSandpiperSecretMask(value: unknown): value is SandpiperSecretMask {
  return isRecord(value) && typeof value.name === 'string' && typeof value.value === 'string';
}

export type SecretRequestOutcome =
  | { readonly claimed: true; readonly value: Promise<string> }
  | { readonly claimed: false };

/**
 * Asks the providers on the bus for one secret. `claimed: false` means that no provider is loaded or
 * configured, and the caller uses its own fallback. Only the first answer counts.
 */
export function requestSecret(events: SecretEventBus, reference: string): SecretRequestOutcome {
  let claimed = false;
  let settled = false;
  let resolveValue: (value: string) => void = () => {};
  let rejectValue: (error: Error) => void = () => {};
  const value = new Promise<string>((resolve, reject) => {
    resolveValue = resolve;
    rejectValue = reject;
  });
  const request: SandpiperSecretRequest = {
    reference,
    claim: () => {
      claimed = true;
    },
    resolve: (secret) => {
      if (settled) return;
      settled = true;
      resolveValue(secret);
    },
    reject: (error) => {
      if (settled) return;
      settled = true;
      rejectValue(error);
    },
  };
  events.emit(SANDPIPER_SECRET_REQUEST_CHANNEL, request);
  if (!claimed) {
    value.catch(() => {});
    return { claimed: false };
  }
  return { claimed: true, value };
}

export function emitSecretMask(events: SecretEventBus, name: string, value: string): void {
  const mask: SandpiperSecretMask = { name, value };
  events.emit(SANDPIPER_SECRET_MASK_CHANNEL, mask);
}
