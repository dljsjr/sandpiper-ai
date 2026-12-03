import type { BuildSystemPromptOptions, ToolExposure } from '@earendil-works/pi-coding-agent';
import { skillToolReachability } from '../../packages/core/src/skill-tool-reachability.js';

export function takePromptOwnership(
  options: BuildSystemPromptOptions,
  preamble: string,
  skillToolExposure: ToolExposure | undefined,
): void {
  // Pi records customPrompt in the transcript. A returned systemPrompt applies only to this run.
  options.customPrompt = preamble;
  options.appendSystemPrompt = '';
  options.contextFiles = [];
  const { selectedTools, hiddenTools } = options;
  if (skillToolReachability({ selectedTools, hiddenTools, skillToolExposure }) !== undefined) {
    options.skills = [];
  }
}
