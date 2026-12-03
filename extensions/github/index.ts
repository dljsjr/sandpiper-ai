import { resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { Host } from '../../packages/core/src/host.js';
import { emitSecretMask, type SecretEventBus } from '../../packages/core/src/secret-channel.js';
import {
  SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE,
  SystemNotificationSourceType,
  sendSystemNotification,
} from '../../packages/core/src/system-notification.js';
import { isRecord } from '../../packages/core/src/utils.js';
import type { Reporter } from '../system/reporter.js';
import type { CredentialPromptSources } from '../system/startup-hooks.js';
import { exchangeInstallationToken, parseAppKey } from './app.js';
import type { GitHubFailure } from './github-outcome.js';
import {
  type GitHubIdentity,
  GitHubIdentityError,
  identityCacheKey,
  parseGitHubIdentity,
  parseIdentityPath,
  readIdentityFile,
  resolveIdentitySecret,
} from './identity.js';
import { checkVersionControlRequirements, createGitHubVersionControl, publishToken } from './vcs.js';

const FLAG = 'github-identity';
const ENTRY_TYPE = 'sandpiper:github-identity';
const NOTICE_SOURCE_ID = 'github-identity';
const APP_KEY_MASK = 'GITHUB_APP_PRIVATE_KEY';
const SIGNING_KEY_MASK = 'GITHUB_SIGNING_KEY';
const REFRESH_WINDOW = 5 * 60_000;
const REFRESH_RETRY_DELAY = 60_000;

type InstallationToken = Awaited<ReturnType<typeof exchangeInstallationToken>>;

interface CachedIdentity {
  readonly privateKey: string;
  readonly appKey: ReturnType<typeof parseAppKey>;
  readonly signingKey: string;
  token?: InstallationToken;
}

interface ActiveIdentity {
  readonly botName: string;
  readonly checkExpiry: () => boolean;
  readonly dispose: () => boolean;
}

const notLoaded = Symbol('not yet loaded');

function latestVisibleBotName(ctx: ExtensionContext): string | null | undefined {
  const { messages } = ctx.sessionManager.buildSessionProjection();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'custom' || message.customType !== SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE) continue;
    const { details } = message;
    if (
      !isRecord(details) ||
      details.sourceType !== SystemNotificationSourceType.Harness ||
      details.sourceId !== NOTICE_SOURCE_ID ||
      !isRecord(details.data)
    )
      continue;
    const { credential } = details.data;
    if (!isRecord(credential) || credential.version !== 1) continue;
    if (credential.botName === null || typeof credential.botName === 'string') return credential.botName;
  }
}

function isOffline({ env }: Pick<Host, 'env'>): boolean {
  return /^(1|true|yes)$/i.test(env.PI_OFFLINE ?? '');
}

function readSettings(pi: ExtensionAPI): unknown {
  const settings = pi.getSettings();
  return 'github' in settings ? settings.github : undefined;
}

async function readKeys(
  events: SecretEventBus,
  identity: GitHubIdentity,
  cwd: string,
  { env }: Pick<Host, 'env'>,
): Promise<CachedIdentity> {
  const [privateKey, signingKey] = await Promise.all([
    resolveIdentitySecret(events, APP_KEY_MASK, identity.privateKeyRef, cwd, env),
    resolveIdentitySecret(events, SIGNING_KEY_MASK, identity.signingKeyRef, cwd, env),
  ]);
  return { privateKey, signingKey, appKey: parseAppKey(privateKey) };
}

