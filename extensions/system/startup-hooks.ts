import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createIdentityProcessState, type IdentityProcessState, registerIdentityHooks } from 'pi-identity';
import {
  type StartupPromptHookOptions as PromptHookOptions,
  registerStartupPromptHooks as registerPromptHooks,
} from 'pi-system-prompt-ext/startup-hooks';
import { setSandpiperSessionEnv } from '../../packages/core/src/session-continuity.js';
import { loadSystemPromptTemplates } from '../../packages/core/src/system-prompt.js';
import type { Reporter } from './reporter.js';

export interface StartupPromptHookOptions extends Omit<PromptHookOptions, 'getIdentity' | 'reporter'> {
  readonly identityState?: IdentityProcessState;
  readonly reporter: Reporter;
}

export function registerStartupPromptHooks(pi: ExtensionAPI, options: StartupPromptHookOptions): void {
  const { identityState = createIdentityProcessState(), host, reporter, startupPrompt, ...prompt } = options;
  const getIdentity = registerIdentityHooks(pi, { host, reporter, identityState });
  registerPromptHooks(pi, {
    ...prompt,
    host,
    reporter,
    getIdentity,
    startupPrompt: { ...startupPrompt, loadTemplates: startupPrompt?.loadTemplates ?? loadSystemPromptTemplates },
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
