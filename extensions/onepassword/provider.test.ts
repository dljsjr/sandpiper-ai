import { Type } from 'typebox';
import { expect, it, vi } from 'vitest';
import { createModelScript } from '../../devtools/testing/session-harness.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { emitSecretMask, requestSecret, type SecretEventBus } from '../../packages/core/src/secret-channel.js';
import type { LoadedOnePasswordEnvironment } from './backend.js';
import { registerSecretProvider } from './provider.js';

const reference = 'op://test-vault/test-item/password';
const loaded: LoadedOnePasswordEnvironment = {
  variables: [],
  readVariables: async () => [],
  resolveSecret: async () => 'resolved-secret',
};
const image = { type: 'image', mimeType: 'image/png', data: '0123456789' } as const;

async function setup(getStartup: () => Promise<LoadedOnePasswordEnvironment> | undefined) {
  let bus: SecretEventBus | undefined;
  const model = createModelScript();
  const box = await testSandbox();
  const proc = await testSession(box, model, {
    tools: ['fixture'],
    extensions: [
      (pi) => {
        bus = pi.events;
        registerSecretProvider(pi, getStartup);
        pi.registerTool({
          name: 'fixture',
          label: 'Fixture',
          description: 'Echo a fixture value.',
          parameters: Type.Object({ text: Type.String() }),
          async execute(_id, { text }) {
            return { content: [{ type: 'text', text }, image], details: {} };
          },
        });
      },
    ],
  });
  if (!bus) throw new Error('Missing session event bus');
  return {
    bus,
    async result(text: string) {
      model.enqueue({ toolCall: 'fixture', arguments: { text } }, { text: 'done' });
      await proc.prompt('fixture');
      return proc.toolResults().at(-1)?.result.content;
    },
  };
}

it('claims a request synchronously and waits for startup before resolving it', async () => {
  const pending = Promise.withResolvers<LoadedOnePasswordEnvironment>();
  const resolveSecret = vi.fn(loaded.resolveSecret);
  const { bus } = await setup(() => pending.promise);
  const request = requestSecret(bus, reference);
  if (!request.claimed) throw new Error('Expected a claimed request');
  expect(resolveSecret).not.toHaveBeenCalled();
  pending.resolve({ ...loaded, resolveSecret });
  await expect(request.value).resolves.toBe('resolved-secret');
  expect(resolveSecret).toHaveBeenCalledExactlyOnceWith(reference);
});

it.each(['$FALLBACK_KEY', 'file:/unused'])('leaves %s to the requester fallback', async (fallback) => {
  const resolveSecret = vi.fn(loaded.resolveSecret);
  const { bus } = await setup(() => Promise.resolve({ ...loaded, resolveSecret }));
  expect(requestSecret(bus, fallback)).toEqual({ claimed: false });
  expect(resolveSecret).not.toHaveBeenCalled();
});

it('does not claim when 1Password is not configured', async () => {
  const { bus } = await setup(() => undefined);
  expect(requestSecret(bus, reference)).toEqual({ claimed: false });
});

it('rejects a claimed request waiting on a failed startup', async () => {
  const pending = Promise.withResolvers<LoadedOnePasswordEnvironment>();
  const { bus } = await setup(() => pending.promise);
  const request = requestSecret(bus, reference);
  if (!request.claimed) throw new Error('Expected a claimed request');
  const failure = new Error('fixture startup failure');
  pending.reject(failure);
  await expect(request.value).rejects.toBe(failure);
});

it('does not propagate the SDK error object into a rejected request', async () => {
  const failure = new Error('sensitive SDK error');
  const resolveSecret = vi.fn().mockRejectedValue(failure);
  const { bus } = await setup(() => Promise.resolve({ ...loaded, resolveSecret }));
  const request = requestSecret(bus, reference);
  if (!request.claimed) throw new Error('Expected a claimed request');
  await expect(request.value).rejects.toBeInstanceOf(Error);
  await expect(request.value).rejects.not.toBe(failure);
});

it('renders literal text masks of at least eight characters, longest first, without changing images', async () => {
  const { bus, result } = await setup(() => Promise.resolve(loaded));
  const resolved = requestSecret(bus, reference);
  if (!resolved.claimed) throw new Error('Expected a claimed request');
  await resolved.value;
  emitSecretMask(bus, 'LONG', '0123456789');
  emitSecretMask(bus, 'EIGHT', '01234567');
  emitSecretMask(bus, 'SHORT', 'abcdefg');
  emitSecretMask(bus, 'LITERAL', 'token.*?');

  expect(await result('0123456789 01234567 abcdefg token.*? resolved-secret')).toEqual([
    { type: 'text', text: '[masked:LONG] [masked:EIGHT] abcdefg [masked:LITERAL] [masked:password]' },
    image,
  ]);
  expect(await result('no secret here')).toEqual([{ type: 'text', text: 'no secret here' }, image]);
});
