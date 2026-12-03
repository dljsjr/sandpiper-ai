import { expect, it } from 'vitest';
import { createFetchFixture, createTestHost } from '../../../devtools/testing/test-host.js';
import { testSandbox } from '../../../devtools/testing/test-session.js';
import { createSearchAdapterSelector } from './adapter-selection.js';
import { createConfigValueResolver } from './config-resolver.js';

it.each([
  [{ 'web-search': { braveApiKey: 'namespaced' } }, {}, 'namespaced'],
  [{ webSearch: { braveApiKey: 'camel-case' } }, {}, 'camel-case'],
  [{ braveApiKey: 'top-level' }, {}, 'top-level'],
  [{ braveApiKey: 'lower-priority' }, { BRAVE_API_KEY: '$API_KEY', API_KEY: 'environment-key' }, 'environment-key'],
] as const)('selects Brave and uses the resolved key (%j)', async (settings, env, key) => {
  const box = await testSandbox();
  box.write('agent/settings.json', JSON.stringify(settings));
  const fixture = createFetchFixture(() => new Response(JSON.stringify({ web: { results: [] } })));
  const { host } = createTestHost({ env });
  const select = createSearchAdapterSelector({ ...host, fetch: fixture.fetch });
  const adapter = await select({ agentDir: box.agentDir, cwd: box.cwd, projectTrusted: true });
  await expect(adapter.search('fixture')).resolves.toEqual([]);
  expect(adapter.name).toBe('brave');
  expect(fixture.requests[0]?.headers.get('x-subscription-token')).toBe(key);
});

it('falls back to Parallel without credentials', async () => {
  const box = await testSandbox();
  const { host } = createTestHost();
  const select = createSearchAdapterSelector(host);
  expect((await select({ agentDir: box.agentDir, cwd: box.cwd, projectTrusted: true })).name).toBe('parallel');
});

it('expands environment references and preserves escaped dollar and bang characters', async () => {
  const { host } = createTestHost({ env: { FOO: 'abc' } });
  const resolve = createConfigValueResolver(host);
  expect(await resolve(`\${FOO}:$FOO:$$FOO:$!read:\${MISSING}`, '/project')).toBe('abc:abc:$FOO:!read:');
});

it('caches each shell result by directory, including non-zero exits', async () => {
  const fake = createTestHost();
  fake.command('lookup', [], { stdout: '  first key\n' });
  fake.command('lookup', [], { stdout: 'do not leak', exitCode: 2 });
  const resolve = createConfigValueResolver(fake.host);
  expect(await Promise.all([resolve('!lookup', '/one'), resolve('!lookup', '/one')])).toEqual([
    'first key',
    'first key',
  ]);
  expect(await resolve('!lookup', '/other')).toBeUndefined();
  expect(await resolve('!lookup', '/other')).toBeUndefined();
  expect(fake.commands.map(({ options }) => options.cwd)).toEqual(['/one', '/other']);
});
