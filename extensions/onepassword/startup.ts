import type { Host } from '../../packages/core/src/host.js';
import type { SandpiperSecretMask } from '../../packages/core/src/secret-channel.js';
import { errorMessage, isRecord } from '../../packages/core/src/utils.js';
import { createOnePasswordLoader, type LoadedOnePasswordEnvironment, type OnePasswordConfig } from './backend.js';
import { EMPTY_SNAPSHOT, type EnvironmentSnapshot, syncEnvironment } from './environment-sync.js';
import type { OnePasswordOutcome } from './onepassword-outcome.js';

type StartupFailure = Extract<OnePasswordOutcome, { kind: 'startup-failed' }>;

type StartupState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'configured'; readonly result: Promise<LoadedOnePasswordEnvironment> }
  | {
      readonly kind: 'failed';
      readonly result: Promise<LoadedOnePasswordEnvironment>;
      readonly outcome: StartupFailure;
      readonly reported: boolean;
    };

function parseConfig(value: unknown): OnePasswordConfig | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    typeof value.keychainService !== 'string' ||
    !value.keychainService.trim() ||
    typeof value.environmentId !== 'string' ||
    !value.environmentId.trim()
  ) {
    throw new Error('1Password configuration requires a nonempty keychainService and environmentId.');
  }
  return { keychainService: value.keychainService, environmentId: value.environmentId };
}

export const REFRESH_INTERVAL_MS = 5 * 60_000;

export type RefreshOutcome =
  | { readonly kind: 'skipped' }
  | { readonly kind: 'synced'; readonly changed: readonly SandpiperSecretMask[] }
  | Extract<OnePasswordOutcome, { kind: 'refresh-failed' }>;

interface OnePasswordStartupOptions extends Pick<Host, 'env' | 'now'> {
  readonly loadEnvironment: (config: OnePasswordConfig) => Promise<LoadedOnePasswordEnvironment>;
}

export class OnePasswordStartup {
  #state: StartupState = { kind: 'idle' };
  #snapshot: EnvironmentSnapshot = EMPTY_SNAPSHOT;
  #lastRead = 0;

  constructor(private readonly options: OnePasswordStartupOptions) {}

  get result(): Promise<LoadedOnePasswordEnvironment> | undefined {
    return this.#state.kind === 'idle' ? undefined : this.#state.result;
  }

  get startupFailure(): StartupFailure | undefined {
    return this.#state.kind === 'failed' ? this.#state.outcome : undefined;
  }

  takeStartupFailure(): StartupFailure | undefined {
    if (this.#state.kind !== 'failed' || this.#state.reported) return undefined;
    this.#state = { ...this.#state, reported: true };
    return this.#state.outcome;
  }

  async initialize(readConfigSection: () => unknown): Promise<void> {
    let result: Promise<LoadedOnePasswordEnvironment>;
    try {
      const config = parseConfig(readConfigSection());
      if (config === undefined) return;
      result = this.#export(config);
    } catch (error) {
      result = Promise.reject(error);
    }
    this.#state = { kind: 'configured', result };
    try {
      await result;
    } catch (error) {
      this.#state = {
        kind: 'failed',
        result,
        outcome: { domain: 'onepassword', kind: 'startup-failed', level: 'error', cause: errorMessage(error) },
        reported: false,
      };
    }
  }

  async #export(config: OnePasswordConfig): Promise<LoadedOnePasswordEnvironment> {
    const environment = await this.options.loadEnvironment(config);
    this.#snapshot = syncEnvironment(this.#snapshot, environment.variables, this.options.env).snapshot;
    this.#lastRead = this.options.now();
    return environment;
  }

  async refresh(): Promise<RefreshOutcome> {
    if (this.#state.kind !== 'configured' || this.options.now() - this.#lastRead < REFRESH_INTERVAL_MS) {
      return { kind: 'skipped' };
    }
    this.#lastRead = this.options.now();
    const environment = await this.#state.result;
    try {
      const { snapshot, changed } = syncEnvironment(
        this.#snapshot,
        await environment.readVariables(),
        this.options.env,
      );
      this.#snapshot = snapshot;
      return { kind: 'synced', changed };
    } catch (error) {
      return { domain: 'onepassword', kind: 'refresh-failed', level: 'warning', cause: errorMessage(error) };
    }
  }
}

export function createOnePasswordStartup(host: Pick<Host, 'env' | 'now' | 'run' | 'homeDir'>): OnePasswordStartup {
  return new OnePasswordStartup({ loadEnvironment: createOnePasswordLoader(host), env: host.env, now: host.now });
}
