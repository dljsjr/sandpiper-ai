import { describe, expect, it } from 'vitest';
import { ONEPASSWORD_EXPORTS_ENV } from '../../packages/core/src/secret-exports.js';
import { EMPTY_SNAPSHOT, syncEnvironment } from './environment-sync.js';

describe('1Password Environment sync', () => {
  it('exports every variable when nothing was exported before', () => {
    const env: NodeJS.ProcessEnv = { UNRELATED: 'kept' };
    const variables = [
      { name: 'MODEL_KEY', value: 'model-secret' },
      { name: 'SEARCH_KEY', value: 'search-secret' },
    ];

    const { changed } = syncEnvironment(EMPTY_SNAPSHOT, variables, env);

    expect(env).toEqual({
      UNRELATED: 'kept',
      MODEL_KEY: 'model-secret',
      SEARCH_KEY: 'search-secret',
      [ONEPASSWORD_EXPORTS_ENV]: 'MODEL_KEY,SEARCH_KEY',
    });
    expect(changed).toEqual(variables);
  });

  it('reports only variables whose value changed since the last sync', () => {
    const env: NodeJS.ProcessEnv = {};
    const first = syncEnvironment(
      EMPTY_SNAPSHOT,
      [
        { name: 'MODEL_KEY', value: 'model-secret' },
        { name: 'SEARCH_KEY', value: 'search-secret' },
      ],
      env,
    );

    const { changed } = syncEnvironment(
      first.snapshot,
      [
        { name: 'MODEL_KEY', value: 'rotated-model-secret' },
        { name: 'SEARCH_KEY', value: 'search-secret' },
        { name: 'NEW_KEY', value: 'new-secret' },
      ],
      env,
    );

    expect(changed).toEqual([
      { name: 'MODEL_KEY', value: 'rotated-model-secret' },
      { name: 'NEW_KEY', value: 'new-secret' },
    ]);
    expect(env.MODEL_KEY).toBe('rotated-model-secret');
    expect(env.NEW_KEY).toBe('new-secret');
  });

  it('removes variables that are no longer in the Environment', () => {
    const env: NodeJS.ProcessEnv = { UNRELATED: 'kept' };
    const first = syncEnvironment(
      EMPTY_SNAPSHOT,
      [
        { name: 'MODEL_KEY', value: 'model-secret' },
        { name: 'SEARCH_KEY', value: 'search-secret' },
      ],
      env,
    );

    const second = syncEnvironment(first.snapshot, [{ name: 'SEARCH_KEY', value: 'search-secret' }], env);
    expect(env).toEqual({ UNRELATED: 'kept', SEARCH_KEY: 'search-secret', [ONEPASSWORD_EXPORTS_ENV]: 'SEARCH_KEY' });

    syncEnvironment(second.snapshot, [], env);
    expect(env).toEqual({ UNRELATED: 'kept' });
  });

  it.each([
    { name: 'SANDPIPER_GITHUB_ORIGINALS', value: 'reserved' },
    { name: 'NAME,WITH_COMMA', value: 'not representable' },
    { name: 'NUL_TEST_VAR', value: 'would-be-truncated\u0000secret' },
  ])('changes nothing when the Environment holds a variable it cannot export ($name)', (invalid) => {
    const env: NodeJS.ProcessEnv = {};
    const first = syncEnvironment(EMPTY_SNAPSHOT, [{ name: 'MODEL_KEY', value: 'model-secret' }], env);
    const before = { ...env };

    expect(() =>
      syncEnvironment(first.snapshot, [{ name: 'MODEL_KEY', value: 'rotated-model-secret' }, invalid], env),
    ).toThrow();
    expect(env).toEqual(before);
  });
});
