import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOnePasswordEnvironment } from './backend.js';

const config = { keychainService: 'sandpiper-test', environmentId: 'test-environment' };
const token = 'test-service-account-token';
const variables = [{ name: 'TEST_KEY', value: 'test-environment-value', masked: true }];

function createFakeBackend() {
  const readToken = vi.fn(async (_service: string) => token);
  const getVariables = vi.fn(async (_id: string) => ({ variables }));
  const resolve = vi.fn(async (_reference: string) => 'test-secret-value');
  const createClient = vi.fn(async (_token: string) => ({
    environments: { getVariables },
    secrets: { resolve },
  }));
  return { createClient, readToken, getVariables, resolve };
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
    expect(fake.getVariables).toHaveBeenCalledExactlyOnceWith('test-environment');
    expect(result.variables).toEqual(variables);
    expect(process.env.OP_SERVICE_ACCOUNT_TOKEN).toBeUndefined();
    await expect(result.resolveSecret('op://vault/item/password')).resolves.toBe('test-secret-value');
    expect(fake.resolve).toHaveBeenCalledExactlyOnceWith('op://vault/item/password');
  });

  it('does not propagate raw errors that could include sensitive data', async () => {
    const fake = createFakeBackend();
    fake.createClient.mockRejectedValue(new Error(token));

    await expect(loadOnePasswordEnvironment(config, fake)).rejects.toThrow(/authenticate.*service account/i);
    await expect(loadOnePasswordEnvironment(config, fake)).rejects.not.toThrow(token);
    expect(fake.getVariables).not.toHaveBeenCalled();
  });

  it('stops waiting if the Environment request never returns', async () => {
    vi.useFakeTimers();
    const fake = createFakeBackend();
    fake.getVariables.mockImplementation(() => new Promise(() => {}));

    const result = expect(loadOnePasswordEnvironment(config, fake)).rejects.toThrow(/Environment.*timed out/i);
    await vi.runAllTimersAsync();
    await result;
    expect(fake.getVariables).toHaveBeenCalledOnce();
  });
});
