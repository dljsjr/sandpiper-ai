import { join } from 'node:path';
import { CONFIG_DIR_NAME, type ExtensionFactory, type InlineExtension } from '@earendil-works/pi-coding-agent';
import { createAutotoonExtension } from 'pi-autotoon';
import { createBackgroundProcessExtension, createMonitorExtension } from 'pi-background';
import { createIdentityProcessState } from 'pi-identity';
import {
  createClockExtension,
  createContextManagementExtension,
  createSessionSummaryExtension,
  createSkillLoadingExtension,
  createTurnControlExtension,
  type SkillLoadingToolOperations,
} from 'pi-session';
import type { CredentialPromptSources } from 'pi-system-prompt-ext/startup-hooks';
import { createTattlerExtension, type TattlerTransport } from 'pi-tattler';
import {
  createFetchPipeline,
  createLightpandaExtension,
  createObscuraExtension,
  createSearchAdapterSelector,
  createWebFetchExtension,
  createWebSearchExtension,
  type WebFetchExtensionDependencies,
  type WebSearchExtensionDependencies,
} from 'pi-web';
import { createGitHubExtension } from '../../extensions/github/index.js';
import { createGitHubVersionControl } from '../../extensions/github/vcs.js';
import { createOnePasswordExtension } from '../../extensions/onepassword/index.js';
import type { OnePasswordStartup } from '../../extensions/onepassword/startup.js';
import {
  createSandpiperIdentityExtension,
  type SandpiperIdentityExtensionOptions,
} from '../../extensions/system/extension-factories.js';
import type { Reporter } from '../../extensions/system/reporter.js';
import type { Host } from '../core/src/host.js';

function inlineExtension(name: string, factory: ExtensionFactory): InlineExtension {
  return { name, factory };
}

export function webSearchProjectSettingsPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, 'settings.json');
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
  readonly webSearch?: Omit<WebSearchExtensionDependencies, 'host' | 'agentDir' | 'projectSettingsPath'>;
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
    inlineExtension('context-management', createContextManagementExtension({ registerPromptGuidance: false })),
    inlineExtension(
      'clock',
      createClockExtension(() => host.now(), Intl.DateTimeFormat().resolvedOptions().timeZone, {
        registerPromptGuidance: false,
      }),
    ),
    inlineExtension('background-process', createBackgroundProcessExtension({ host })),
    inlineExtension('monitor', createMonitorExtension(host)),
    inlineExtension('web-fetch', createWebFetchExtension({ ...webFetch, host, fetchAndExtract })),
    inlineExtension('web-fetch-lightpanda', createLightpandaExtension(host.env)),
    inlineExtension('web-fetch-obscura', createObscuraExtension(host.env)),
    inlineExtension(
      'web-search',
      createWebSearchExtension({
        ...webSearch,
        host,
        agentDir,
        selectAdapter,
        projectSettingsPath: webSearchProjectSettingsPath,
      }),
    ),
    inlineExtension('autotoon', createAutotoonExtension()),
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
