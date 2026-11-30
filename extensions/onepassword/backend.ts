import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Client } from '@1password/sdk';
import { version } from '../../package.json';
import type { SandpiperSecretMask } from '../../packages/core/src/secret-channel.js';
import { errorMessage, withTimeout } from '../../packages/core/src/utils.js';

const keychainTimeoutMs = 5_000;
const sdkTimeoutMs = 10_000;
const retryDelayMs = 1_000;
const execute = promisify(execFile);

export interface OnePasswordConfig {
  readonly keychainService: string;
  readonly environmentId: string;
}

interface OnePasswordDependencies {
  readonly readToken: (service: string) => Promise<string>;
  readonly createClient: (token: string) => Promise<{
    readonly environments: Pick<Client['environments'], 'getVariables'>;
    readonly secrets: Pick<Client['secrets'], 'resolve'>;
  }>;
}

export interface LoadedOnePasswordEnvironment {
  readonly variables: readonly SandpiperSecretMask[];
  readonly readVariables: () => Promise<readonly SandpiperSecretMask[]>;
  readonly resolveSecret: (reference: string) => Promise<string>;
}

const defaultDependencies: OnePasswordDependencies = {
  async readToken(service) {
    const keychain = join(homedir(), 'Library', 'Keychains', 'login.keychain-db');
    const { stdout } = await execute('/usr/bin/security', ['find-generic-password', '-s', service, '-w', keychain], {
      encoding: 'utf8',
      env: {},
      timeout: keychainTimeoutMs,
    });
    return stdout.trim();
  },
  async createClient(token) {
    const { createClient } = await import('@1password/sdk');
    return createClient({ auth: token, integrationName: 'Sandpiper', integrationVersion: version });
  },
};

async function withoutSensitiveError<T>(operation: () => Promise<T>, message: string): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new Error(message);
  }
}

async function withRedactedCause<T>(operation: () => Promise<T>, message: string, token: string): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new Error(`${message} ${errorMessage(error).replaceAll(token, '[masked]')}`);
  }
}

async function connect(config: OnePasswordConfig, token: string, dependencies: OnePasswordDependencies) {
  const client = await withTimeout(
    withRedactedCause(
      () => dependencies.createClient(token),
      'Could not authenticate the 1Password service account.',
      token,
    ),
    sdkTimeoutMs,
    '1Password service account authentication timed out.',
  );
  const readVariables = async () => {
    const { variables } = await withTimeout(
      withRedactedCause(
        () => client.environments.getVariables(config.environmentId),
        'Could not load the 1Password Environment. Check its ID and the service account permissions.',
        token,
      ),
      sdkTimeoutMs,
      'The 1Password Environment request timed out.',
    );
    return variables;
  };
  return { client, readVariables, variables: await readVariables() };
}

export async function loadOnePasswordEnvironment(
  config: OnePasswordConfig,
  dependencies: OnePasswordDependencies = defaultDependencies,
): Promise<LoadedOnePasswordEnvironment> {
  const token = await withoutSensitiveError(
    () => dependencies.readToken(config.keychainService),
    'Could not read the 1Password service account token. Check the Keychain service and unlock the login Keychain.',
  );
  if (!token) throw new Error('The 1Password service account token in the login Keychain is empty.');
  const { client, readVariables, variables } = await connect(config, token, dependencies).catch(async () => {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    return connect(config, token, dependencies);
  });
  return {
    variables,
    readVariables,
    resolveSecret: (reference) =>
      withTimeout(client.secrets.resolve(reference), sdkTimeoutMs, 'The 1Password secret request timed out.'),
  };
}
