import type { Api, Model } from '@earendil-works/pi-ai';
import type {
  AgentActivityOutcome,
  BeforeAgentStartEventResult,
  ContextUsage,
  CustomMessageEntryDraft,
  ExtensionAPI,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';
import {
  escapeXml,
  formatSystemNotification,
  SystemNotificationSourceType,
} from '../../packages/core/src/system-notification.js';
import { isRecord } from '../../packages/core/src/utils.js';

const CONTEXT_USAGE_CUSTOM_TYPE = 'sandpiper:context-usage';
const MODEL_CUSTOM_TYPE = 'sandpiper:model';
const CONTEXT_USAGE_STEP = 10;
const CONTEXT_USAGE_ALERT_PERCENT = 80;
const CONTEXT_USAGE_ALERT =
  "Context usage is above 80%. Make sure you've persisted anything you don't want to forget before continuing your current work.";

interface ContextUsageReportV1 {
  readonly version: 1;
  readonly percentUsed: number;
  readonly tokensUsed: number;
  readonly contextWindow: number;
}

type ModelIdentity = Pick<Model<Api>, 'provider' | 'id' | 'name'>;

interface ModelReportV1 extends ModelIdentity {
  readonly version: 1;
}

type ModelMessage = NonNullable<BeforeAgentStartEventResult['message']> & { readonly details: ModelReportV1 };

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}

function stepOf(percentUsed: number): number {
  return Math.floor(percentUsed / CONTEXT_USAGE_STEP) * CONTEXT_USAGE_STEP;
}

// A compaction's summary may drop earlier reports, so both reports start over after one.
function lastReport<T>(
  branch: readonly SessionEntry[],
  customType: string,
  parse: (details: unknown) => T | undefined,
): T | undefined {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry?.type === 'compaction') return undefined;
    if (entry?.type === 'custom_message' && entry.customType === customType) {
      const report = parse(entry.details);
      if (report !== undefined) return report;
    }
  }
  return undefined;
}

function parseUsageReport(details: unknown): number | undefined {
  if (!isRecord(details)) return;
  const { version, percentUsed } = details;
  return version === 1 && typeof percentUsed === 'number' ? percentUsed : undefined;
}

function parseModelReport(details: unknown): Pick<ModelIdentity, 'provider' | 'id'> | undefined {
  if (!isRecord(details)) return;
  const { version, provider, id } = details;
  return version === 1 && typeof provider === 'string' && typeof id === 'string' ? { provider, id } : undefined;
}

// Read reports from the session branch to survive reload and resume and follow /tree. Only a
// compaction re-arms reports: readings that dip after an abort do not.
export function contextUsageEntry(
  outcome: AgentActivityOutcome,
  usage: ContextUsage | undefined,
  branch: readonly SessionEntry[],
): (CustomMessageEntryDraft & { readonly details: ContextUsageReportV1 }) | undefined {
  if (outcome !== 'completed' || !usage || usage.percent === null || usage.tokens === null) return;

  const percentUsed = Math.floor(usage.percent);
  const step = stepOf(percentUsed);
  const previous = lastReport(branch, CONTEXT_USAGE_CUSTOM_TYPE, parseUsageReport);
  const previousStep = previous === undefined ? 0 : stepOf(previous);
  if (step < CONTEXT_USAGE_STEP || step <= previousStep) return;

  const element = `<contextUsage percentUsed="${percentUsed}" tokensLeft="${formatTokenCount(Math.max(0, usage.contextWindow - usage.tokens))}" contextWindow="${formatTokenCount(usage.contextWindow)}"/>`;
  const alert =
    step >= CONTEXT_USAGE_ALERT_PERCENT && previousStep < CONTEXT_USAGE_ALERT_PERCENT
      ? `\n${formatSystemNotification({ sourceType: SystemNotificationSourceType.Harness, sourceId: 'system', instructions: CONTEXT_USAGE_ALERT })}`
      : '';
  const details: ContextUsageReportV1 = {
    version: 1,
    percentUsed,
    tokensUsed: usage.tokens,
    contextWindow: usage.contextWindow,
  };
  return {
    type: 'custom_message',
    customType: CONTEXT_USAGE_CUSTOM_TYPE,
    content: element + alert,
    display: false,
    details,
  };
}

export function modelMessage(
  model: ModelIdentity | undefined,
  branch: readonly SessionEntry[],
): ModelMessage | undefined {
  if (!model) return;
  const previous = lastReport(branch, MODEL_CUSTOM_TYPE, parseModelReport);
  if (previous?.provider === model.provider && previous.id === model.id) return;

  const { provider, id, name } = model;
  return {
    customType: MODEL_CUSTOM_TYPE,
    content: `<model provider="${escapeXml(provider)}" id="${escapeXml(id)}" name="${escapeXml(name)}"/>`,
    display: false,
    details: { version: 1, provider, id, name },
  };
}

export function registerContextManagementHooks(pi: Pick<ExtensionAPI, 'on'>) {
  pi.on('turn_end', (event, ctx) => {
    const entry = contextUsageEntry(event.outcome, ctx.getContextUsage(), ctx.sessionManager.getBranch());
    // A turn_end entry rides along with the run's next model request and, after the run's last
    // response, waits in history without starting another request.
    if (entry) return { entries: [...event.entries, entry] };
  });

  pi.on('before_agent_start', (_event, ctx) => {
    const message = modelMessage(ctx.model, ctx.sessionManager.getBranch());
    if (message) return { message };
  });
}
