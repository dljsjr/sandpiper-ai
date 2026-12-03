import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { type IdentityOutcome, renderIdentityOutcome } from './identity-outcome.js';

export interface Reporter {
  report(ctx: ExtensionContext | undefined, outcome: IdentityOutcome): void;
}

export function createReporter(writeStderr: (message: string) => void): Reporter {
  return {
    report(ctx, outcome) {
      const message = renderIdentityOutcome(outcome);
      if (ctx?.hasUI) ctx.ui.notify(message, outcome.level);
      else writeStderr(message);
    },
  };
}
