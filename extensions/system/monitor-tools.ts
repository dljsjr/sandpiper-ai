import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { lookupMonitorApi, monitorApiIndex } from '../../packages/core/src/monitor-api-docs.js';
import { parseMonitorDuration } from '../../packages/core/src/monitor-plan.js';
import {
  MAX_MONITOR_ID_LENGTH,
  MAX_MONITOR_MESSAGE_LENGTH,
  MAX_MONITOR_TIME_LENGTH,
  MIN_MONITOR_INTERVAL_MS,
  MonitorInputError,
  type MonitorScheduler,
} from '../../packages/core/src/monitor-scheduler.js';
import type { ScriptMonitorSpec } from '../../packages/core/src/monitor-script-host.js';
import type { ScriptMonitors } from '../../packages/core/src/monitor-scripts.js';
import { type MonitorToolOutcome, renderMonitorToolOutcome } from './monitor-outcome.js';
import { renderStartMonitorCall, renderStartMonitorResult } from './monitor-tool-rendering.js';

export const MAX_MONITOR_CODE_LENGTH = 32 * 1024;
const MAX_LIFETIME_MS = 365 * 86_400_000;

export interface ScriptOrigin {
  readonly toolCallId: string;
  readonly code: string;
  readonly restartable: boolean;
}

interface MonitorTools {
  readonly reminders: () => MonitorScheduler;
  readonly scripts: () => ScriptMonitors;
  readonly discard: (id: string) => void;
  readonly logFile: (id: string) => string | undefined;
  readonly scriptStarted: (spec: ScriptMonitorSpec, origin: ScriptOrigin) => void;
  readonly now: () => number;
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
    isError: outcome.kind === 'invalid' || outcome.kind === 'not-found' || outcome.kind === 'not-active',
  };
}

export const START_MONITOR_DESCRIPTION = `Run a JavaScript module in the background that watches or drives work and reports back. A monitor can:
- start long-running commands, follow their output line by line, react to a line, and move on while they keep running;
- chain stages: when one process exits, start the next, and report progress as each step completes;
- poll a command or HTTP endpoint on an interval and remember what it already reported;
- follow lines appended to a file, or events from a server-sent events stream.
Only notify(), the final result, and failures reach you; a quiet monitor costs nothing.

The code is an ES module: export default the function that runs the monitor (it may be anonymous). Optional exports: onError(error) for an error that escapes it, onStop(reason) when stopped from outside. Return a string, done(summary, data), or fail(summary, data). The API is global; there are no imports, Node APIs, or timers:
${monitorApiIndex()}
Look up signatures, outcomes, limits, and examples with monitor_api before writing a monitor.`;