async function activateIdentity(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  identity: GitHubIdentity,
  lifetime: AbortSignal,
  onExpired: () => void,
  host: Pick<Host, 'fetch' | 'now' | 'env'>,
  identities: Map<string, CachedIdentity>,
  activateVersionControl: ReturnType<typeof createGitHubVersionControl>['activateVersionControl'],
  reporter: Reporter,
): Promise<ActiveIdentity> {
  checkVersionControlRequirements(ctx.cwd, host);
  const controller = new AbortController();
  const signal = AbortSignal.any([lifetime, controller.signal]);
  const key = identityCacheKey(identity, ctx.cwd);
  const cached = identities.get(key);
  const liveToken = cached?.token && cached.token.expiresAt > host.now() ? cached.token : undefined;
  if (!liveToken && isOffline(host))
    throw new GitHubIdentityError('A GitHub identity cannot start offline without a cached token.');

  const material = cached ?? (await readKeys(pi.events, identity, ctx.cwd, host));
  signal.throwIfAborted();
  if (cached) {
    emitSecretMask(pi.events, APP_KEY_MASK, cached.privateKey);
    emitSecretMask(pi.events, SIGNING_KEY_MASK, cached.signingKey);
  }
  const mint = async () => {
    const token = await exchangeInstallationToken(identity, material.appKey, pi.events, signal, host, material.token);
    signal.throwIfAborted();
    material.token = token;
    return token;
  };
  let token = liveToken ?? (await mint());
  if (liveToken) emitSecretMask(pi.events, 'GH_TOKEN', liveToken.value);
  const disposeVersionControl = await activateVersionControl(
    identity,
    material.signingKey,
    token.value,
    ctx.cwd,
    signal,
  );
  identities.set(key, material);

  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const checkExpiry = () => {
    if (signal.aborted || token.expiresAt > host.now()) return false;
    onExpired();
    return true;
  };
  const scheduleRefresh = (delay: number) => {
    if (isOffline(host)) return;
    refreshTimer = setTimeout(() => void refresh(), delay);
    refreshTimer.unref();
  };
  const scheduleTokenTimers = () => {
    const remaining = token.expiresAt - host.now();
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(checkExpiry, remaining);
    expiryTimer.unref();
    scheduleRefresh(Math.max(1_000, remaining - REFRESH_WINDOW));
  };
  const refresh = async () => {
    if (isOffline(host) || signal.aborted) return;
    try {
      const replacement = await mint();
      if (signal.aborted) return;
      token = replacement;
      publishToken(token.value, host);
      scheduleTokenTimers();
    } catch {
      if (signal.aborted) return;
      scheduleRefresh(REFRESH_RETRY_DELAY);
      reporter.report(ctx, { domain: 'github', kind: 'token-refresh-failed', level: 'warning' });
    }
  };
  scheduleTokenTimers();
  return {
    botName: identity.botName,
    checkExpiry,
    dispose() {
      controller.abort();
      clearTimeout(refreshTimer);
      clearTimeout(expiryTimer);
      return disposeVersionControl();
    },
  };
}

