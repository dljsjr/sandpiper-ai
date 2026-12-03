import { errorMessage } from '../core/src/utils.js';
import type { OutputPort } from './cli_output.js';

export interface CliStartupFailure {
  readonly kind: 'startup-failed';
  readonly exitCode: 1;
  readonly cause: string;
}

export function startupFailure(error: unknown): CliStartupFailure {
  return { kind: 'startup-failed', exitCode: 1, cause: errorMessage(error) };
}

export function reportStartupFailure(output: OutputPort, failure: CliStartupFailure): number {
  output.writeStderr(`Error: ${failure.cause}`);
  return failure.exitCode;
}
