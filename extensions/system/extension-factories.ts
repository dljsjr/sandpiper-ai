import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { registerDeferredToolHooks } from './deferred-tools.js';
import { registerStartupHeader } from './startup-header.js';
import {
  type CredentialPromptSources,
  type IdentityFlagApplications,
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
}

const identityFlags: IdentityFlagApplications = { bySession: new Map() };

export function createSandpiperIdentityExtension(options: SandpiperIdentityExtensionOptions): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerStartupPromptHooks(pi, {
      agentDir: options.agentDir,
      promptChangeDiffDir: options.promptChangeDiffDir,
      diagnosticCommand: options.systemPromptDiagnostic,
      applications: identityFlags,
      credentialSources: options.credentialPromptSources,
    });
    registerSessionContinuityHooks(pi);
    registerStartupHeader(pi);
    registerDeferredToolHooks(pi);
  };
}
