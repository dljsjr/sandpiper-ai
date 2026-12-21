import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { IdentityProcessState } from 'pi-identity';
import type { CredentialPromptSources, StartupPromptDiagnosticCommand } from 'pi-system-prompt-ext/startup-hooks';
import type { StartupPromptDependencies } from 'pi-system-prompt-ext/startup-prompt';
import type { Host } from '../../packages/core/src/host.js';
import { registerDeferredToolHooks } from './deferred-tools.js';
import type { Reporter } from './reporter.js';
import { registerStartupHeader } from './startup-header.js';
import { registerSessionContinuityHooks, registerStartupPromptHooks } from './startup-hooks.js';

export interface SandpiperIdentityExtensionOptions {
  readonly host: Pick<Host, 'env' | 'platform' | 'now' | 'run' | 'setExitCode'>;
  readonly startupPrompt?: StartupPromptDependencies;
  readonly agentDir: string;
  readonly promptChangeDiffDir: string | undefined;
  readonly systemPromptDiagnostic?: StartupPromptDiagnosticCommand;
  readonly credentialPromptSources?: CredentialPromptSources;
  readonly reporter: Reporter;
}

export function createSandpiperIdentityExtension(
  options: SandpiperIdentityExtensionOptions,
  identityState: IdentityProcessState,
): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerStartupPromptHooks(pi, {
      host: options.host,
      startupPrompt: options.startupPrompt,
      agentDir: options.agentDir,
      promptChangeDiffDir: options.promptChangeDiffDir,
      diagnosticCommand: options.systemPromptDiagnostic,
      identityState,
      credentialSources: options.credentialPromptSources,
      reporter: options.reporter,
    });
    if (options.systemPromptDiagnostic === undefined) registerSessionContinuityHooks(pi, options.host.env);
    registerStartupHeader(pi);
    registerDeferredToolHooks(pi, options.reporter);
  };
}
