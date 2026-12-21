import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadSystemPromptTemplates as loadTemplates,
  type SystemPromptTemplates,
} from 'pi-system-prompt-ext/system-prompt';

// Source modules and the bundled dist/ chunks both sit inside the product package, which ships
// packages/core/system-prompt/. Walk up to it rather than assume either layout.
function findSystemPromptTemplateDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (true) {
    const candidate = join(dir, 'packages', 'core', 'system-prompt');
    if (existsSync(join(candidate, 'system_prompt.md'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error('Sandpiper system prompt templates (packages/core/system-prompt/) not found');
    dir = parent;
  }
}

export function loadSystemPromptTemplates(dir = findSystemPromptTemplateDir()): SystemPromptTemplates {
  return loadTemplates(dir);
}
