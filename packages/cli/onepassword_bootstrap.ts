import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR_NAME, ProjectTrustStore, parseArgs, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { OnePasswordStartup } from '../../extensions/onepassword/startup.js';

export async function bootstrapOnePassword(
  args: string[],
  cwd: string,
  agentDir: string,
  startup: OnePasswordStartup,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (args.includes('--offline') || /^(1|true|yes)$/i.test(env.PI_OFFLINE ?? '')) return;
  const parsed = parseArgs(args);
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
