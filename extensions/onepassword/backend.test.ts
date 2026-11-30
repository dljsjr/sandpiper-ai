import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOnePasswordEnvironment } from './backend.js';

const config = { keychainService: 'sandpiper-test', environmentId: 'test-environment' };
const token = 'test-service-account-token';
const variables = [{ name: 'TEST_KEY', value: 'test-environment-value', concealed: true }];

function createFakeBackend() {
  const readToken = vi.fn(async (_service: string) => token);
  const listSecrets = vi.fn(async (_id: string, _reveal: boolean) => variables);
  const resolve = vi.fn(async (_reference: string) => 'test-secret-value');
  const createClient = vi.fn(async (_token: string) => ({
    environments: { listSecrets },
    secrets: { resolve },
  }));
  return { createClient, readToken, listSecrets, resolve };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('1Password backend', () => {
  it('reads the selected Keychain item and passes the token directly to the client', async () => {
    vi.stubEnv('OP_SERVICE_ACCOUNT_TOKEN', undefined);
    const fake = createFakeBackend();
    const result = await loadOnePasswordEnvironment(config, fake);

    expect(fake.readToken).toHaveBeenCalledExactlyOnceWith('sandpiper-test');
    expect(fake.createClient).toHaveBeenCalledExactlyOnceWith(token);
    expect(fake.listSecrets).toHaveBeenCalledExactlyOnceWith('test-environment', true);
    expect(result.variables).toEqual(variables);
    expect(process.env.OP_SERVICE_ACCOUNT_TOKEN).toBeUndefined();
    await expect(result.resolveSecret('op://vault/item/password')).resolves.toBe('test-secret-value');
    expect(fake.resolve).toHaveBeenCalledExactlyOnceWith('op://vault/item/password');
  });

  it.each([
    { step: 'createClient', summary: /authenticate the 1Password service account\. .*connection reset/ },
    { step: 'listSecrets', summary: /load the 1Password Environment\. .*connection reset/ },
  ] as const)('reports why $step failed twice without the service account token', async ({ step, summary }) => {
    vi.useFakeTimers();
    const fake = createFakeBackend();
    fake[step].mockRejectedValue(new Error(`invalid token ${token}: connection reset`));

    const loading = loadOnePasswordEnvironment(config, fake).catch((reason: unknown) => reason);
    await vi.runAllTimersAsync();
    const error = await loading;

    expect(fake[step]).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(summary);
    expect(String(error)).not.toContain(token);
  });

  it.each(['createClient', 'listSecrets'] as const)('retries once when %s fails', async (step) => {
    vi.useFakeTimers();
    const fake = createFakeBackend();
    fake[step].mockRejectedValueOnce(new Error('connection reset'));

    const loading = loadOnePasswordEnvironment(config, fake);
    await vi.runAllTimersAsync();

    await expect(loading).resolves.toMatchObject({ variables });
    expect(fake.createClient).toHaveBeenCalledTimes(2);
    expect(fake.listSecrets).toHaveBeenCalledTimes(step === 'createClient' ? 1 : 2);
  });

  it('reads the Environment again with the client it already authenticated', async () => {
    const fake = createFakeBackend();
    const loaded = await loadOnePasswordEnvironment(config, fake);
    const updated = [{ name: 'TEST_KEY', value: 'rotated-value', concealed: true }];
    fake.listSecrets.mockResolvedValue(updated);

    await expect(loaded.readVariables()).resolves.toEqual(updated);
    expect(fake.createClient).toHaveBeenCalledOnce();
    expect(fake.listSecrets).toHaveBeenLastCalledWith('test-environment', true);
  });

  it('stops waiting if the Environment request never returns, even on retry', async () => {
    vi.useFakeTimers();
    const fake = createFakeBackend();
    fake.listSecrets.mockImplementation(() => new Promise(() => {}));

    const result = expect(loadOnePasswordEnvironment(config, fake)).rejects.toThrow(/Environment.*timed out/i);
    await vi.runAllTimersAsync();
    await result;
    expect(fake.listSecrets).toHaveBeenCalledTimes(2);
  });
});
