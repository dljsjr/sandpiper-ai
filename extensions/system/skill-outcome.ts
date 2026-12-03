export type SkillLoadFailure =
  | { readonly kind: 'missing-name'; readonly availableSkills: readonly string[] }
  | { readonly kind: 'not-found'; readonly name: string; readonly availableSkills: readonly string[] }
  | { readonly kind: 'disabled'; readonly name: string }
  | { readonly kind: 'missing-path' }
  | { readonly kind: 'missing-description'; readonly name: string; readonly path: string }
  | { readonly kind: 'read-failed'; readonly nameOrPath: string; readonly path: string; readonly cause: string };

export type SkillOutcome = { readonly domain: 'skill'; readonly level: 'error' } & SkillLoadFailure;

function formatAvailableSkills(names: readonly string[]): string {
  return names.length > 0 ? names.join(', ') : '(none)';
}

export function formatSkillLoadFailure(failure: SkillLoadFailure): string {
  switch (failure.kind) {
    case 'missing-name':
      return `Parameter "name" must be a non-empty skill name.\nAvailable skills: ${formatAvailableSkills(failure.availableSkills)}`;
    case 'not-found':
      return `Skill "${failure.name}" not found.\nAvailable skills: ${formatAvailableSkills(failure.availableSkills)}`;
    case 'disabled':
      return `Skill "${failure.name}" cannot be loaded by the model because disable-model-invocation is true.`;
    case 'missing-path':
      return 'Parameter "path" must be a non-empty filesystem path.';
    case 'missing-description':
      return `Filesystem skill "${failure.name}" from ${failure.path} cannot be loaded because description is missing.`;
    case 'read-failed':
      return `Failed to read skill "${failure.nameOrPath}" from ${failure.path}: ${failure.cause}`;
  }
}
