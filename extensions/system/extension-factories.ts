import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { registerDeferredToolHooks } from './deferred-tools.js';
import type { Reporter } from './reporter.js';
import { registerStartupHeader } from './startup-header.js';
import {
  type CredentialPromptSources,
  type IdentityProcessState,
  registerSessionContinuityHooks,
  registerStartupPromptHooks,
  type StartupPromptDiagnosticCommand,
} from './startup-hooks.js';

export {
  createBackgroundProcessExtension,
  createClockExtension,
  createContextManagementExtension,
  createSkillLoadingExtension,
  createTurnControlExtension,
} from './neutral-capability-extension.js';

export interface SandpiperIdentityExtensionOptions {
  readonly agentDir: string;
  readonly promptChangeDiffDir: string | undefined;
  readonly systemPromptDiagnostic?: StartupPromptDiagnosticCommand;
  readonly credentialPromptSources?: CredentialPromptSources;
  readonly setExitCode: (code: number) => void;
  readonly sessionEnv: NodeJS.ProcessEnv;
  readonly reporter: Reporter;
}

export function createSandpiperIdentityExtension(
  options: SandpiperIdentityExtensionOptions,
  identityState: IdentityProcessState,
): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerStartupPromptHooks(pi, {
      agentDir: options.agentDir,
      promptChangeDiffDir: options.promptChangeDiffDir,
      diagnosticCommand: options.systemPromptDiagnostic,
      identityState,
      credentialSources: options.credentialPromptSources,
      setExitCode: options.setExitCode,
      reporter: options.reporter,
    });
    registerSessionContinuityHooks(pi, options.sessionEnv);
    registerStartupHeader(pi);
    registerDeferredToolHooks(pi);
  };
}
