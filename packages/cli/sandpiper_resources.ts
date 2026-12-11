import type { ExtensionFactory, InlineExtension } from '@earendil-works/pi-coding-agent';
import autotoonExtension from '../../extensions/autotoon/autotoon.js';
import { createGitHubExtension } from '../../extensions/github/index.js';
import { createGitHubVersionControl } from '../../extensions/github/vcs.js';
import { createOnePasswordExtension } from '../../extensions/onepassword/index.js';
import type { OnePasswordStartup } from '../../extensions/onepassword/startup.js';
import {
  createBackgroundProcessExtension,
  createClockExtension,
  createContextManagementExtension,
  createMonitorExtension,
  createSandpiperIdentityExtension,
  createSessionSummaryExtension,
  createSkillLoadingExtension,
  createTurnControlExtension,
  type SandpiperIdentityExtensionOptions,
} from '../../extensions/system/extension-factories.js';
import type { Reporter } from '../../extensions/system/reporter.js';
import type { SkillLoadingToolOperations } from '../../extensions/system/skill-loading-tool.js';
import { type CredentialPromptSources, createIdentityProcessState } from '../../extensions/system/startup-hooks.js';
import { createTattlerExtension } from '../../extensions/tattler/index.js';
import type { TattlerTransport } from '../../extensions/tattler/tattler-ipc.js';
import webFetchExtension, { type WebFetchExtensionDependencies } from '../../extensions/web-fetch/src/index.js';
import { createFetchPipeline } from '../../extensions/web-fetch/src/pipeline.js';
import {
  createLightpandaExtension,
  createObscuraExtension,
} from '../../extensions/web-fetch/src/renderer-extensions.js';
import { createSearchAdapterSelector } from '../../extensions/web-search/src/adapter-selection.js';
import webSearchExtension, { type WebSearchExtensionDependencies } from '../../extensions/web-search/src/index.js';
import type { Host } from '../core/src/host.js';

function inlineExtension(name: string, factory: ExtensionFactory): InlineExtension {
  return { name, factory };
}

export interface NeutralCapabilityExtensionOptions {
  readonly host: Host;
  readonly reporter: Reporter;
  readonly agentDir: string;
  readonly onePassword: OnePasswordStartup;
  readonly diagnostic?: boolean;
  readonly tattlerRuntimeDir: string | undefined;
  readonly credentialPromptSources?: CredentialPromptSources;
  readonly skillLoading?: SkillLoadingToolOperations;
  readonly tattlerTransport: TattlerTransport;
  readonly webFetch?: Omit<WebFetchExtensionDependencies, 'host'>;
  readonly webSearch?: Omit<WebSearchExtensionDependencies, 'host' | 'agentDir'>;
}

export function createNeutralCapabilityExtensionFactories(
  options: NeutralCapabilityExtensionOptions,
): readonly InlineExtension[] {
  const { host, agentDir, onePassword, tattlerRuntimeDir, webFetch, webSearch } = options;
  const fetchAndExtract = webFetch?.fetchAndExtract ?? createFetchPipeline(host);
  const selectAdapter = webSearch?.selectAdapter ?? createSearchAdapterSelector(host);
  const factories = [
    inlineExtension('onepassword', createOnePasswordExtension(options, onePassword)),
    inlineExtension('github', createGitHubExtension({ ...options, versionControl: createGitHubVersionControl(host) })),
    inlineExtension('skill-loading', createSkillLoadingExtension(agentDir, options.skillLoading)),
    inlineExtension('session-summaries', createSessionSummaryExtension()),
    inlineExtension('turn-control', createTurnControlExtension()),
    inlineExtension('context-management', createContextManagementExtension()),
    inlineExtension(
      'clock',
      createClockExtension(() => host.now(), Intl.DateTimeFormat().resolvedOptions().timeZone),
    ),
    inlineExtension('background-process', createBackgroundProcessExtension({ host })),
    inlineExtension('monitor', createMonitorExtension(host)),
    inlineExtension('web-fetch', (pi) => webFetchExtension(pi, { ...webFetch, host, fetchAndExtract })),
    inlineExtension('web-fetch-lightpanda', createLightpandaExtension(host.env)),
    inlineExtension('web-fetch-obscura', createObscuraExtension(host.env)),
    inlineExtension('web-search', (pi) => webSearchExtension(pi, { ...webSearch, host, agentDir, selectAdapter })),
    inlineExtension('autotoon', autotoonExtension),
  ];
  if (tattlerRuntimeDir !== undefined) {
    factories.push(
      inlineExtension(
        'tattler',
        createTattlerExtension(host, tattlerRuntimeDir, options.tattlerTransport, options.reporter),
      ),
    );
  }
  return factories;
}

export interface SandpiperExtensionDeps
  extends Omit<NeutralCapabilityExtensionOptions, 'diagnostic' | 'credentialPromptSources'>,
    Pick<SandpiperIdentityExtensionOptions, 'promptChangeDiffDir' | 'startupPrompt' | 'systemPromptDiagnostic'> {}

export function createSandpiperExtensionFactories(deps: SandpiperExtensionDeps): InlineExtension[] {
  const credentialPromptSources: CredentialPromptSources = {};
  return [
    inlineExtension(
      'sandpiper-core',
      createSandpiperIdentityExtension({ ...deps, credentialPromptSources }, createIdentityProcessState()),
    ),
    ...createNeutralCapabilityExtensionFactories({
      ...deps,
      diagnostic: deps.systemPromptDiagnostic !== undefined,
      credentialPromptSources,
    }),
  ];
}
