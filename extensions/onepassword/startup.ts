import {
  ONEPASSWORD_EXPORTS_ENV,
  SECRET_EXPORT_MARKER_ALIASES,
  SECRET_EXPORT_MARKERS,
} from '../../packages/core/src/secret-exports.js';
import { errorMessage, isRecord } from '../../packages/core/src/utils.js';
import { type LoadedOnePasswordEnvironment, loadOnePasswordEnvironment, type OnePasswordConfig } from './backend.js';

const reservedNames = new Set<string>([...SECRET_EXPORT_MARKERS, ...SECRET_EXPORT_MARKER_ALIASES]);

type StartupState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'configured'; readonly result: Promise<LoadedOnePasswordEnvironment> }
  | {
      readonly kind: 'failed';
      readonly result: Promise<LoadedOnePasswordEnvironment>;
      readonly message: string;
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

export class OnePasswordStartup {
  #state: StartupState = { kind: 'idle' };

  constructor(private readonly loadEnvironment: typeof loadOnePasswordEnvironment = loadOnePasswordEnvironment) {}

  get result(): Promise<LoadedOnePasswordEnvironment> | undefined {
    return this.#state.kind === 'idle' ? undefined : this.#state.result;
  }

  get error(): string | undefined {
    return this.#state.kind === 'failed' ? this.#state.message : undefined;
  }

  takeError(): string | undefined {
    if (this.#state.kind !== 'failed' || this.#state.reported) return undefined;
    this.#state = { ...this.#state, reported: true };
    return this.#state.message;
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
      this.#state = { kind: 'failed', result, message: errorMessage(error), reported: false };
    }
  }

  async #export(config: OnePasswordConfig): Promise<LoadedOnePasswordEnvironment> {
    const environment = await this.loadEnvironment(config);
    const variables = environment.variables;
    if (
      variables.some(
        ({ name, value }) =>
          !name || /[,=]/.test(name) || name.includes('\u0000') || reservedNames.has(name) || value.includes('\u0000'),
      )
    ) {
      throw new Error('The 1Password Environment contains a variable that Sandpiper cannot export.');
    }
    if (variables.length > 0) {
      for (const { name, value } of variables) process.env[name] = value;
      process.env[ONEPASSWORD_EXPORTS_ENV] = variables.map(({ name }) => name).join(',');
    }
    return environment;
  }
}

export const onePasswordStartup = new OnePasswordStartup();
