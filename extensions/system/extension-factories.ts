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
  readonly dumpSystemPrompt?: boolean;
  readonly systemPromptDiagnostic?: StartupPromptDiagnosticCommand;
  readonly credentialPromptSources?: CredentialPromptSources;
}

const identityFlags: IdentityFlagApplications = { bySession: new Map() };

export function createSandpiperIdentityExtension(options: SandpiperIdentityExtensionOptions = {}): ExtensionFactory {
  const dumpSystemPrompt = options.dumpSystemPrompt ?? process.env.SANDPIPER_DUMP_SYSTEM_PROMPT === '1';

  return (pi: ExtensionAPI) => {
    registerStartupPromptHooks(
      pi,
      dumpSystemPrompt,
      options.systemPromptDiagnostic,
      identityFlags,
      options.credentialPromptSources,
    );
    registerSessionContinuityHooks(pi);
    registerStartupHeader(pi);
    registerDeferredToolHooks(pi);
  };
}