export function createGitHubExtension({
  host,
  diagnostic = false,
  credentialPromptSources,
  reporter,
}: {
  readonly host: Pick<
    Host,
    'env' | 'pid' | 'uid' | 'tmpDir' | 'homeDir' | 'onExit' | 'isProcessAlive' | 'run' | 'fetch' | 'now'
  >;
  readonly diagnostic?: boolean;
  readonly credentialPromptSources?: CredentialPromptSources;
  readonly reporter: Reporter;
}): ExtensionFactory {
  const identities = new Map<string, CachedIdentity>();
  const { activateVersionControl, retryStaleKeyCleanup } = createGitHubVersionControl(host);
  let firstSessionId: string | undefined;
  const appliedSessions = new Set<string>();
  let keyCleanupFailed = false;
  return (pi) => {
    pi.registerFlag(FLAG, { type: 'string', description: 'GitHub App identity JSON file. Saved with the session.' });
    if (diagnostic) return;

    const lifetime = new AbortController();
    let loadedPath: string | undefined | typeof notLoaded = notLoaded;
    let active: ActiveIdentity | undefined;
    let frozenBotName: string | null | typeof notLoaded = notLoaded;
    let queuedNotice: { readonly leafId: string | null; readonly botName: string | null } | undefined;
    let transition: Promise<void> | undefined;
    let started = false;
    let failed = false;

    const disposeActive = () => {
      if (active?.dispose() === false) keyCleanupFailed = true;
      active = undefined;
    };
    const notifyCleanup = (ctx: ExtensionContext) => {
      if (!keyCleanupFailed) return;
      reporter.report(ctx, { domain: 'github', kind: 'key-cleanup-failed', level: 'warning' });
      keyCleanupFailed = false;
    };
    const reconcileVisibleIdentity = (ctx: ExtensionContext) => {
      const { sessionManager } = ctx;
      const leafId = sessionManager.getLeafId();
      const notice = queuedNotice?.leafId === leafId ? queuedNotice.botName : latestVisibleBotName(ctx);
      const visible = notice === undefined ? frozenBotName : notice;
      const botName = active?.botName ?? null;
      if (visible === notLoaded || visible === botName) return;
      sendSystemNotification(pi, {
        sourceType: SystemNotificationSourceType.Harness,
        sourceId: NOTICE_SOURCE_ID,
        instructions:
          botName === null
            ? 'The GitHub identity ended. Git and gh now use their normal credentials.'
            : `Git and gh now use the GitHub App identity ${botName}. Write only to repositories this installation token is authorized to modify. Do not change Git or jj identity, signing, or credential settings.`,
        data: { credential: { version: 1, botName } },
      });
      // A notice steered into an active run has not reached the selected branch yet.
      queuedNotice = sessionManager.getLeafId() === leafId ? { leafId, botName } : undefined;
    };
    const fail = (ctx: ExtensionContext, failure: GitHubFailure) => {
      failed = true;
      disposeActive();
      reporter.report(ctx, { domain: 'github', level: 'error', ...failure, keyCleanupFailed });
      keyCleanupFailed = false;
    };
    const beginTransition = (run: () => Promise<void>) => {
      transition = run().finally(() => {
        transition = undefined;
      });
    };
    const reconcile = async (ctx: ExtensionContext, checkVisibleIdentity: boolean) => {
      let identity: GitHubIdentity | undefined;
      try {
        const { cwd, sessionManager } = ctx;
        const sessionId = sessionManager.getSessionId();
        firstSessionId ??= sessionId;
        const branch = sessionManager.getBranch();
        const saved = branch.findLast((item) => item.type === 'custom' && item.customType === ENTRY_TYPE);
        const argument = pi.getFlag(FLAG);
        const freshSession =
          !saved && !branch.some((entry) => entry.type === 'message' && entry.message.role === 'assistant');
        const applyFlag =
          typeof argument === 'string' &&
          !appliedSessions.has(sessionId) &&
          (firstSessionId === sessionId || freshSession);
        const path = applyFlag
          ? resolve(cwd, argument)
          : saved?.type === 'custom'
            ? parseIdentityPath(saved.data)
            : undefined;
        if (!applyFlag && loadedPath === path) {
          notifyCleanup(ctx);
          return;
        }
        disposeActive();
        if (applyFlag) {
          pi.appendEntry(ENTRY_TYPE, { version: 1, path });
          appliedSessions.add(sessionId);
        }
        const config = path === undefined ? readSettings(pi) : await readIdentityFile(path, lifetime.signal);
        if (config !== undefined) {
          const parsed = parseGitHubIdentity(config);
          identity = parsed;
          active = await activateIdentity(
            pi,
            ctx,
            parsed,
            lifetime.signal,
            () => {
              fail(ctx, { kind: 'token-expired', slug: parsed.appSlug });
              reconcileVisibleIdentity(ctx);
            },
            host,
            identities,
            activateVersionControl,
            reporter,
          );
        }
        loadedPath = path;
        notifyCleanup(ctx);
      } catch (error) {
        if (lifetime.signal.aborted) return;
        const safeError = error instanceof GitHubIdentityError ? error : undefined;
        fail(ctx, {
          kind: 'activation-failed',
          slug: identity?.appSlug,
          cause: safeError?.message ?? 'Could not prepare the GitHub identity.',
          rollbackCleanupFailed: safeError?.rollbackCleanupFailed ?? false,
        });
      } finally {
        if (checkVisibleIdentity && !lifetime.signal.aborted) reconcileVisibleIdentity(ctx);
      }
    };

    const gate = (ctx: ExtensionContext, checkVisibleIdentity = false) => {
      if (lifetime.signal.aborted || active?.checkExpiry()) return transition;
      if (!transition) {
        if (!failed) beginTransition(() => reconcile(ctx, checkVisibleIdentity));
        else if (checkVisibleIdentity) reconcileVisibleIdentity(ctx);
      }
      return transition;
    };

    if (credentialPromptSources) {
      credentialPromptSources.githubBotName = async (ctx) => {
        await gate(ctx);
        active?.checkExpiry();
        const botName = active?.botName;
        frozenBotName = botName ?? null;
        return botName;
      };
    }

    pi.on('session_start', (_event, ctx) => {
      if (started && failed) {
        failed = false;
        loadedPath = notLoaded;
      }
      started = true;
      return gate(ctx, true);
    });
    pi.on('session_tree', (_event, ctx) => gate(ctx, true));
    pi.on('session_compact', (_event, ctx) => gate(ctx, true));
    pi.on('before_agent_start', (_event, ctx) => gate(ctx, true));
    pi.on('agent_settled', () => {
      queuedNotice = undefined;
    });
    pi.on('input', (_event, ctx) => gate(ctx));
    pi.on('tool_call', (_event, ctx) => gate(ctx));
    pi.on('user_bash', (_event, ctx) => gate(ctx));
    pi.on('session_before_compact', (_event, ctx) => gate(ctx));
    pi.on('session_before_tree', async (event, ctx) => {
      if (event.preparation.userWantsSummary) await gate(ctx);
    });
    pi.on('session_shutdown', async (event, ctx) => {
      lifetime.abort();
      try {
        await transition;
      } finally {
        retryStaleKeyCleanup();
        disposeActive();
        if (event.reason === 'quit') notifyCleanup(ctx);
      }
    });
  };
}
