import type { ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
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

    let context: ExtensionContext | undefined;
    const earlyErrors: string[] = [];
    function reportError(message: string): void {
      if (!context) earlyErrors.push(message);
      else if (context.hasUI) context.ui.notify(message, 'error');
      else console.error(message);
    }

    const addMask = registerSecretProvider(pi, () => startup.result, reportError);
    pi.on('session_start', (_event, ctx) => {
      context = ctx;
      const startupError = startup.takeError();
      if (startupError !== undefined) reportError(startupError);
      for (const message of earlyErrors.splice(0)) reportError(message);
    });
    const environment = await startup.result?.catch(() => undefined);
    for (const { name, value } of environment?.variables ?? []) addMask(name, value);
  };
}
