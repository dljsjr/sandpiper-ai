import type { ExtensionFactory, InlineExtension } from '@earendil-works/pi-coding-agent';
import autotoonExtension from '../../extensions/autotoon/autotoon.js';
import { createGitHubExtension } from '../../extensions/github/index.js';
import { createOnePasswordExtension } from '../../extensions/onepassword/index.js';
import {
  createBackgroundProcessExtension,
  createClockExtension,
  createContextManagementExtension,
  createSandpiperIdentityExtension,
  createSkillLoadingExtension,
  createTurnControlExtension,
  type SandpiperIdentityExtensionOptions,
} from '../../extensions/system/extension-factories.js';
import { type CredentialPromptSources, createIdentityProcessState } from '../../extensions/system/startup-hooks.js';
import tattlerExtension from '../../extensions/tattler/index.js';
import webFetchExtension from '../../extensions/web-fetch/src/index.js';
import {
  lightpandaRendererExtension,
  obscuraRendererExtension,
} from '../../extensions/web-fetch/src/renderer-extensions.js';
import webSearchExtension from '../../extensions/web-search/src/index.js';

function inlineExtension(name: string, factory: ExtensionFactory): InlineExtension {
  return { name, factory };
}

export interface NeutralCapabilityExtensionOptions {
  readonly agentDir: string;
  readonly diagnostic?: boolean;
  readonly tattlerRuntimeDir: string | undefined;
  readonly credentialPromptSources?: CredentialPromptSources;
}

export function createNeutralCapabilityExtensionFactories(
  options: NeutralCapabilityExtensionOptions,
): readonly InlineExtension[] {
  const { tattlerRuntimeDir } = options;
  const factories = [
    inlineExtension('onepassword', createOnePasswordExtension(options)),
    inlineExtension('github', createGitHubExtension(options)),
    inlineExtension('skill-loading', createSkillLoadingExtension(options.agentDir)),
    inlineExtension('turn-control', createTurnControlExtension()),
    inlineExtension('context-management', createContextManagementExtension()),
    inlineExtension('clock', createClockExtension()),
    inlineExtension('background-process', createBackgroundProcessExtension()),
    inlineExtension('web-fetch', webFetchExtension),
    inlineExtension('web-fetch-lightpanda', lightpandaRendererExtension),
    inlineExtension('web-fetch-obscura', obscuraRendererExtension),
    inlineExtension('web-search', (pi) => webSearchExtension(pi, { agentDir: options.agentDir })),
    inlineExtension('autotoon', autotoonExtension),
  ];
  if (tattlerRuntimeDir !== undefined) {
    factories.push(inlineExtension('tattler', (pi) => tattlerExtension(pi, tattlerRuntimeDir)));
  }
  return factories;
}

interface SandpiperExtensionOptions extends SandpiperIdentityExtensionOptions {
  readonly tattlerRuntimeDir: string | undefined;
}

export function createSandpiperExtensionFactories(identityOptions: SandpiperExtensionOptions): InlineExtension[] {
  const credentialPromptSources: CredentialPromptSources = {};
  const identityState = createIdentityProcessState();
  return [
    inlineExtension(
      'sandpiper-core',
      createSandpiperIdentityExtension({ ...identityOptions, credentialPromptSources }, identityState),
    ),
    ...createNeutralCapabilityExtensionFactories({
      agentDir: identityOptions.agentDir,
      tattlerRuntimeDir: identityOptions.tattlerRuntimeDir,
      diagnostic: identityOptions.systemPromptDiagnostic !== undefined,
      credentialPromptSources,
    }),
  ];
}
