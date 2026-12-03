import { createEventBus } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import {
  emitSecretMask,
  isSandpiperSecretMask,
  isSandpiperSecretRequest,
  requestSecret,
  SANDPIPER_SECRET_MASK_CHANNEL,
  SANDPIPER_SECRET_REQUEST_CHANNEL,
} from './secret-channel.js';

describe('requestSecret', () => {
  it('reports an unclaimed request when no provider listens', () => {
    expect(requestSecret(createEventBus(), 'op://vault/item/field')).toEqual({ claimed: false });
  });

  it('reports an unclaimed request when a listener does not claim it', () => {
    const events = createEventBus();
    events.on(SANDPIPER_SECRET_REQUEST_CHANNEL, () => {});
    expect(requestSecret(events, 'op://vault/item/field').claimed).toBe(false);
  });

  it('resolves with the value of a provider that claims and answers later', async () => {
    const events = createEventBus();
    events.on(SANDPIPER_SECRET_REQUEST_CHANNEL, async (data) => {
      if (!isSandpiperSecretRequest(data)) return;
      data.claim();
      await Promise.resolve();
      data.resolve(`secret for ${data.reference}`);
    });
    const outcome = requestSecret(events, 'op://vault/item/field');
    expect(outcome.claimed).toBe(true);
    if (outcome.claimed) await expect(outcome.value).resolves.toBe('secret for op://vault/item/field');
  });

  it('rejects with the error of a provider that fails', async () => {
    const events = createEventBus();
    const failure = new Error('item not found');
    events.on(SANDPIPER_SECRET_REQUEST_CHANNEL, (data) => {
      if (!isSandpiperSecretRequest(data)) return;
      data.claim();
      data.reject(failure);
    });
    const outcome = requestSecret(events, 'op://vault/missing/field');
    expect(outcome.claimed).toBe(true);
    if (outcome.claimed) await expect(outcome.value).rejects.toBe(failure);
  });

  it('keeps the first answer when a provider answers twice', async () => {
    const events = createEventBus();
    events.on(SANDPIPER_SECRET_REQUEST_CHANNEL, (data) => {
      if (!isSandpiperSecretRequest(data)) return;
      data.claim();
      data.resolve('first');
      data.resolve('second');
      data.reject(new Error('late'));
    });
    const outcome = requestSecret(events, 'op://vault/item/field');
    if (outcome.claimed) await expect(outcome.value).resolves.toBe('first');
  });
});

describe('emitSecretMask', () => {
  it('delivers a mask payload that the guard accepts', () => {
    const events = createEventBus();
    const received: unknown[] = [];
    events.on(SANDPIPER_SECRET_MASK_CHANNEL, (data) => received.push(data));
    emitSecretMask(events, 'GH_TOKEN', 'ghs_example');
    expect(received).toEqual([{ name: 'GH_TOKEN', value: 'ghs_example' }]);
    expect(isSandpiperSecretMask(received[0])).toBe(true);
  });
});

describe('guards', () => {
  it('rejects malformed payloads', () => {
    expect(isSandpiperSecretRequest({ reference: '', claim() {}, resolve() {}, reject() {} })).toBe(false);
    expect(isSandpiperSecretRequest({ reference: 'op://v/i/f' })).toBe(false);
    expect(isSandpiperSecretMask({ name: 'X' })).toBe(false);
  });
});
