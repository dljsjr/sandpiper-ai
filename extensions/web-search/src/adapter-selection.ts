import type { Host } from '../../../packages/core/src/host.js';
import { BraveSearchAdapter } from './brave-adapter.js';
import { createConfigValueResolver, readSettingsKey, type SettingsContext } from './config-resolver.js';
import { ParallelMcpSearchAdapter } from './parallel-adapter.js';
import type { SearchAdapter } from './types.js';

function namespacedBraveKey(ns: unknown): unknown {
  return ns !== null && typeof ns === 'object' && 'braveApiKey' in ns ? ns.braveApiKey : undefined;
}

export function createSearchAdapterSelector(host: Pick<Host, 'env' | 'run' | 'fetch'>) {
  const resolveConfigValue = createConfigValueResolver(host);

  return async (context: SettingsContext): Promise<SearchAdapter> => {
    const envValue = host.env.BRAVE_API_KEY;
    const envKey = envValue && (await resolveConfigValue(envValue, context.cwd));
    if (envKey) return new BraveSearchAdapter(envKey, host);

    const candidates = [
      namespacedBraveKey(readSettingsKey('web-search', context)),
      namespacedBraveKey(readSettingsKey('webSearch', context)),
      readSettingsKey('braveApiKey', context),
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const key = await resolveConfigValue(candidate, context.cwd);
      if (key) return new BraveSearchAdapter(key, host);
    }

    return new ParallelMcpSearchAdapter(host);
  };
}
