import { createHash } from 'node:crypto';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import type { Host } from '../../packages/core/src/host.js';
import { createMonitorIO } from '../../packages/core/src/monitor-io.js';
import type { MonitorNotice, MonitorScheduler, MonitorSnapshot } from '../../packages/core/src/monitor-scheduler.js';
import { createMonitorSourceOpener } from '../../packages/core/src/monitor-source.js';
import { createMonitorProgram } from '../../packages/core/src/monitor-vm.js';
import { errorMessage } from '../../packages/core/src/utils.js';
import { monitorSourceSchema } from './monitor-tools.js';

export const MONITORS_ENTRY_TYPE = 'sandpiper:monitors';

const planFields = {
  id: Type.String(),
  trigger: Type.Union([
    Type.Object({ kind: Type.Union([Type.Literal('after'), Type.Literal('every')]), durationMs: Type.Number() }),
    Type.Object({ kind: Type.Literal('at'), atMs: Type.Number() }),
    Type.Object({
      kind: Type.Literal('source'),
      type: Type.Union([Type.Literal('file'), Type.Literal('process'), Type.Literal('sse')]),
    }),
  ]),
  message: Type.Optional(Type.String()),
  registeredAtMs: Type.Number(),
  expiresAtMs: Type.Union([Type.Number(), Type.Null()]),
};
const scriptOrigin = Type.Object({
  toolCallId: Type.String(),
  codeSha256: Type.String(),
  source: Type.Optional(monitorSourceSchema),
});

const entrySchema = Type.Object({
  version: Type.Literal(1),
  monitors: Type.Array(
    Type.Union([
      Type.Object({ plan: Type.Object({ ...planFields, type: Type.Literal('reminder') }) }),
      Type.Object({ plan: Type.Object({ ...planFields, type: Type.Literal('script') }), script: scriptOrigin }),
    ]),
  ),
});

type SavedMonitor = Type.Static<typeof entrySchema>['monitors'][number];
type ScriptOrigin = Type.Static<typeof scriptOrigin>;

/** What restores a scripted monitor: the tool call that registered it, and the code it ran. */
export interface ScriptRegistration {
  readonly toolCallId: string;
  readonly code: string;
  readonly source?: Type.Static<typeof monitorSourceSchema>;
}

function sha256(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/** Returns undefined when the latest saved set exists but cannot be read. */
function latestSaved(branch: readonly SessionEntry[]): readonly SavedMonitor[] | undefined {
  const entry = branch.findLast((item) => item.type === 'custom' && item.customType === MONITORS_ENTRY_TYPE);
  if (entry?.type !== 'custom') return [];
  return Value.Check(entrySchema, entry.data) ? entry.data.monitors : undefined;
}

function registeredCode(branch: readonly SessionEntry[], toolCallId: string): string {
  for (const entry of branch) {
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    const call = entry.message.content.find((block) => block.type === 'toolCall' && block.id === toolCallId);
    if (call?.type === 'toolCall' && call.name === 'start_monitor' && typeof call.arguments.code === 'string') {
      return call.arguments.code;
    }
  }
  throw new Error('its start_monitor call is not on this branch');
}

interface MonitorPersistenceOptions {
  readonly host: Host;
  readonly live: () => readonly MonitorSnapshot[];
  readonly scheduler: () => MonitorScheduler;
  readonly withdraw: (id: string) => void;
}

export function createMonitorPersistence(
  pi: ExtensionAPI,
  { host, live, scheduler, withdraw }: MonitorPersistenceOptions,
) {
  let written = '[]';
  let paused = false;
  const origins = new Map<string, ScriptOrigin & { readonly registeredAtMs: number }>();
  const restoredAtMs = new Map<string, number>();
  const warned = new Set<string>();

  function saved(monitor: MonitorSnapshot): SavedMonitor | undefined {
    const { id, type, trigger, message, registeredAtMs, expiresAtMs } = monitor;
    const plan = { id, trigger, ...(message === undefined ? {} : { message }), registeredAtMs, expiresAtMs };
    if (type === 'reminder') return { plan: { ...plan, type } };
    const origin = origins.get(id);
    // A monitor still finishing registration is saved once its origin is known.
    if (origin?.registeredAtMs !== registeredAtMs) return undefined;
    const { toolCallId, codeSha256, source } = origin;
    return {
      plan: { ...plan, type },
      script: { toolCallId, codeSha256, ...(source === undefined ? {} : { source }) },
    };
  }

  function save() {
    const monitors = live()
      .flatMap((monitor) => saved(monitor) ?? [])
      .sort((a, b) => a.plan.registeredAtMs - b.plan.registeredAtMs || a.plan.id.localeCompare(b.plan.id));
    const json = JSON.stringify(monitors);
    if (paused || json === written) return;
    written = json;
    pi.appendEntry(MONITORS_ENTRY_TYPE, { version: 1, monitors });
  }

  async function restore(monitor: SavedMonitor, ctx: ExtensionContext): Promise<void> {
    if (!('script' in monitor)) {
      scheduler().restoreReminder(monitor.plan);
      return;
    }
    const { plan, script } = monitor;
    const code = registeredCode(ctx.sessionManager.getBranch(), script.toolCallId);
    if (sha256(code) !== script.codeSha256) throw new Error('its code changed since registration');
    const program = createMonitorProgram(code, createMonitorIO(host, ctx.cwd));
    await scheduler().restoreMonitor(plan, script.source, program, createMonitorSourceOpener(host, ctx.cwd));
    origins.set(plan.id, { ...script, registeredAtMs: plan.registeredAtMs });
  }

  return {
    save,
    registered(monitor: MonitorSnapshot, { toolCallId, code, source }: ScriptRegistration) {
      const origin = { toolCallId, codeSha256: sha256(code), ...(source === undefined ? {} : { source }) };
      origins.set(monitor.id, { ...origin, registeredAtMs: monitor.registeredAtMs });
      save();
    },
    /** A notice is late when it was due before its monitor was restored. */
    late({ id, scheduledAtMs }: MonitorNotice): boolean {
      return scheduledAtMs < (restoredAtMs.get(id) ?? Number.NEGATIVE_INFINITY);
    },
    /** The runtime is ending, so the monitors it stops stay saved for the next one. */
    close() {
      paused = true;
    },
    /** Makes the live monitors match the latest saved set on the current branch. */
    async reconcile(ctx: ExtensionContext) {
      const warnOnce = (key: string, message: string) => {
        if (warned.has(key)) return;
        warned.add(key);
        ctx.ui.notify(message, 'warning');
      };
      const readable = latestSaved(ctx.sessionManager.getBranch());
      if (!readable)
        warnOnce('unreadable', 'Could not restore reminders or monitors: their saved state is not readable');
      const monitors = readable ?? [];
      const missing = new Map(monitors.map((monitor) => [monitor.plan.id, monitor]));
      const failed = new Set<SavedMonitor>();
      paused = true;
      try {
        for (const { id, registeredAtMs } of live()) {
          if (missing.get(id)?.plan.registeredAtMs === registeredAtMs) missing.delete(id);
          else withdraw(id);
        }
        for (const monitor of missing.values()) {
          const { plan } = monitor;
          restoredAtMs.set(plan.id, host.now());
          try {
            await restore(monitor, ctx);
          } catch (error) {
            failed.add(monitor);
            warnOnce(JSON.stringify(monitor), `Could not restore ${plan.type} ${plan.id}: ${errorMessage(error)}`);
          }
        }
      } finally {
        paused = false;
      }
      written = JSON.stringify(monitors.filter((monitor) => !failed.has(monitor)));
      save();
    },
  };
}
