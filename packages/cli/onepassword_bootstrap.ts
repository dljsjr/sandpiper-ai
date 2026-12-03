import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR_NAME, ProjectTrustStore, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { OnePasswordStartup } from '../../extensions/onepassword/startup.js';

export async function bootstrapOnePassword(
  cwd: string,
  agentDir: string,
  projectTrustOverride: boolean | undefined,
  startup: OnePasswordStartup,
): Promise<void> {
  await startup.initialize(() => {
    const projectTrusted =
      projectTrustOverride !== false &&
      existsSync(join(cwd, CONFIG_DIR_NAME, 'settings.json')) &&
      new ProjectTrustStore(agentDir).get(cwd) === true;
    const settings = SettingsManager.create(cwd, agentDir, { projectTrusted }).getSettings();
    return (settings as typeof settings & { readonly onepassword?: unknown }).onepassword;
  });
}
