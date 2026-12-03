import { expect, it } from 'vitest';
import { formatSkillLoadFailure, type SkillLoadFailure } from './skill-outcome.js';

it('renders the recovery message for each skill loading failure', () => {
  const cases: readonly { failure: SkillLoadFailure; expected: string }[] = [
    {
      failure: { kind: 'missing-name', availableSkills: ['jj', 'tui'] },
      expected: 'Parameter "name" must be a non-empty skill name.\nAvailable skills: jj, tui',
    },
    {
      failure: { kind: 'not-found', name: 'missing', availableSkills: ['jj'] },
      expected: 'Skill "missing" not found.\nAvailable skills: jj',
    },
    {
      failure: { kind: 'disabled', name: 'hidden' },
      expected: 'Skill "hidden" cannot be loaded by the model because disable-model-invocation is true.',
    },
    {
      failure: { kind: 'missing-path' },
      expected: 'Parameter "path" must be a non-empty filesystem path.',
    },
    {
      failure: { kind: 'missing-description', name: 'broken', path: '/fixture/broken/SKILL.md' },
      expected:
        'Filesystem skill "broken" from /fixture/broken/SKILL.md cannot be loaded because description is missing.',
    },
    {
      failure: {
        kind: 'read-failed',
        nameOrPath: 'broken',
        path: '/fixture/broken/SKILL.md',
        cause: 'Denied',
      },
      expected: 'Failed to read skill "broken" from /fixture/broken/SKILL.md: Denied',
    },
  ];
  for (const { failure, expected } of cases) expect(formatSkillLoadFailure(failure)).toBe(expected);
});
