import { appendFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import {
  type BuildSystemPromptOptions,
  type CustomEntry,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { createTwoFilesPatch } from 'diff';
import type { RenderedText } from '../../packages/core/src/prompt-template.js';
import { setSandpiperSessionEnv } from '../../packages/core/src/session-continuity.js';
import { SKILL_TOOL_NAME, skillToolReachability } from '../../packages/core/src/skill-tool-reachability.js';
import { buildSandpiperStartupPrompt } from '../../packages/core/src/startup-prompt.js';
import {
  type CredentialPromptCapabilities,
  formatLocalDate,
  loadSystemPromptTemplates,
  type SandpiperAppendSystemPromptPart,
  type SystemPromptTemplates,
} from '../../packages/core/src/system-prompt.js';
import { readSandpiperUserProfile } from '../../packages/core/src/user-profile.js';
import { errorMessage, isRecord } from '../../packages/core/src/utils.js';
import { detectVersionControl, type SandpiperVersionControlContext } from '../../packages/core/src/version-control.js';
import {
  applyPromptContributions,
  SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL,
  SandpiperPromptContributionCollector,
} from './prompt-contributions.js';

const SESSION_START_DATE_ENTRY_TYPE = 'sandpiper:session-start-date';
const SESSION_IDENTITY_ENTRY_TYPE = 'sandpiper:identity';

interface SessionStartDateEntryData {
  readonly version: 1;
  readonly date: string;
}

function parseSessionStartDate(data: unknown): string | undefined {
  if (
    typeof data === 'object' &&
    data !== null &&
    'version' in data &&
    data.version === 1 &&
    'date' in data &&
    typeof data.date === 'string'
  ) {
    return data.date;
  }
  return undefined;
}

function getOrCreateSessionStartDate(pi: ExtensionAPI, entries: readonly SessionEntry[]): string {
  const storedEntry = entries.find(
    (entry) => entry.type === 'custom' && entry.customType === SESSION_START_DATE_ENTRY_TYPE,
  );
  const storedDate = storedEntry?.type === 'custom' ? parseSessionStartDate(storedEntry.data) : undefined;
  if (storedDate !== undefined) {
    return storedDate;
  }

  const date = formatLocalDate(new Date());
  const data: SessionStartDateEntryData = { version: 1, date };
  pi.appendEntry(SESSION_START_DATE_ENTRY_TYPE, data);
  return date;
}

interface SessionIdentityEntryData {
  readonly version: 1;
  readonly text: string;
  readonly path?: string;
}

function parseSessionIdentity(data: unknown): SessionIdentityEntryData | undefined {
  if (
    !isRecord(data) ||
    data.version !== 1 ||
    typeof data.text !== 'string' ||
    (data.path !== undefined && typeof data.path !== 'string')
  ) {
    return undefined;
  }
  return { version: 1, text: data.text, path: data.path };
}

async function resolveIdentityFlag(flag: string): Promise<SessionIdentityEntryData> {
  const file = await stat(flag).catch((error: unknown) => {
    if (isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ENAMETOOLONG')) {
      return undefined;
    }
    throw error;
  });
  if (!file?.isFile()) return { version: 1, text: flag };

  const path = resolve(flag);
  const text = await readFile(path, 'utf-8');
  return { version: 1, text, path };
}

function latestIdentityEntry(branch: readonly SessionEntry[]): CustomEntry | undefined {
  return branch.findLast(
    (entry): entry is CustomEntry => entry.type === 'custom' && entry.customType === SESSION_IDENTITY_ENTRY_TYPE,
  );
}

function readSessionIdentity(entry: CustomEntry | undefined): SessionIdentityEntryData | undefined {
  if (!entry) return undefined;
  const identity = parseSessionIdentity(entry.data);
  if (!identity) throw new Error(`Invalid or unsupported ${SESSION_IDENTITY_ENTRY_TYPE} session entry`);
  return identity;
}

function failPrompt(ctx: ExtensionContext, error: unknown): never {
  if (ctx.mode === 'print' || ctx.mode === 'json') process.exitCode = 1;
  throw error;
}

export interface StartupPromptDiagnosticSources {
  readonly identity?: string;
}

export interface StartupPromptDiagnosticCommand {
  readonly commandName: string;
  readonly onPrompt: (prompt: string, sources: StartupPromptDiagnosticSources) => void | Promise<void>;
  /** Receives the prompt Sandpiper gives Pi as its preamble, with its editable spans, on each run. */
  readonly onPreamble?: (preamble: RenderedText) => void;
  /** The sources of Pi's appended system prompt, which extensions otherwise see only joined. */
  readonly appendSystemPromptParts?: () => readonly SandpiperAppendSystemPromptPart[];
}

export interface IdentityFlagApplications {
  firstSessionId?: string;
  readonly bySession: Map<string, string | null>;
}

export interface CredentialPromptSources {
  githubBotName?: (ctx: ExtensionContext) => Promise<string | undefined>;
  onePasswordEnvironmentLoaded?: () => boolean;
}

export function registerStartupPromptHooks(
  pi: ExtensionAPI,
  dumpSystemPrompt?: boolean,
  diagnosticCommand?: StartupPromptDiagnosticCommand,
  applications: IdentityFlagApplications = { bySession: new Map() },
  credentialSources?: CredentialPromptSources,
): void {
  // First-turn-only: contributions are collected during session_start and folded into the
  // cached prompt once at before_agent_start. They never re-apply per turn, so this does not
  // reintroduce the across-turns mutation eff4bda53 removed. External consumers (e.g. pi-yaams's
  // memory bootstrap) inject via SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL — a public extension API.
  const promptContributions = new SandpiperPromptContributionCollector();
  let unsubscribePromptContributions: (() => void) | undefined;
  let versionControl: SandpiperVersionControlContext | undefined;
  let userProfile: string | undefined;
  let flagApplication: Promise<void> | undefined;
  let initialCredentials: Promise<CredentialPromptCapabilities> | undefined;
  let templates: SystemPromptTemplates | undefined;
  let lastKnownSystemPrompt: string | undefined;
  let lastIdentityEntryId: string | undefined;

  const resetPromptContributionListener = () => {
    unsubscribePromptContributions?.();
    unsubscribePromptContributions = undefined;
    promptContributions.reset();
  };

  pi.registerFlag('identity', {
    type: 'string',
    description: 'Identity text or Markdown file. Replaces the session’s saved identity when passed at startup.',
  });

  const applyIdentityFlag = async (ctx: ExtensionContext, sessionId: string, flag: string) => {
    const identity = await resolveIdentityFlag(flag);
    const stored = parseSessionIdentity(latestIdentityEntry(ctx.sessionManager.getBranch())?.data);
    if (stored?.text !== identity.text || stored.path !== identity.path) {
      pi.appendEntry(SESSION_IDENTITY_ENTRY_TYPE, identity);
    }
    applications.bySession.set(sessionId, null);
  };

  const getIdentity = async (ctx: ExtensionContext) => {
    const { sessionManager } = ctx;
    const sessionId = sessionManager.getSessionId();
    applications.firstSessionId ??= sessionId;
    const branch = sessionManager.getBranch();
    let entry = latestIdentityEntry(branch);
    let flag = applications.bySession.get(sessionId);
    if (flag === undefined) {
      const argument = pi.getFlag('identity');
      const unanswered = !entry && !branch.some((item) => item.type === 'message' && item.message.role === 'assistant');
      flag =
        (sessionId === applications.firstSessionId || unanswered) && typeof argument === 'string' && argument.length > 0
          ? argument
          : null;
      applications.bySession.set(sessionId, flag);
    }

    try {
      if (flag !== null) {
        flagApplication ??= applyIdentityFlag(ctx, sessionId, flag);
        await flagApplication;
        entry = latestIdentityEntry(sessionManager.getBranch());
      }
      return { entryId: entry?.id, data: readSessionIdentity(entry) };
    } catch (cause) {
      const recovery =
        flag === null
          ? 'Repair the session entry and restart, or start with a replacement --identity.'
          : 'Fix the identity file, then run /reload or restart.';
      failPrompt(
        ctx,
        new Error(`Could not load the Sandpiper identity: ${errorMessage(cause)}. ${recovery}`, { cause }),
      );
    }
  };

  pi.on('session_start', async (_event, ctx) => {
    resetPromptContributionListener();
    unsubscribePromptContributions = pi.events.on(SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL, (payload) => {
      promptContributions.add(payload);
    });
    await getIdentity(ctx);
  });

  pi.on('session_tree', async (_event, ctx) => {
    lastKnownSystemPrompt = undefined;
    await getIdentity(ctx);
  });

  pi.on('session_shutdown', () => {
    resetPromptContributionListener();
  });

  const reportIdentityError = async (ctx: ExtensionContext): Promise<boolean> => {
    try {
      await getIdentity(ctx);
      return false;
    } catch (error) {
      if (ctx.mode === 'tui') ctx.ui.notify(errorMessage(error), 'error');
      return true;
    }
  };

  pi.on('input', async (_event, ctx) => {
    if (await reportIdentityError(ctx)) return { action: 'handled' };
  });

  pi.on('session_before_compact', async (_event, ctx) => {
    if (await reportIdentityError(ctx)) return { cancel: true };
  });

  pi.on('session_before_tree', async (event, ctx) => {
    if (event.preparation.userWantsSummary && (await reportIdentityError(ctx))) return { cancel: true };
  });

  const buildEffectiveSystemPrompt = async (ctx: ExtensionContext, systemPromptOptions: BuildSystemPromptOptions) => {
    const resolvedIdentity = await getIdentity(ctx);
    const sessionStartDate = getOrCreateSessionStartDate(pi, ctx.sessionManager.getEntries());
    const skillToolExposure = pi.getAllTools().find((tool) => tool.name === SKILL_TOOL_NAME)?.exposure;
    const { cwd } = ctx;
    if (!systemPromptOptions.customPrompt) {
      if (credentialSources) {
        initialCredentials ??= (async () => ({
          githubBotName: await credentialSources.githubBotName?.(ctx),
          onePasswordEnvironmentLoaded: credentialSources.onePasswordEnvironmentLoaded?.(),
        }))();
      }
      versionControl ??= detectVersionControl(cwd);
      userProfile ??= readSandpiperUserProfile({ agentDir: getAgentDir() });
      templates ??= loadSystemPromptTemplates();
    }
    const prompt = await buildSandpiperStartupPrompt({
      versionControl,
      userProfile,
      agentDir: getAgentDir(),
      cwd,
      systemPromptOptions,
      identityContent: resolvedIdentity.data?.text,
      identityPath: resolvedIdentity.data?.path,
      appendSystemPromptParts: diagnosticCommand?.appendSystemPromptParts?.(),
      skillToolExposure,
      templates,
      sessionStartDate,
      credentials: await initialCredentials,
      dumpSystemPrompt,
    });
    return {
      prompt,
      skillToolExposure,
      identityEntryId: resolvedIdentity.entryId,
      sources: { identity: resolvedIdentity.data?.path },
    };
  };

  const applyResolvedContributions = async (systemPrompt: RenderedText) => {
    const resolvedContributions = await promptContributions.resolve();
    return applyPromptContributions(systemPrompt, resolvedContributions);
  };

  if (diagnosticCommand) {
    pi.registerFlag('json', {
      type: 'boolean',
      description: 'Emit the system prompt diagnostic as JSON with source metadata',
      default: false,
    });
    pi.registerCommand(diagnosticCommand.commandName, {
      handler: async (_args, ctx) => {
        const result = await buildEffectiveSystemPrompt(ctx, ctx.getSystemPromptOptions());
        const finalSystemPrompt =
          result.prompt === undefined ? ctx.getSystemPrompt() : (await applyResolvedContributions(result.prompt)).text;
        await diagnosticCommand.onPrompt(finalSystemPrompt, result.sources);
      },
    });
  }

  if (dumpSystemPrompt) {
    // Dump at request time rather than in before_agent_start, so the output includes the sections
    // Pi renders after Sandpiper's prompt (tools, rules, cwd, and extension sections).
    let dumped = false;
    pi.on('context_with_system', (event, ctx) => {
      if (dumped || ctx.signal?.aborted) return;
      dumped = true;
      console.error('system prompt:\n', getCurrentSystemPrompt(event.messages));
      ctx.shutdown();
      // ctx.shutdown() only exits reliably in modes that wire a real shutdown
      // handler (tui, rpc). Pi's print mode -- forced whenever stdin/stdout
      // isn't a TTY, i.e. every headless/scripted/CI invocation -- never
      // registers one, so shutdown() silently no-ops there and execution
      // would otherwise fall through into a real agent turn. Hard-exit
      // shortly after as a fallback for that case; harmless when shutdown()
      // already worked, since the process is gone before this fires.
      setTimeout(() => process.exit(0), 200);
    });
  }

  pi.on('before_agent_start', async (event, ctx) => {
    try {
      const result = await buildEffectiveSystemPrompt(ctx, event.systemPromptOptions);
      if (result.prompt === undefined) {
        return;
      }

      const preamble = await applyResolvedContributions(result.prompt);
      diagnosticCommand?.onPreamble?.(preamble);
      const finalSystemPrompt = preamble.text;

      if (lastIdentityEntryId !== result.identityEntryId) {
        lastIdentityEntryId = result.identityEntryId;
        lastKnownSystemPrompt = undefined;
      }
      lastKnownSystemPrompt ??= finalSystemPrompt;
      if (lastKnownSystemPrompt !== finalSystemPrompt) {
        const outFilePath = normalize(join(homedir(), `${Date.now()}-CHANGED-SYSPROMPT.diff`));
        ctx.ui.notify(`unexpected system prompt change! Check ${outFilePath}`, 'warning');

        appendFileSync(
          outFilePath,
          `${createTwoFilesPatch('previousPrompt', 'newPrompt', lastKnownSystemPrompt, finalSystemPrompt)}`,
          { encoding: 'utf8' },
        );
      }

      // Own the prompt through Pi's custom base prompt so the transcript records it; a returned
      // systemPrompt would apply to this run only and leave /export on Pi's default. Sandpiper
      // renders these inputs itself, so Pi must not render them again. Sandpiper renders skills
      // only when the model can reach the skill tool; otherwise Pi's skills section stays.
      const options = event.systemPromptOptions;
      options.customPrompt = finalSystemPrompt;
      options.appendSystemPrompt = '';
      options.contextFiles = [];
      const { selectedTools, hiddenTools } = options;
      if (
        skillToolReachability({ selectedTools, hiddenTools, skillToolExposure: result.skillToolExposure }) !== undefined
      ) {
        options.skills = [];
      }
    } catch (error) {
      ctx.abort();
      failPrompt(ctx, error);
    }
  });
}

export function registerSessionContinuityHooks(pi: ExtensionAPI): void {
  pi.on('session_start', async (_event, ctx) => {
    setSandpiperSessionEnv(process.env, {
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
    });
  });
}
