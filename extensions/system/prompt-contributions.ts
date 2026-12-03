import { joinRendered, type RenderedText } from '../../packages/core/src/prompt-template.js';
import { errorMessage } from '../../packages/core/src/utils.js';
import type { PromptOutcome } from './prompt-outcome.js';

type ContributionFailure = Extract<PromptOutcome, { kind: 'contribution-failed' }>;

export const SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL = 'sandpiper:prompt-contribution';

export type SandpiperPromptContributionPhase = 'prepend' | 'append';

export interface SandpiperPromptContribution {
  readonly id: string;
  readonly phase?: SandpiperPromptContributionPhase;
  readonly acknowledge?: () => void;
  readonly getContent: () => string | Promise<string | undefined> | undefined;
}

export interface ResolvedPromptContributions {
  readonly prepend: readonly string[];
  readonly append: readonly string[];
}

export function isSandpiperPromptContribution(value: unknown): value is SandpiperPromptContribution {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const contribution = value as Partial<SandpiperPromptContribution>;
  return (
    typeof contribution.id === 'string' &&
    contribution.id.trim().length > 0 &&
    (contribution.phase === undefined || contribution.phase === 'prepend' || contribution.phase === 'append') &&
    (contribution.acknowledge === undefined || typeof contribution.acknowledge === 'function') &&
    typeof contribution.getContent === 'function'
  );
}

export function applyPromptContributions(
  basePrompt: RenderedText,
  contributions: ResolvedPromptContributions,
): RenderedText {
  const sections = [...contributions.prepend, basePrompt, ...contributions.append].filter(
    (section) => (typeof section === 'string' ? section : section.text).length > 0,
  );
  return joinRendered(sections, '\n\n');
}

export class SandpiperPromptContributionCollector {
  readonly #contributions = new Map<string, SandpiperPromptContribution>();
  #resolved: Promise<ResolvedPromptContributions> | undefined;

  add(value: unknown): void {
    if (this.#resolved !== undefined || !isSandpiperPromptContribution(value)) {
      return;
    }

    const id = value.id.trim();
    if (!this.#contributions.has(id)) {
      this.#contributions.set(id, { ...value, id });
      value.acknowledge?.();
    }
  }

  reset(): void {
    this.#contributions.clear();
    this.#resolved = undefined;
  }

  async resolve(): Promise<{ contributions: ResolvedPromptContributions; failures: readonly ContributionFailure[] }> {
    if (this.#resolved !== undefined) return { contributions: await this.#resolved, failures: [] };

    const failures: ContributionFailure[] = [];
    this.#resolved = this.#collect(failures);
    return { contributions: await this.#resolved, failures };
  }

  async #collect(failures: ContributionFailure[]): Promise<ResolvedPromptContributions> {
    const prepend: string[] = [];
    const append: string[] = [];

    for (const contribution of this.#contributions.values()) {
      let content: string | undefined;
      try {
        content = await contribution.getContent();
      } catch (err) {
        failures.push({
          domain: 'prompt',
          kind: 'contribution-failed',
          level: 'error',
          contributionId: contribution.id,
          cause: errorMessage(err),
        });
        continue;
      }

      if (content === undefined || content.length === 0) {
        continue;
      }

      if (contribution.phase === 'prepend') {
        prepend.push(content);
      } else {
        append.push(content);
      }
    }

    return { prepend, append };
  }
}
