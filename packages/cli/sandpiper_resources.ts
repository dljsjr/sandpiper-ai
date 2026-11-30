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
import type { CredentialPromptSources } from '../../extensions/system/startup-hooks.js';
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
  readonly diagnostic?: boolean;
  readonly credentialPromptSources?: CredentialPromptSources;
}

export function createNeutralCapabilityExtensionFactories(
  options: NeutralCapabilityExtensionOptions = {},
): readonly InlineExtension[] {
  return [
    inlineExtension('onepassword', createOnePasswordExtension(options)),
    inlineExtension('github', createGitHubExtension(options)),
    inlineExtension('skill-loading', createSkillLoadingExtension()),
    inlineExtension('turn-control', createTurnControlExtension()),
    inlineExtension('context-management', createContextManagementExtension()),
    inlineExtension('clock', createClockExtension()),
    inlineExtension('background-process', createBackgroundProcessExtension()),
    inlineExtension('web-fetch', webFetchExtension),
    inlineExtension('web-fetch-lightpanda', lightpandaRendererExtension),
    inlineExtension('web-fetch-obscura', obscuraRendererExtension),
    inlineExtension('web-search', webSearchExtension),
    inlineExtension('autotoon', autotoonExtension),
    inlineExtension('tattler', tattlerExtension),
  ];
}

function createSandpiperIdentityExtensionFactories(
  options: SandpiperIdentityExtensionOptions = {},
): readonly InlineExtension[] {
  return [inlineExtension('sandpiper-core', createSandpiperIdentityExtension(options))];
}

export function createSandpiperExtensionFactories(
  identityOptions: SandpiperIdentityExtensionOptions = {},
): InlineExtension[] {
  const credentialPromptSources: CredentialPromptSources = {};
  return [
    ...createSandpiperIdentityExtensionFactories({ ...identityOptions, credentialPromptSources }),
    ...createNeutralCapabilityExtensionFactories({
      diagnostic: identityOptions.systemPromptDiagnostic !== undefined,
      credentialPromptSources,
    }),
  ];
}
