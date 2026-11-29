import { resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { emitSecretMask, type SecretEventBus } from '../../packages/core/src/secret-channel.js';
import { exchangeInstallationToken, parseAppKey } from './app.js';
import {
  type GitHubIdentity,
  GitHubIdentityError,
  identityCacheKey,
  parseGitHubIdentity,
  parseIdentityPath,
  readIdentityFile,
  resolveIdentitySecret,
} from './identity.js';
import { activateVersionControl, checkVersionControlRequirements, publishToken, retryStaleKeyCleanup } from './vcs.js';

const FLAG = 'github-identity';
const ENTRY_TYPE = 'sandpiper:github-identity';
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
  readonly checkExpiry: () => void;
  readonly dispose: () => string | undefined;
}

const identities = new Map<string, CachedIdentity>();
const notLoaded = Symbol('not yet loaded');

function isOffline(): boolean {
  return /^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? '');
}

function readSettings(pi: ExtensionAPI): unknown {
  const settings = pi.getSettings();
  return 'github' in settings ? settings.github : undefined;
}

async function readKeys(events: SecretEventBus, identity: GitHubIdentity, cwd: string): Promise<CachedIdentity> {
  const [privateKey, signingKey] = await Promise.all([
    resolveIdentitySecret(events, APP_KEY_MASK, identity.privateKeyRef, cwd),
    resolveIdentitySecret(events, SIGNING_KEY_MASK, identity.signingKeyRef, cwd),
  ]);
  return { privateKey, signingKey, appKey: parseAppKey(privateKey) };
}

async function activateIdentity(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  identity: GitHubIdentity,
  lifetime: AbortSignal,
  onExpired: () => void,
): Promise<ActiveIdentity> {
  checkVersionControlRequirements(ctx.cwd);
  const controller = new AbortController();
  const signal = AbortSignal.any([lifetime, controller.signal]);
  const key = identityCacheKey(identity, ctx.cwd);
  const cached = identities.get(key);
  const liveToken = cached?.token && cached.token.expiresAt > Date.now() ? cached.token : undefined;
  if (!liveToken && isOffline())
    throw new GitHubIdentityError('A GitHub identity cannot start offline without a cached token.');

  const material = cached ?? (await readKeys(pi.events, identity, ctx.cwd));
  signal.throwIfAborted();
  if (cached) {
    emitSecretMask(pi.events, APP_KEY_MASK, cached.privateKey);
    emitSecretMask(pi.events, SIGNING_KEY_MASK, cached.signingKey);
  }
  const mint = async () => {
    const token = await exchangeInstallationToken(identity, material.appKey, pi.events, signal, material.token);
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
    if (!signal.aborted && token.expiresAt <= Date.now()) onExpired();
  };
  const scheduleRefresh = (delay: number) => {
    if (isOffline()) return;
    refreshTimer = setTimeout(() => void refresh(), delay);
    refreshTimer.unref();
  };
  const scheduleTokenTimers = () => {
    const remaining = token.expiresAt - Date.now();
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(checkExpiry, remaining);
    expiryTimer.unref();
    scheduleRefresh(Math.max(1_000, remaining - REFRESH_WINDOW));
  };
  const refresh = async () => {
    if (isOffline() || signal.aborted) return;
    try {
      const replacement = await mint();
      if (signal.aborted) return;
      token = replacement;
      publishToken(token.value);
      scheduleTokenTimers();
    } catch {
      if (signal.aborted) return;
      scheduleRefresh(REFRESH_RETRY_DELAY);
      ctx.ui.notify('Could not refresh the GitHub App token. Sandpiper will retry in one minute.', 'warning');
    }
  };
  scheduleTokenTimers();
  return {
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
  diagnostic = false,
}: {
  readonly diagnostic?: boolean;
} = {}): ExtensionFactory {
  let firstSessionId: string | undefined;
  const appliedSessions = new Set<string>();
  const warnings = new Set<string>();
  return (pi) => {
    pi.registerFlag(FLAG, { type: 'string', description: 'GitHub App identity JSON file. Saved with the session.' });
    if (diagnostic) return;

    const lifetime = new AbortController();
    let loadedPath: string | undefined | typeof notLoaded = notLoaded;
    let active: ActiveIdentity | undefined;
    let transition: Promise<void> | undefined;
    let started = false;
    let failed = false;

    const disposeActive = () => {
      const warning = active?.dispose();
      active = undefined;
      if (warning) warnings.add(warning);
    };
    const notifyCleanup = (ctx: ExtensionContext) => {
      if (warnings.size === 0) return;
      ctx.ui.notify([...warnings].join(' '), 'warning');
      warnings.clear();
    };
    const fail = (
      ctx: ExtensionContext,
      slug: string | undefined,
      action: 'could not start' | 'stopped',
      reason: string,
    ) => {
      failed = true;
      disposeActive();
      const label = slug === undefined ? 'GitHub identity' : `GitHub identity "${slug}"`;
      ctx.ui.notify(
        [`${label} ${action}: ${reason} Git and gh will use their normal credentials.`, ...warnings].join(' '),
        'error',
      );
      warnings.clear();
    };
    const beginTransition = (run: () => Promise<void>) => {
      transition = run().finally(() => {
        transition = undefined;
      });
    };
    const reconcile = async (ctx: ExtensionContext) => {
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
          active = await activateIdentity(pi, ctx, parsed, lifetime.signal, () => {
            fail(ctx, parsed.appSlug, 'stopped', 'The GitHub App token expired.');
          });
        }
        loadedPath = path;
        notifyCleanup(ctx);
      } catch (error) {
        if (lifetime.signal.aborted) return;
        const reason = error instanceof GitHubIdentityError ? error.message : 'Could not prepare the GitHub identity.';
        fail(ctx, identity?.appSlug, 'could not start', reason);
      }
    };

    const gate = (ctx: ExtensionContext) => {
      active?.checkExpiry();
      if (!transition && !failed && !lifetime.signal.aborted) beginTransition(() => reconcile(ctx));
      return transition;
    };

    pi.on('session_start', (_event, ctx) => {
      if (started && failed) {
        failed = false;
        loadedPath = notLoaded;
      }
      started = true;
      return gate(ctx);
    });
    pi.on('session_tree', (_event, ctx) => gate(ctx));
    pi.on('before_agent_start', (_event, ctx) => gate(ctx));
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
