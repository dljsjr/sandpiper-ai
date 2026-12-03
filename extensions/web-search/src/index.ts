/**
 * Pi extension entry point for web-search.
 * Thin glue layer — delegates all logic to framework-independent modules.
 * Mirrors the web-fetch extension's structure and adapter-injection pattern.
 */

import type { AgentToolResult, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { Host } from '../../../packages/core/src/host.js';
import { createSearchAdapterSelector } from './adapter-selection.js';
import {
  PARAM_COUNT_DESC,
  PARAM_QUERY_DESC,
  TOOL_DESCRIPTION,
  TOOL_LABEL,
  TOOL_NAME,
  TOOL_PROMPT_GUIDELINES,
  TOOL_PROMPT_SNIPPET,
} from './tool-metadata.js';
import { executeWebSearchTool as defaultExecuteWebSearchTool, type WebSearchToolDetails } from './tool-operation.js';
import { MAX_RESULT_COUNT, type SearchAdapter } from './types.js';

export interface WebSearchExtensionDependencies {
  readonly agentDir: string;
  readonly host: Pick<Host, 'env' | 'run' | 'fetch'>;
  readonly selectAdapter?: ReturnType<typeof createSearchAdapterSelector>;
  /** Override the search provider. Defaults to Brave when a key resolves, else the no-key fallback. */
  readonly adapter?: SearchAdapter;
  readonly executeWebSearchTool?: typeof defaultExecuteWebSearchTool;
}

export default function init(pi: ExtensionAPI, dependencies: WebSearchExtensionDependencies) {
  const selectAdapter = dependencies.selectAdapter ?? createSearchAdapterSelector(dependencies.host);
  let adapter: Promise<SearchAdapter> | undefined;
  const getAdapter = (ctx: ExtensionContext) => {
    if (dependencies.adapter) return dependencies.adapter;
    adapter ??= selectAdapter({
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
      agentDir: dependencies.agentDir,
    });
    return adapter;
  };
  const executeWebSearchTool = dependencies.executeWebSearchTool ?? defaultExecuteWebSearchTool;

  pi.registerTool({
    name: TOOL_NAME,
    label: TOOL_LABEL,
    exposure: 'deferred',
    description: TOOL_DESCRIPTION,
    promptSnippet: TOOL_PROMPT_SNIPPET,
    promptGuidelines: TOOL_PROMPT_GUIDELINES,
    parameters: Type.Object({
      query: Type.String({ description: PARAM_QUERY_DESC }),
      count: Type.Optional(Type.Integer({ description: PARAM_COUNT_DESC, minimum: 1, maximum: MAX_RESULT_COUNT })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<WebSearchToolDetails>> {
      return executeWebSearchTool(await getAdapter(ctx), { query: params.query, count: params.count });
    },
  });
}
