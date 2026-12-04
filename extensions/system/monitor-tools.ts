import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  MAX_MONITOR_ID_LENGTH,
  MAX_MONITOR_MESSAGE_LENGTH,
  MAX_MONITOR_TIME_LENGTH,
  MIN_MONITOR_INTERVAL_MS,
  MonitorInputError,
  type MonitorScheduler,
} from '../../packages/core/src/monitor-scheduler.js';
import { type MonitorToolOutcome, renderMonitorToolOutcome } from './monitor-outcome.js';

interface MonitorTools {
  readonly scheduler: () => MonitorScheduler;
  readonly discard: (id: string) => void;
}

const idSchema = Type.String({ minLength: 1, maxLength: MAX_MONITOR_ID_LENGTH });
const timeOptions = { minLength: 1, maxLength: MAX_MONITOR_TIME_LENGTH };

function monitorToolResult(signal: AbortSignal | undefined, id: string | undefined, run: () => MonitorToolOutcome) {
  signal?.throwIfAborted();
  let outcome: MonitorToolOutcome;
  try {
    outcome = run();
  } catch (error) {
    if (!(error instanceof MonitorInputError)) throw error;
    const boundedId = id !== undefined && id.length <= MAX_MONITOR_ID_LENGTH && id.trim() ? id : undefined;
    outcome = {
      domain: 'monitor',
      kind: 'invalid',
      reason: error.message,
      ...(boundedId === undefined ? {} : { id: boundedId }),
    };
  }
  return {
    content: [{ type: 'text' as const, text: renderMonitorToolOutcome(outcome) }],
    details: outcome,
    isError: outcome.kind === 'invalid' || outcome.kind === 'not-found' || outcome.kind === 'not-active',
  };
}

export function registerMonitorTools(pi: ExtensionAPI, { scheduler, discard }: MonitorTools): void {
  pi.registerTool({
    name: 'set_reminder',
    label: 'Set Reminder',
    description:
      'Schedule an automatic reminder in this session. Set exactly one of after, at, or every. ' +
      'Durations are positive integers with ms, s, m, h, or d (for example 5m). Cancel with stop_monitor.',
    promptSnippet: 'Schedule a one-time or repeating reminder that wakes you up',
    parameters: Type.Object(
      {
        id: idSchema,
        after: Type.Optional(Type.String({ ...timeOptions, description: 'Delay before one reminder' })),
        at: Type.Optional(Type.String({ ...timeOptions, description: 'Absolute ISO timestamp with a time zone' })),
        every: Type.Optional(
          Type.String({
            ...timeOptions,
            description: `Interval between repeating reminders, at least ${MIN_MONITOR_INTERVAL_MS}ms`,
          }),
        ),
        deadline: Type.String({
          ...timeOptions,
          description: 'Duration from now to expiry; must not be earlier than the first reminder',
        }),
        message: Type.Optional(Type.String({ maxLength: MAX_MONITOR_MESSAGE_LENGTH })),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, input, signal) {
      return monitorToolResult(signal, input.id, () => {
        const monitor = scheduler().setReminder(input);
        discard(monitor.id);
        return { domain: 'monitor', kind: 'registered', monitor };
      });
    },
  });

  pi.registerTool({
    name: 'list_monitors',
    label: 'List Monitors',
    description:
      'List active and recently finished reminders, or pass an ID to see one reminder and its recent events.',
    promptSnippet: 'List reminders or inspect a reminder by ID',
    exposure: 'deferred',
    parameters: Type.Object({ id: Type.Optional(idSchema) }, { additionalProperties: false }),
    async execute(_toolCallId, { id }, signal) {
      return monitorToolResult(signal, id, () => {
        if (id === undefined) return { domain: 'monitor', kind: 'listed', monitors: scheduler().listMonitors() };
        const monitor = scheduler().listMonitors(id);
        return monitor === undefined
          ? { domain: 'monitor', kind: 'not-found', id }
          : { domain: 'monitor', kind: 'details', monitor };
      });
    },
  });

  pi.registerTool({
    name: 'stop_monitor',
    label: 'Stop Monitor',
    description: 'Cancel an active reminder by ID. It will not wake you up again.',
    promptSnippet: 'Cancel an active reminder by ID',
    exposure: 'deferred',
    parameters: Type.Object({ id: idSchema }, { additionalProperties: false }),
    async execute(_toolCallId, { id }, signal) {
      return monitorToolResult(signal, id, () => {
        const monitor = scheduler().stopMonitor(id);
        if (monitor === undefined) return { domain: 'monitor', kind: 'not-active', id };
        discard(monitor.id);
        return { domain: 'monitor', kind: 'stopped', monitor };
      });
    },
  });
}
