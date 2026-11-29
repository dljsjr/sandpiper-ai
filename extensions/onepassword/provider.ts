import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  isSandpiperSecretMask,
  isSandpiperSecretRequest,
  SANDPIPER_SECRET_MASK_CHANNEL,
  SANDPIPER_SECRET_REQUEST_CHANNEL,
  type SandpiperSecretRequest,
} from '../../packages/core/src/secret-channel.js';
import type { LoadedOnePasswordEnvironment } from './backend.js';

export function registerSecretProvider(
  pi: Pick<ExtensionAPI, 'events' | 'on'>,
  getStartup: () => Promise<LoadedOnePasswordEnvironment> | undefined,
  reportError: (message: string) => void,
): (name: string, value: string) => void {
  const masks = new Map<string, string>();
  let pattern: RegExp | undefined;

  function addMask(name: string, value: string): void {
    if (Array.from(value).length < 8 || masks.has(value)) return;
    masks.set(value, name);
    pattern = undefined;
  }

  async function answer(request: SandpiperSecretRequest, startup: Promise<LoadedOnePasswordEnvironment>) {
    let environment: LoadedOnePasswordEnvironment;
    try {
      environment = await startup;
    } catch (error) {
      request.reject(error instanceof Error ? error : new Error('Could not load the 1Password Environment.'));
      return;
    }

    let value: string;
    try {
      value = await environment.resolveSecret(request.reference);
    } catch {
      const error = new Error('Could not resolve a 1Password secret.');
      request.reject(error);
      reportError(error.message);
      return;
    }

    addMask(request.reference.slice(request.reference.lastIndexOf('/') + 1), value);
    request.resolve(value);
  }

  pi.events.on(SANDPIPER_SECRET_REQUEST_CHANNEL, (data) => {
    const startup = getStartup();
    if (!startup || !isSandpiperSecretRequest(data) || !data.reference.startsWith('op://')) return;
    data.claim();
    void answer(data, startup);
  });

  pi.events.on(SANDPIPER_SECRET_MASK_CHANNEL, (data) => {
    if (isSandpiperSecretMask(data)) addMask(data.name, data.value);
  });

  pi.on('tool_result', (event) => {
    if (masks.size === 0) return;
    pattern ??= new RegExp(
      [...masks.keys()]
        .sort((a, b) => b.length - a.length)
        .map((value) => RegExp.escape(value))
        .join('|'),
      'g',
    );
    const matcher = pattern;
    let changed = false;
    const content = event.content.map((block) => {
      if (block.type !== 'text') return block;
      const text = block.text.replace(matcher, (match) => `[masked:${masks.get(match)}]`);
      if (text === block.text) return block;
      changed = true;
      return { ...block, text };
    });
    if (changed) return { content };
  });

  return addMask;
}
