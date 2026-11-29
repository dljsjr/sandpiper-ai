import {
  createEventBus,
  type ExtensionAPI,
  type ToolResultEvent,
  type ToolResultEventResult,
} from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { emitSecretMask, requestSecret } from '../../packages/core/src/secret-channel.js';
import type { LoadedOnePasswordEnvironment } from './backend.js';
import { registerSecretProvider } from './provider.js';

const reference = 'op://test-vault/test-item/password';

function setup(getStartup: () => Promise<LoadedOnePasswordEnvironment> | undefined) {
  const events = createEventBus();
  let maskToolResult: ((event: ToolResultEvent) => ToolResultEventResult | undefined) | undefined;
  const pi = {
    events,
    on: ((_event, handler) => {
      maskToolResult = handler as typeof maskToolResult;
    }) as ExtensionAPI['on'],
  } satisfies Pick<ExtensionAPI, 'events' | 'on'>;
  const reportError = vi.fn();
  registerSecretProvider(pi, getStartup, reportError);
  return {
    events,
    reportError,
    toolResult(text: string, extra: ToolResultEvent['content'] = []) {
      const event: ToolResultEvent = {
        type: 'tool_result',
        toolName: 'bash',
        toolCallId: 'test-call',
        input: {},
        content: [{ type: 'text', text }, ...extra],
        details: undefined,
        isError: false,
      };
      return maskToolResult?.(event);
    },
  };
}

const loaded: LoadedOnePasswordEnvironment = {
  variables: [],
  resolveSecret: async () => 'resolved-secret',
};

describe('1Password secret channels', () => {
  it('claims a request synchronously, waits for startup, and masks the resolved value', async () => {
    const pending = Promise.withResolvers<LoadedOnePasswordEnvironment>();
    const resolveSecret = vi.fn(loaded.resolveSecret);
    const { events, toolResult } = setup(() => pending.promise);

    const request = requestSecret(events, reference);
    if (!request.claimed) throw new Error('The request was not claimed synchronously');
    expect(resolveSecret).not.toHaveBeenCalled();
    pending.resolve({ ...loaded, resolveSecret });

    await expect(request.value).resolves.toBe('resolved-secret');
    expect(resolveSecret).toHaveBeenCalledExactlyOnceWith(reference);
    expect(toolResult('password: resolved-secret')?.content).toEqual([
      { type: 'text', text: 'password: [masked:password]' },
    ]);
  });

  it.each(['$FALLBACK_KEY', 'file:/tmp/fallback-key'])('leaves %s to the requester fallback', (reference) => {
    const resolveSecret = vi.fn(loaded.resolveSecret);
    const { events } = setup(() => Promise.resolve({ ...loaded, resolveSecret }));

    expect(requestSecret(events, reference)).toEqual({ claimed: false });
    expect(resolveSecret).not.toHaveBeenCalled();
  });

  it('does not claim when there is no configured or successful startup', () => {
    const { events } = setup(() => undefined);
    expect(requestSecret(events, reference)).toEqual({ claimed: false });
  });

  it('rejects a claimed request that was waiting for a startup that failed', async () => {
    const pending = Promise.withResolvers<LoadedOnePasswordEnvironment>();
    const { events, reportError } = setup(() => pending.promise);

    const request = requestSecret(events, reference);
    if (!request.claimed) throw new Error('The request was not claimed synchronously');
    pending.reject(new Error('Could not load 1Password Environment.'));

    await expect(request.value).rejects.toThrow('Could not load 1Password Environment.');
    expect(reportError).not.toHaveBeenCalled();
  });

  it('reports a secret resolution failure once and rejects without exposing the SDK error', async () => {
    const resolveSecret = vi.fn().mockRejectedValue(new Error('sensitive-SDK-error'));
    const { events, reportError } = setup(() => Promise.resolve({ ...loaded, resolveSecret }));

    const request = requestSecret(events, reference);
    if (!request.claimed) throw new Error('The request was not claimed synchronously');

    await expect(request.value).rejects.toThrow('Could not resolve a 1Password secret.');
    await expect(request.value).rejects.not.toThrow('sensitive-SDK-error');
    expect(reportError).toHaveBeenCalledExactlyOnceWith('Could not resolve a 1Password secret.');
  });

  it('masks exact text matches of at least 8 characters, longest first, without changing images', () => {
    const { events, toolResult } = setup(() => Promise.resolve(loaded));
    emitSecretMask(events, 'LONG', '0123456789');
    emitSecretMask(events, 'EXACT_EIGHT', '01234567');
    emitSecretMask(events, 'SHORT', 'abcdefg');
    emitSecretMask(events, 'LITERAL', 'token.*?');
    const image = { type: 'image', mimeType: 'image/png', data: '0123456789' } as const;

    expect(toolResult('0123456789 01234567 abcdefg token.*? 01234567', [image])?.content).toEqual([
      { type: 'text', text: '[masked:LONG] [masked:EXACT_EIGHT] abcdefg [masked:LITERAL] [masked:EXACT_EIGHT]' },
      image,
    ]);
    expect(toolResult('no secret here')).toBeUndefined();
  });
});
