import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type Args, CONFIG_DIR_NAME, ProjectTrustStore, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { OnePasswordStartup } from '../../extensions/onepassword/startup.js';

export async function bootstrapOnePassword(
  args: {
    readonly offline: boolean;
    readonly parsed: Pick<Args, 'help' | 'version' | 'diagnostics' | 'projectTrustOverride'>;
  },
  cwd: string,
  agentDir: string,
  startup: OnePasswordStartup,
): Promise<void> {
  const { offline, parsed } = args;
  if (offline) return;
  if (parsed.help || parsed.version || parsed.diagnostics.some(({ type }) => type === 'error')) return;

  await startup.initialize(() => {
    const projectTrusted =
      parsed.projectTrustOverride !== false &&
      existsSync(join(cwd, CONFIG_DIR_NAME, 'settings.json')) &&
      new ProjectTrustStore(agentDir).get(cwd) === true;
    const settings = SettingsManager.create(cwd, agentDir, { projectTrusted }).getSettings();
    return (settings as typeof settings & { readonly onepassword?: unknown }).onepassword;
  });
}
