import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createOnePasswordLoader, loadOnePasswordEnvironment } from './backend.js';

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
  vi.useRealTimers();
});

describe('1Password backend', () => {
  it.each([0, 1])(
    'looks up the key in an isolated environment and uses it only on success (exit %d)',
    async (exitCode) => {
      const fake = createTestHost({ homeDir: '/fixture/home', env: { SECRET: 'do not inherit' } });
      const args = [
        'find-generic-password',
        '-s',
        config.keychainService,
        '-w',
        '/fixture/home/Library/Keychains/login.keychain-db',
      ];
      const { createClient } = createFakeBackend();
      fake.command('/usr/bin/security', args, { exitCode, stdout: `${token}\n` });
      const load = createOnePasswordLoader(fake.host, createClient)(config);

      if (exitCode === 0) {
        await expect(load).resolves.toMatchObject({ variables });
        expect(createClient).toHaveBeenCalledExactlyOnceWith(token);
      } else {
        await expect(load).rejects.toBeInstanceOf(Error);
        expect(createClient).not.toHaveBeenCalled();
      }
      expect(fake.commands).toEqual([{ command: '/usr/bin/security', args, options: { env: {}, timeoutMs: 5_000 } }]);
    },
  );

  it('reads the selected Keychain item and passes the token directly to the client', async () => {
    const fake = createFakeBackend();
    const result = await loadOnePasswordEnvironment(config, fake);

    expect(fake.readToken).toHaveBeenCalledExactlyOnceWith('sandpiper-test');
    expect(fake.createClient).toHaveBeenCalledExactlyOnceWith(token);
    expect(fake.listSecrets).toHaveBeenCalledExactlyOnceWith('test-environment', true);
    expect(result.variables).toEqual(variables);
    await expect(result.resolveSecret('op://vault/item/password')).resolves.toBe('test-secret-value');
    expect(fake.resolve).toHaveBeenCalledExactlyOnceWith('op://vault/item/password');
  });

  it.each(['createClient', 'listSecrets'] as const)(
    'does not disclose the service account token after %s fails twice',
    async (step) => {
      vi.useFakeTimers();
      const fake = createFakeBackend();
      fake[step].mockRejectedValue(new Error(`invalid token ${token}: connection reset`));

      const loading = loadOnePasswordEnvironment(config, fake).catch((reason: unknown) => reason);
      await vi.runAllTimersAsync();
      const error = await loading;

      expect(fake[step]).toHaveBeenCalledTimes(2);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(token);
    },
  );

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

    const result = expect(loadOnePasswordEnvironment(config, fake)).rejects.toThrow(Error);
    await vi.runAllTimersAsync();
    await result;
    expect(fake.listSecrets).toHaveBeenCalledTimes(2);
  });
});
