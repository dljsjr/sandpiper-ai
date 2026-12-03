import { appendFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  BuildSystemPromptOptions,
  CustomEntry,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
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
import type { IdentityOutcome } from './identity-outcome.js';
import {
  applyPromptContributions,
  SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL,
  SandpiperPromptContributionCollector,
} from './prompt-contributions.js';
import type { Reporter } from './reporter.js';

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

interface ResolvedIdentity {
  readonly entryId?: string;
  readonly data?: SessionIdentityEntryData;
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

export interface IdentityProcessState {
  firstSessionId?: string;
  readonly flagsBySession: Map<string, string | null>;
  readonly reportedPrintFailures: Set<string>;
}

export function createIdentityProcessState(): IdentityProcessState {
  return { flagsBySession: new Map(), reportedPrintFailures: new Set() };
}

function isPrintMode(ctx: ExtensionContext): boolean {
  return ctx.mode === 'print' || ctx.mode === 'json';
}

export interface CredentialPromptSources {
  githubBotName?: (ctx: ExtensionContext) => Promise<string | undefined>;
  onePasswordEnvironmentLoaded?: () => boolean;
}

export interface StartupPromptHookOptions {
  readonly agentDir: string;
  /** The directory for the diff of an unexpected system prompt change. Without it, Sandpiper writes no diff. */
  readonly promptChangeDiffDir: string | undefined;
  readonly diagnosticCommand?: StartupPromptDiagnosticCommand;
  readonly identityState?: IdentityProcessState;
  readonly credentialSources?: CredentialPromptSources;
  readonly setExitCode: (code: number) => void;
  readonly reporter: Reporter;
}

export function registerStartupPromptHooks(pi: ExtensionAPI, options: StartupPromptHookOptions): void {
  const { agentDir, promptChangeDiffDir, diagnosticCommand, credentialSources, setExitCode, reporter } = options;

  function markPromptFailed(ctx: ExtensionContext): void {
    if (isPrintMode(ctx)) setExitCode(1);
  }
  const identityState = options.identityState ?? createIdentityProcessState();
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
    identityState.flagsBySession.set(sessionId, null);
  };

  const resolveIdentity = async (ctx: ExtensionContext): Promise<ResolvedIdentity | IdentityOutcome> => {
    const { sessionManager } = ctx;
    const sessionId = sessionManager.getSessionId();
    identityState.firstSessionId ??= sessionId;
    const branch = sessionManager.getBranch();
    let entry = latestIdentityEntry(branch);
    let flag = identityState.flagsBySession.get(sessionId);
    if (flag === undefined) {
      const argument = pi.getFlag('identity');
      const unanswered = !entry && !branch.some((item) => item.type === 'message' && item.message.role === 'assistant');
      flag =
        (sessionId === identityState.firstSessionId || unanswered) &&
        typeof argument === 'string' &&
        argument.length > 0
          ? argument
          : null;
      identityState.flagsBySession.set(sessionId, flag);
    }

    if (flag !== null) {
      try {
        flagApplication ??= applyIdentityFlag(ctx, sessionId, flag);
        await flagApplication;
      } catch (cause) {
        return {
          domain: 'identity',
          level: 'error',
          kind: 'flag-unreadable',
          recovery: 'reload-or-restart',
          flag,
          cause: {
            message: errorMessage(cause),
            code: isRecord(cause) && typeof cause.code === 'string' ? cause.code : undefined,
          },
        };
      }
      entry = latestIdentityEntry(sessionManager.getBranch());
    }
    if (!entry) return {};
    const data = parseSessionIdentity(entry.data);
    if (data) return { entryId: entry.id, data };
    return {
      domain: 'identity',
      level: 'error',
      kind: 'saved-entry-invalid',
      recovery: 'restart-or-replace',
      entryId: entry.id,
    };
  };

  const getIdentity = async (ctx: ExtensionContext): Promise<ResolvedIdentity | undefined> => {
    const result = await resolveIdentity(ctx);
    if (!('kind' in result)) return result;
    if (isPrintMode(ctx)) {
      // Both startup and input can encounter the same failure in one invocation.
      const failureKey = JSON.stringify([ctx.sessionManager.getSessionId(), result]);
      if (identityState.reportedPrintFailures.has(failureKey)) return;
      identityState.reportedPrintFailures.add(failureKey);
      setExitCode(1);
    }
    reporter.report(ctx, result);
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

  pi.on('input', async (_event, ctx) => {
    if (!(await getIdentity(ctx))) return { action: 'handled' };
  });

  pi.on('session_before_compact', async (_event, ctx) => {
    if (!(await getIdentity(ctx))) return { cancel: true };
  });

  pi.on('session_before_tree', async (event, ctx) => {
    if (event.preparation.userWantsSummary && !(await getIdentity(ctx))) return { cancel: true };
  });

  const buildEffectiveSystemPrompt = async (
    ctx: ExtensionContext,
    systemPromptOptions: BuildSystemPromptOptions,
    resolvedIdentity: ResolvedIdentity,
  ) => {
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
      userProfile ??= readSandpiperUserProfile({ agentDir });
      templates ??= loadSystemPromptTemplates();
    }
    const prompt = buildSandpiperStartupPrompt({
      versionControl,
      userProfile,
      agentDir,
      cwd,
      systemPromptOptions,
      identityContent: resolvedIdentity.data?.text,
      identityPath: resolvedIdentity.data?.path,
      appendSystemPromptParts: diagnosticCommand?.appendSystemPromptParts?.(),
      skillToolExposure,
      templates,
      sessionStartDate,
      credentials: await initialCredentials,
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
        const identity = await getIdentity(ctx);
        if (!identity) return;
        const result = await buildEffectiveSystemPrompt(ctx, ctx.getSystemPromptOptions(), identity);
        const finalSystemPrompt =
          result.prompt === undefined ? ctx.getSystemPrompt() : (await applyResolvedContributions(result.prompt)).text;
        await diagnosticCommand.onPrompt(finalSystemPrompt, result.sources);
      },
    });
  }

  pi.on('before_agent_start', async (event, ctx) => {
    try {
      const identity = await getIdentity(ctx);
      if (!identity) {
        ctx.abort();
        return;
      }
      const result = await buildEffectiveSystemPrompt(ctx, event.systemPromptOptions, identity);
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
        if (promptChangeDiffDir === undefined) {
          ctx.ui.notify('unexpected system prompt change!', 'warning');
        } else {
          const outFilePath = join(promptChangeDiffDir, `${Date.now()}-CHANGED-SYSPROMPT.diff`);
          ctx.ui.notify(`unexpected system prompt change! Check ${outFilePath}`, 'warning');
          appendFileSync(
            outFilePath,
            createTwoFilesPatch('previousPrompt', 'newPrompt', lastKnownSystemPrompt, finalSystemPrompt),
            { encoding: 'utf8' },
          );
        }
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
      markPromptFailed(ctx);
      throw error;
    }
  });
}

export function registerSessionContinuityHooks(pi: ExtensionAPI, sessionEnv: NodeJS.ProcessEnv): void {
  pi.on('session_start', async (_event, ctx) => {
    setSandpiperSessionEnv(sessionEnv, {
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
    });
  });
}
