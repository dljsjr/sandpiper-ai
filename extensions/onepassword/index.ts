import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { registerSecretProvider } from './provider.js';
import { type OnePasswordStartup, onePasswordStartup } from './startup.js';

interface OnePasswordExtensionOptions {
  readonly diagnostic?: boolean;
}

export function createOnePasswordExtension(
  options: OnePasswordExtensionOptions = {},
  startup: OnePasswordStartup = onePasswordStartup,
): ExtensionFactory {
  return async (pi) => {
    if (options.diagnostic) return;

    const addMask = registerSecretProvider(pi, () => startup.result);
    pi.on('session_start', (_event, ctx) => {
      const startupError = startup.takeError();
      if (startupError === undefined) return;
      if (ctx.hasUI) ctx.ui.notify(startupError, 'error');
      else console.error(startupError);
    });
    const environment = await startup.result?.catch(() => undefined);
    for (const { name, value } of environment?.variables ?? []) addMask(name, value);
  };
}
