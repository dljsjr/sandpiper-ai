import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  type BackgroundProcessOutcome,
  renderBackgroundProcessOutcome,
} from 'pi-background/src/background-process-outcome';
import { type IdentityOutcome, renderIdentityOutcome } from 'pi-identity/identity-outcome';
import { formatSkillLoadFailure, type SkillOutcome } from 'pi-session/skill-outcome';
import { type PromptOutcome, renderPromptOutcome } from 'pi-system-prompt-ext/prompt-outcome';
// The launcher creates the reporter before Pi reads its package environment. Import only the renderers here.
import { renderTattlerOutcome, type TattlerOutcome } from 'pi-tattler/tattler-outcome';
import { renderWebFetchOutcome, type WebFetchOutcome } from 'pi-web/web-fetch/web-fetch-outcome';
import { renderWebSearchOutcome, type WebSearchOutcome } from 'pi-web/web-search/web-search-outcome';
import { type GitHubOutcome, renderGitHubOutcome } from '../github/github-outcome.js';
import { type OnePasswordOutcome, renderOnePasswordOutcome } from '../onepassword/onepassword-outcome.js';
import { type DeferredToolOutcome, renderDeferredToolOutcome } from './deferred-tool-outcome.js';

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
