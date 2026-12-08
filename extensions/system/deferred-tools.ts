// Deferred tools are registered but not declared to the model until `tool_search` loads them. Pi's
// tools section lists the ones not loaded yet (Sandpiper's local Pi patch renders the block from
// `systemPromptOptions.deferredTools`), and `tool_search` must be active to load them.
import {
  type ExtensionAPI,
  type ExtensionContext,
  isMcpToolName,
  type ToolInfo,
} from '@earendil-works/pi-coding-agent';

import { TOOL_SEARCH_TOOL_NAME } from './deferred-tool-outcome.js';
import type { Reporter } from './reporter.js';

type DeferredToolInfo = Pick<ToolInfo, 'name' | 'exposure' | 'reachesTools'>;

/**
 * Names of the deferred tools the tools section lists, sorted so the prompt stays stable. MCP tools
 * are left out: Pi lists their servers under `<codemode>` or `<mcp_servers>` instead.
 */
function deferredToolNames(tools: readonly DeferredToolInfo[]): string[] {
  return tools
    .filter((tool) => tool.exposure === 'deferred' && !isMcpToolName(tool.name))
    .map((tool) => tool.name)
    .sort();
}

interface DeferredToolPlan {
  readonly deferred: string[];
  readonly action?:
    | { readonly kind: 'activate'; readonly tools: string[] }
    | { readonly kind: 'warn'; readonly unreachable: readonly string[] };
}

export function planDeferredTools(tools: readonly DeferredToolInfo[], active: readonly string[]): DeferredToolPlan {
  const deferred = deferredToolNames(tools);
  if (deferred.length === 0 || active.includes(TOOL_SEARCH_TOOL_NAME)) return { deferred };
  // As in Pi's MCP extension, only the discovery tool declares its reach through reachesTools.
  if (tools.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME && tool.reachesTools)) {
    return { deferred, action: { kind: 'activate', tools: [...active, TOOL_SEARCH_TOOL_NAME] } };
  }
  const unreachable = deferred.filter((name) => !active.includes(name));
  return unreachable.length === 0 ? { deferred } : { deferred, action: { kind: 'warn', unreachable } };
}

export function registerDeferredToolHooks(pi: ExtensionAPI, reporter: Reporter): void {
  let warnedUnreachable = false;

  const refreshDeferredTools = (ctx: ExtensionContext): string[] => {
    const { deferred, action } = planDeferredTools(pi.getAllTools(), pi.getActiveTools());
    if (action?.kind === 'activate') {
      pi.setActiveTools(action.tools);
    } else if (action?.kind === 'warn' && !warnedUnreachable) {
      warnedUnreachable = true;
      reporter.report(ctx, {
        domain: 'deferred-tools',
        kind: 'unreachable',
        level: 'warning',
        tools: action.unreachable,
      });
    }
    return deferred;
  };

  pi.on('session_start', (_event, ctx) => {
    refreshDeferredTools(ctx);
  });

  // A separate handler from the startup prompt hook, so the list is set under a user's custom
  // prompt too. Pi re-renders it against the active tools before every call of the run.
  pi.on('before_agent_start', (event, ctx) => {
    event.systemPromptOptions.deferredTools = refreshDeferredTools(ctx);
  });
}
