import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Host } from '../../../packages/core/src/host.js';

/** Resolves Pi's config value syntax: a shell command, an interpolation, or a literal. */
export function createConfigValueResolver(host: Pick<Host, 'env' | 'run'>) {
  const commands = new Map<string, Promise<string | undefined>>();

  async function execute(command: string, cwd: string): Promise<string | undefined> {
    try {
      const { exitCode, stdout } = await host.run(command, [], {
        cwd,
        shell: true,
        timeoutMs: 10_000,
        maxBuffer: 64 * 1024,
      });
      return exitCode === 0 ? stdout.trim() || undefined : undefined;
    } catch {
      return undefined;
    }
  }

  return async (config: string, cwd: string): Promise<string | undefined> => {
    if (config.startsWith('!')) {
      const command = config.slice(1);
      const key = JSON.stringify([cwd, command]);
      const cached = commands.get(key);
      if (cached !== undefined) return cached;

      const pending = execute(command, cwd);
      commands.set(key, pending);
      return pending;
    }

    // Match escaped literals before attempting interpolation.
    return config.replace(
      /\$([$!])|\$\{([^}]+)\}|\$([a-zA-Z_][a-zA-Z0-9_]*)/g,
      (_match, escaped, braced, bare) => escaped ?? host.env[braced ?? bare] ?? '',
    );
  };
}

export interface SettingsContext {
  readonly cwd: string;
  readonly projectTrusted: boolean;
  readonly agentDir: string;
}

/**
 * Settings.json locations to check, in priority order (trusted project wins over global).
 * Project-local is .sandpiper/settings.json relative to cwd; global is settings.json in the agent dir.
 */
function settingsPaths(context: SettingsContext): string[] {
  const global = join(context.agentDir, 'settings.json');
  return context.projectTrusted ? [join(context.cwd, '.sandpiper', 'settings.json'), global] : [global];
}

/**
 * Read a key from the nearest sandpiper settings.json.
 * Checks trusted project-local settings first, then the global agent-dir settings. Returns undefined
 * when neither exists or the key is missing.
 */
export function readSettingsKey(key: string, context: SettingsContext): unknown | undefined {
  for (const fullPath of settingsPaths(context)) {
    if (!existsSync(fullPath)) continue;
    try {
      const raw = readFileSync(fullPath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object' && key in parsed) {
        return (parsed as Record<string, unknown>)[key];
      }
    } catch {
      // Malformed JSON or permission error — skip silently.
    }
  }
  return undefined;
}
