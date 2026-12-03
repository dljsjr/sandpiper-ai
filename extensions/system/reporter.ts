import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { type GitHubOutcome, renderGitHubOutcome } from '../github/github-outcome.js';
import { type OnePasswordOutcome, renderOnePasswordOutcome } from '../onepassword/onepassword-outcome.js';
import { renderTattlerOutcome, type TattlerOutcome } from '../tattler/tattler-outcome.js';
import { renderWebFetchOutcome, type WebFetchOutcome } from '../web-fetch/src/web-fetch-outcome.js';
import { renderWebSearchOutcome, type WebSearchOutcome } from '../web-search/src/web-search-outcome.js';
import { type BackgroundProcessOutcome, renderBackgroundProcessOutcome } from './background-process-outcome.js';
import { type DeferredToolOutcome, renderDeferredToolOutcome } from './deferred-tool-outcome.js';
import { type IdentityOutcome, renderIdentityOutcome } from './identity-outcome.js';
import { type PromptOutcome, renderPromptOutcome } from './prompt-outcome.js';
import { formatSkillLoadFailure, type SkillOutcome } from './skill-outcome.js';

export type Outcome =
  | IdentityOutcome
  | GitHubOutcome
  | OnePasswordOutcome
  | TattlerOutcome
  | PromptOutcome
  | DeferredToolOutcome
  | BackgroundProcessOutcome
  | WebFetchOutcome
  | WebSearchOutcome
  | SkillOutcome;

export interface Reporter {
  report(ctx: ExtensionContext | undefined, outcome: Outcome): void;
}

function renderOutcome(outcome: Outcome): string {
  switch (outcome.domain) {
    case 'identity':
      return renderIdentityOutcome(outcome);
    case 'github':
      return renderGitHubOutcome(outcome);
    case 'onepassword':
      return renderOnePasswordOutcome(outcome);
    case 'tattler':
      return renderTattlerOutcome(outcome);
    case 'prompt':
      return renderPromptOutcome(outcome);
    case 'deferred-tools':
      return renderDeferredToolOutcome(outcome);
    case 'background-process':
      return renderBackgroundProcessOutcome(outcome);
    case 'web-fetch':
      return renderWebFetchOutcome(outcome);
    case 'web-search':
      return renderWebSearchOutcome(outcome);
    case 'skill':
      return formatSkillLoadFailure(outcome);
  }
}

export function createReporter(writeStderr: (message: string) => void): Reporter {
  return {
    report(ctx, outcome) {
      const message = renderOutcome(outcome);
      if (ctx?.hasUI) ctx.ui.notify(message, outcome.level);
      else writeStderr(message);
    },
  };
}