export function registerMonitorTools(pi: ExtensionAPI, tools: MonitorTools): void {
  const { reminders, scripts, discard, logFile, scriptStarted, now } = tools;
  const ensureFree = (id: string) => {
    if (reminders().has(id) || scripts().has(id))
      throw new MonitorInputError('A monitor with this id is already active');
  };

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
        after: Type.Optional(Type.String({ ...timeOptions, description: 'Delay from now for a one-time trigger' })),
        at: Type.Optional(Type.String({ ...timeOptions, description: 'Absolute ISO timestamp with a time zone' })),
        every: Type.Optional(
          Type.String({ ...timeOptions, description: `Repeat interval of at least ${MIN_MONITOR_INTERVAL_MS}ms` }),
        ),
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
        if (scripts().has(input.id)) throw new MonitorInputError('A monitor with this id is already active');
        return { domain: 'monitor', kind: 'registered', monitor: reminders().setReminder(input) };
      });
    },
  });

  pi.registerTool({
    name: 'start_monitor',
    label: 'Start Monitor',
    exposure: 'deferred',
    promptSnippet:
      'Run a background JavaScript module that starts commands, follows output, polls, and reports progress',
    promptGuidelines: [
      'In start_monitor scripts, call notify() only when something changed, and return or fail() when the work is done.',
    ],
    description: START_MONITOR_DESCRIPTION,
    parameters: Type.Object(
      {
        id: idSchema,
        code: Type.String({ minLength: 1, maxLength: MAX_MONITOR_CODE_LENGTH, description: 'The ES module' }),
        expires_after: Type.Optional(
          Type.String({
            ...timeOptions,
            description:
              'Optional total lifetime from now, such as 2h; generous values are fine. onStop runs at expiry.',
          }),
        ),
        cwd: Type.Optional(
          Type.String({ minLength: 1, description: 'Working directory for commands and relative paths' }),
        ),
        restartable: Type.Optional(
          Type.Boolean({
            description:
              'Allow running the module again from the start after a restart when it cannot resume where it stopped.',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    renderCall: renderStartMonitorCall,
    renderResult: renderStartMonitorResult,
    async execute(toolCallId, input, signal, _onUpdate, ctx) {
      return monitorToolResult(signal, input.id, async () => {
        ensureFree(input.id);
        const registeredAtMs = now();
        const lifetimeMs =
          input.expires_after === undefined ? null : parseMonitorDuration(input.expires_after, 'expires_after');
        if (lifetimeMs !== null && lifetimeMs > MAX_LIFETIME_MS)
          throw new MonitorInputError('expires_after is at most 365d');
        const expiresAtMs = lifetimeMs === null ? null : registeredAtMs + lifetimeMs;
        const spec: ScriptMonitorSpec = {
          id: input.id,
          code: input.code,
          cwd: input.cwd ?? ctx.cwd,
          registeredAtMs,
          expiresAtMs,
        };
        const { listing, warnings } = await scripts().start(spec);
        scriptStarted(spec, { toolCallId, code: input.code, restartable: input.restartable ?? false });
        return { domain: 'monitor', kind: 'registered', monitor: listing, warnings };
      });
    },
  });

  pi.registerTool({
    name: 'monitor_api',
    label: 'Monitor API',
    description:
      'Look up the start_monitor script API as TypeScript declarations: a function name (spawn, poll), a topic (module, outcomes, hooks, limits, examples), a list of these, or text to search. Without a query, lists the functions and topics.',
    promptSnippet: 'Look up start_monitor script signatures, outcomes, limits, and examples',
    exposure: 'deferred',
    parameters: Type.Object(
      { query: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Array(Type.String({ minLength: 1 }))])) },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, { query }) {
      return { content: [{ type: 'text', text: lookupMonitorApi(query) }], details: undefined };
    },
  });

  pi.registerTool({
    name: 'list_monitors',
    label: 'List Monitors',
    description:
      'List active and recently finished reminders and scripted monitors. Pass an ID for its recent updates and the path of its full log.',
    promptSnippet: 'List reminders and monitors or inspect recent updates by ID',
    exposure: 'deferred',
    parameters: Type.Object({ id: Type.Optional(idSchema) }, { additionalProperties: false }),
    async execute(_toolCallId, { id }, signal) {
      return monitorToolResult(signal, id, () => {
        if (id === undefined) {
          const monitors = [...reminders().listMonitors(), ...scripts().listings()].sort(
            (a, b) => b.registeredAtMs - a.registeredAtMs,
          );
          return { domain: 'monitor', kind: 'listed', monitors };
        }
        const script = scripts().details(id);
        const file = logFile(id);
        const monitor = script
          ? { ...script, ...(file === undefined ? {} : { logFile: file }) }
          : reminders().listMonitors(id);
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
      'Stop a monitor or cancel a reminder by ID. A monitor runs its onStop hook, then its processes and streams stop.',
    promptSnippet: 'Stop an active monitor or reminder by ID',
    exposure: 'deferred',
    parameters: Type.Object({ id: idSchema }, { additionalProperties: false }),
    async execute(_toolCallId, { id }, signal) {
      return monitorToolResult(signal, id, async () => {
        const reminder = reminders().stopMonitor(id);
        if (reminder) {
          discard(id);
          return { domain: 'monitor', kind: 'stopped', monitor: reminder };
        }
        const script = await scripts().stop(id);
        return script === undefined
          ? { domain: 'monitor', kind: 'not-active', id }
          : { domain: 'monitor', kind: 'stopped', monitor: script };
      });
    },
  });
}
