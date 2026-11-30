import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { CredentialPromptSources } from '../system/startup-hooks.js';
import { registerSecretProvider } from './provider.js';
import { type OnePasswordStartup, onePasswordStartup } from './startup.js';

interface OnePasswordExtensionOptions {
  readonly diagnostic?: boolean;
  readonly credentialPromptSources?: CredentialPromptSources;
}

export function createOnePasswordExtension(
  options: OnePasswordExtensionOptions = {},
  startup: OnePasswordStartup = onePasswordStartup,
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
      const startupError = startup.takeError();
      if (startupError !== undefined) {
        if (ctx.hasUI) ctx.ui.notify(startupError, 'error');
        else console.error(startupError);
      }
    });
  };
}
