import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { CredentialPromptSources } from 'pi-system-prompt-ext/startup-hooks';
import type { Reporter } from '../system/reporter.js';
import { registerSecretProvider } from './provider.js';
import type { OnePasswordStartup } from './startup.js';

interface OnePasswordExtensionOptions {
  readonly reporter: Reporter;
  readonly diagnostic?: boolean;
  readonly credentialPromptSources?: CredentialPromptSources;
}

export function createOnePasswordExtension(
  options: OnePasswordExtensionOptions,
  startup: OnePasswordStartup,
): ExtensionFactory {
  return async (pi) => {
    if (options.diagnostic) return;

    const addMask = registerSecretProvider(pi, () => startup.result);
    const environment = await startup.result?.catch(() => undefined);
    for (const { name, value } of environment?.variables ?? []) addMask(name, value);
    if (options.credentialPromptSources) {
      options.credentialPromptSources.onePasswordEnvironmentLoaded = () => environment !== undefined;
    }
    pi.on('session_start', (_event, ctx) => {
      const outcome = startup.takeStartupFailure();
      if (outcome !== undefined) options.reporter.report(ctx, outcome);
    });
    pi.on('before_agent_start', async (_event, ctx) => {
      const outcome = await startup.refresh();
      if (outcome.kind === 'synced') {
        for (const { name, value } of outcome.changed) addMask(name, value);
      } else if (outcome.kind === 'refresh-failed') {
        options.reporter.report(ctx, outcome);
      }
    });
  };
}
