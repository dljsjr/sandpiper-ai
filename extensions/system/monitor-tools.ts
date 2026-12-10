import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { Host } from '../../packages/core/src/host.js';
import { createMonitorIO } from '../../packages/core/src/monitor-io.js';
import {
  MAX_MONITOR_ID_LENGTH,
  MAX_MONITOR_MESSAGE_LENGTH,
  MAX_MONITOR_TIME_LENGTH,
  MIN_MONITOR_INTERVAL_MS,
  MonitorInputError,
  type MonitorScheduler,
  type MonitorSnapshot,
} from '../../packages/core/src/monitor-scheduler.js';
import { createMonitorSourceOpener } from '../../packages/core/src/monitor-source.js';
import {
  createMonitorProgram,
  MAX_MONITOR_CODE_LENGTH,
  MONITOR_SCRIPT_API,
} from '../../packages/core/src/monitor-vm.js';
import { type MonitorToolOutcome, renderMonitorToolOutcome } from './monitor-outcome.js';
import type { ScriptRegistration } from './monitor-persistence.js';
import { renderStartMonitorCall, renderStartMonitorResult } from './monitor-tool-rendering.js';

interface MonitorTools {
  readonly host: Host;
  readonly scheduler: () => MonitorScheduler;
  readonly discard: (id: string) => void;
  readonly scriptRegistered: (monitor: MonitorSnapshot, registration: ScriptRegistration) => void;
}

const idSchema = Type.String({ minLength: 1, maxLength: MAX_MONITOR_ID_LENGTH });
const timeOptions = { minLength: 1, maxLength: MAX_MONITOR_TIME_LENGTH };

async function monitorToolResult(
  signal: AbortSignal | undefined,
  id: string | undefined,
  run: () => MonitorToolOutcome | Promise<MonitorToolOutcome>,
) {
  signal?.throwIfAborted();
  let outcome: MonitorToolOutcome;
  try {
    outcome = await run();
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
    isError:
      outcome.kind === 'invalid' ||
      outcome.kind === 'not-found' ||
      outcome.kind === 'not-active' ||
      outcome.kind === 'stop-failed',
  };
}

const timerFields = {
  after: Type.Optional(Type.String({ ...timeOptions, description: 'Delay from now for a one-time trigger' })),
  at: Type.Optional(Type.String({ ...timeOptions, description: 'Absolute ISO timestamp with a time zone' })),
  every: Type.Optional(
    Type.String({ ...timeOptions, description: `Repeat interval of at least ${MIN_MONITOR_INTERVAL_MS}ms` }),
  ),
};

export const monitorSourceSchema = Type.Union([
  Type.Object({ type: Type.Literal('file'), path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  Type.Object(
    {
      type: Type.Literal('process'),
      command: Type.String({ minLength: 1 }),
      args: Type.Optional(Type.Array(Type.String())),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('sse'),
      url: Type.String({ minLength: 1 }),
      headers: Type.Optional(
        Type.Record(
          Type.String(),
          Type.Union([
            Type.String(),
            Type.Object(
              { env: Type.String({ minLength: 1 }), prefix: Type.Optional(Type.String()) },
              { additionalProperties: false },
            ),
          ]),
        ),
      ),
    },
    { additionalProperties: false },
  ),
]);

export function registerMonitorTools(
  pi: ExtensionAPI,
  { host, scheduler, discard, scriptRegistered }: MonitorTools,
): void {
  pi.registerTool({
    name: 'set_reminder',
    label: 'Set Reminder',
    description:
      'Schedule an automatic reminder in this session. Use after or at alone for a one-time reminder, or use every with repeat_for for a repeating reminder. ' +
      'Durations are positive integers with ms, s, m, h, or d (for example 5m). Cancel with stop_monitor.',
    promptSnippet: 'Schedule a one-time or repeating reminder that wakes you up',
    promptGuidelines: ['Use set_reminder instead of sleeping when you only need a timed wakeup.'],
    parameters: Type.Object(
      {
        id: idSchema,
        ...timerFields,
        repeat_for: Type.Optional(
          Type.String({
            ...timeOptions,
            description: 'Total time to repeat from now, such as 30m. Use only with every.',
          }),
        ),
        message: Type.Optional(Type.String({ maxLength: MAX_MONITOR_MESSAGE_LENGTH })),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, input, signal) {
      return monitorToolResult(signal, input.id, () => {
        const monitor = scheduler().setReminder(input);
        return { domain: 'monitor', kind: 'registered', monitor };
      });
    },
  });

  pi.registerTool({
    name: 'start_monitor',
    label: 'Start Monitor',
    exposure: 'deferred',
    promptSnippet:
      'Run an inline, bounded JavaScript handler when a timer fires or a process, file, or SSE stream emits events',
    promptGuidelines: [
      'In start_monitor handlers, return quiet() for unchanged input and done() when monitoring should stop.',
    ],
    description:
      "Choose one trigger and register one inline JavaScript handler: on('tick', ...) for after, at, or every; on('event', ...) for a source. " +
      'Registration uses simulated I/O. Each run gets a fresh QuickJS VM; only state persists. ' +
      'Use the API below. No Node APIs, agent tools, or timers.\n\n' +
      MONITOR_SCRIPT_API,
    parameters: Type.Object(
      {
        id: idSchema,
        ...timerFields,
        expires_after: Type.String({
          ...timeOptions,
          description:
            'Total monitor lifetime from now, including any wait before the first run. Not a per-run timeout. Use ms, s, m, h, or d (e.g. 1h).',
        }),
        source: Type.Optional(monitorSourceSchema),
        code: Type.String({ minLength: 1, maxLength: MAX_MONITOR_CODE_LENGTH }),
      },
      { additionalProperties: false },
    ),
    renderCall: renderStartMonitorCall,
    renderResult: renderStartMonitorResult,
    async execute(toolCallId, { code, ...input }, signal, _onUpdate, ctx) {
      return monitorToolResult(signal, input.id, async () => {
        const program = createMonitorProgram(code, createMonitorIO(host, ctx.cwd));
        const { monitor, warnings } = await scheduler().startMonitor(
          input,
          program,
          createMonitorSourceOpener(host, ctx.cwd),
          signal,
        );
        scriptRegistered(monitor, {
          toolCallId,
          code,
          ...(input.source === undefined ? {} : { source: input.source }),
        });
        return { domain: 'monitor', kind: 'registered', monitor, warnings };
      });
    },
  });

  pi.registerTool({
    name: 'list_monitors',
    label: 'List Monitors',
    description:
      'List active and recently finished reminders and scripted monitors. Pass an ID for its results and recent events.',
    promptSnippet: 'List reminders and monitors or inspect recent runs by ID',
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
    description:
      'Stop a monitor or cancel a reminder by ID. Its timer, event source and any running handler are cancelled.',
    promptSnippet: 'Stop an active monitor or reminder by ID',
    exposure: 'deferred',
    parameters: Type.Object({ id: idSchema }, { additionalProperties: false }),
    async execute(_toolCallId, { id }, signal) {
      return monitorToolResult(signal, id, () => {
        const monitor = scheduler().stopMonitor(id);
        if (monitor === undefined) return { domain: 'monitor', kind: 'not-active', id };
        discard(monitor.id);
        return { domain: 'monitor', kind: monitor.status === 'failed' ? 'stop-failed' : 'stopped', monitor };
      });
    },
  });
}
