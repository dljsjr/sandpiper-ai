import type { Host } from './host.js';
import type { RenderedText } from './prompt-template.js';
import {
  buildSandpiperSystemPrompt,
  type CredentialPromptCapabilities,
  type SandpiperAppendSystemPromptPart,
  type SystemPromptTemplates,
} from './system-prompt.js';
import { getSandpiperUserProfilePath, readSandpiperUserProfile } from './user-profile.js';
import { detectVersionControl, type SandpiperVersionControlContext } from './version-control.js';

type BuildSystemPrompt = typeof buildSandpiperSystemPrompt;

export interface StartupPromptDependencies {
  readonly fileExists?: (path: string) => boolean;
  readonly readFile?: (path: string) => string;
  readonly buildSystemPrompt?: BuildSystemPrompt;
  readonly loadTemplates?: () => SystemPromptTemplates;
  readonly detectVersionControl?: typeof detectVersionControl;
  readonly readUserProfile?: typeof readSandpiperUserProfile;
}

export interface StartupPromptInput {
  readonly agentDir?: string;
  readonly identityContent?: string;
  /** The file `identityContent` was read from. */
  readonly identityPath?: string;
  readonly appendSystemPromptParts?: readonly SandpiperAppendSystemPromptPart[];
  /** The registered `skill` tool's exposure, which decides whether Sandpiper renders the skills section. */
  readonly skillToolExposure?: string;
  readonly templates?: SystemPromptTemplates;
  readonly versionControl?: SandpiperVersionControlContext;
  readonly userProfile?: string;
  readonly systemPromptOptions: Parameters<BuildSystemPrompt>[1];
  readonly sessionStartDate?: string;
  readonly credentials?: CredentialPromptCapabilities;
}

export async function loadStartupPromptContext(
  cwd: string,
  agentDir: string,
  host: Pick<Host, 'run'>,
  dependencies: StartupPromptDependencies,
) {
  const detect = dependencies.detectVersionControl ?? detectVersionControl;
  const readProfile = dependencies.readUserProfile ?? readSandpiperUserProfile;
  return {
    versionControl: await detect(cwd, { run: host.run, fileExists: dependencies.fileExists }),
    userProfile: readProfile({ agentDir, fileExists: dependencies.fileExists, readFile: dependencies.readFile }),
  };
}

export function buildSandpiperStartupPrompt(
  input: StartupPromptInput,
  host: Pick<Host, 'env' | 'platform'>,
  dependencies: StartupPromptDependencies = {},
): RenderedText | undefined {
  if (input.systemPromptOptions.customPrompt) {
    return undefined;
  }

  const buildSystemPrompt = dependencies.buildSystemPrompt ?? buildSandpiperSystemPrompt;
  return buildSystemPrompt(
    {
      piCodingAgentPackage: host.env.PI_CODING_AGENT_PACKAGE,
      piCodingAgentVersion: host.env.PI_CODING_AGENT_VERSION,
      sandpiperCodingAgentPackage: host.env.SANDPIPER_CODING_AGENT_PACKAGE,
      platform: host.platform,
      versionControl: input.versionControl,
      userProfile: input.userProfile,
      userProfilePath: input.agentDir ? getSandpiperUserProfilePath(input.agentDir) : undefined,
      identityOverride: input.identityContent,
      identityPath: input.identityPath,
      appendSystemPromptParts: input.appendSystemPromptParts,
      skillToolExposure: input.skillToolExposure,
      templates: input.templates,
      sessionStartDate: input.sessionStartDate,
      credentials: input.credentials,
    },
    input.systemPromptOptions,
  );
}
