import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, SessionEntry, SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { MONITOR_SNAPSHOT_FORMAT } from '../../packages/core/src/monitor-runtime.js';
import type { MonitorScheduler, MonitorSnapshot } from '../../packages/core/src/monitor-scheduler.js';
import type {
  ScriptListing,
  ScriptMonitorSpec,
  ScriptResumeState,
} from '../../packages/core/src/monitor-script-host.js';
import type { ScriptMonitors } from '../../packages/core/src/monitor-scripts.js';
import { SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE } from '../../packages/core/src/system-notification.js';
import { errorMessage } from '../../packages/core/src/utils.js';
import type { MonitorUpdate } from './monitor-notifications.js';
import type { ScriptOrigin } from './monitor-tools.js';

export const MONITORS_ENTRY_TYPE = 'sandpiper:monitors';
export const MONITOR_RESULT_ENTRY_TYPE = 'sandpiper:monitor-result';
/** Updates from a resumed script this soon after it resumed join the next turn instead of starting one. */
const RESUME_GRACE_MS = 2_000;

const reminderPlan = Type.Object({
  id: Type.String(),
  type: Type.Literal('reminder'),
  trigger: Type.Union([
    Type.Object({ kind: Type.Union([Type.Literal('after'), Type.Literal('every')]), durationMs: Type.Number() }),
    Type.Object({ kind: Type.Literal('at'), atMs: Type.Number() }),
  ]),
  message: Type.Optional(Type.String()),
  registeredAtMs: Type.Number(),
  expiresAtMs: Type.Union([Type.Number(), Type.Null()]),
});
/** The VM snapshot, and the host-side state it depends on, both in files beside the session. */
const snapshotRef = Type.Object({
  file: Type.String(),
  sha256: Type.String(),
  stateFile: Type.String(),
  stateSha256: Type.String(),
  format: Type.String(),
});

const scriptRecord = Type.Object({
  id: Type.String(),
  registeredAtMs: Type.Number(),
  expiresAtMs: Type.Union([Type.Number(), Type.Null()]),
  cwd: Type.String(),
  restartable: Type.Boolean(),
  toolCallId: Type.String(),
  codeSha256: Type.String(),
  snapshot: Type.Optional(snapshotRef),
});
const entrySchema = Type.Object({
  version: Type.Literal(2),
  monitors: Type.Array(Type.Union([Type.Object({ plan: reminderPlan }), Type.Object({ script: scriptRecord })])),
});

type SavedMonitor = Type.Static<typeof entrySchema>['monitors'][number];
type ScriptRecord = Type.Static<typeof scriptRecord>;
type SnapshotRef = Type.Static<typeof snapshotRef>;

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function idOf(monitor: SavedMonitor): string {
  return 'plan' in monitor ? monitor.plan.id : monitor.script.id;
}

function registeredOf(monitor: SavedMonitor): number {
  return 'plan' in monitor ? monitor.plan.registeredAtMs : monitor.script.registeredAtMs;
}

/** Returns undefined when the latest saved set exists but cannot be read. */
function latestSaved(branch: readonly SessionEntry[]): readonly SavedMonitor[] | undefined {
  const entry = branch.findLast((item) => item.type === 'custom' && item.customType === MONITORS_ENTRY_TYPE);
  if (entry?.type !== 'custom') return [];
  return Value.Check(entrySchema, entry.data) ? entry.data.monitors : undefined;
}

/**
 * Snapshot references from the session a fork came from. Pi writes the fork before the old runtime
 * shuts down, so the snapshots taken at that shutdown are only in the old session file.
 */
function forkedSnapshots(previousSessionFile: string | undefined): Map<string, SnapshotRef> {
  const refs = new Map<string, SnapshotRef>();
  if (!previousSessionFile || !existsSync(previousSessionFile)) return refs;
  let latest: unknown;
  for (const line of readFileSync(previousSessionFile, 'utf8').split('\n')) {
    if (!line.includes(MONITORS_ENTRY_TYPE)) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; customType?: string; data?: unknown };
      if (entry.type === 'custom' && entry.customType === MONITORS_ENTRY_TYPE) latest = entry.data;
    } catch {}
  }
  if (!Value.Check(entrySchema, latest)) return refs;
  for (const monitor of latest.monitors) {
    if ('script' in monitor && monitor.script.snapshot) {
      refs.set(`${monitor.script.id}@${monitor.script.registeredAtMs}`, monitor.script.snapshot);
    }
  }
  return refs;
}

function registeredCode(branch: readonly SessionEntry[], toolCallId: string): string | undefined {
  for (const entry of branch) {
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    const call = entry.message.content.find((block) => block.type === 'toolCall' && block.id === toolCallId);
    if (call?.type === 'toolCall' && call.name === 'start_monitor' && typeof call.arguments.code === 'string') {
      return call.arguments.code;
    }
  }
  return undefined;
}

function reminderRecord(monitor: MonitorSnapshot): SavedMonitor {
  const { id, trigger, message, registeredAtMs, expiresAtMs } = monitor;
  return {
    plan: { id, type: 'reminder', trigger, ...(message === undefined ? {} : { message }), registeredAtMs, expiresAtMs },
  };
}

interface Origin extends Omit<ScriptRecord, 'snapshot'> {}

interface MonitorPersistenceOptions {
  readonly reminders: () => MonitorScheduler;
  readonly scripts: () => ScriptMonitors;
  readonly activeReminders: () => readonly MonitorSnapshot[];
  readonly runningScripts: () => readonly ScriptListing[];
  readonly withdrawReminder: (id: string) => void;
  readonly deliver: (update: MonitorUpdate, wake: boolean) => void;
  readonly logFile: (id: string) => string | undefined;
  readonly now: () => number;
}

export function createMonitorPersistence(pi: ExtensionAPI, options: MonitorPersistenceOptions) {
  const { reminders, scripts, activeReminders, runningScripts, withdrawReminder, deliver, logFile, now } = options;
  let written = '[]';
  let paused = false;
  const origins = new Map<string, Origin>();
  const restoredAtMs = new Map<string, number>();
  const resumedAtMs = new Map<string, number>();
  const parked = new Map<string, ScriptResumeState>();
  const warned = new Set<string>();

  function records(): SavedMonitor[] {
    const scriptsSaved = runningScripts().flatMap((listing): SavedMonitor[] => {
      const origin = origins.get(listing.id);
      return origin?.registeredAtMs === listing.registeredAtMs ? [{ script: origin }] : [];
    });
    return [...activeReminders().map(reminderRecord), ...scriptsSaved].sort(
      (a, b) => registeredOf(a) - registeredOf(b) || idOf(a).localeCompare(idOf(b)),
    );
  }

  function write(monitors: readonly SavedMonitor[]): void {
    written = JSON.stringify(monitors);
    pi.appendEntry(MONITORS_ENTRY_TYPE, { version: 2, monitors });
  }

  function save(): void {
    if (paused) return;
    const monitors = records();
    if (JSON.stringify(monitors) !== written) write(monitors);
  }

  function snapshotDir(ctx: ExtensionContext): string | undefined {
    const file = ctx.sessionManager.getSessionFile();
    return file
      ? join(
          dirname(file),
          `${file
            .replace(/\.jsonl$/, '')
            .split('/')
            .at(-1)}.monitors`,
        )
      : undefined;
  }

  function readSnapshot(ref: SnapshotRef): ScriptResumeState {
    if (ref.format !== MONITOR_SNAPSHOT_FORMAT) throw new Error('its snapshot was written by another QuickJS version');
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(ref.file));
    } catch {
      throw new Error('its snapshot file is missing');
    }
    if (sha256(bytes) !== ref.sha256) throw new Error('its snapshot file changed since it was written');
    let state: string;
    try {
      state = readFileSync(ref.stateFile, 'utf8');
    } catch {
      throw new Error('its snapshot state file is missing');
    }
    if (sha256(state) !== ref.stateSha256) throw new Error('its snapshot state file changed since it was written');
    // Written by shutdown() below and checked by hash, so its shape is the one written.
    const { calls, handles } = JSON.parse(state) as Pick<ScriptResumeState, 'calls' | 'handles'>;
    return { snapshot: bytes, calls, handles };
  }

  async function restoreScript(
    record: ScriptRecord,
    branch: readonly SessionEntry[],
    inherited: ReadonlyMap<string, SnapshotRef>,
  ): Promise<void> {
    if (record.expiresAtMs !== null && now() >= record.expiresAtMs) throw new Error('it expired while inactive');
    const code = registeredCode(branch, record.toolCallId);
    const spec: ScriptMonitorSpec = {
      id: record.id,
      code: code ?? '',
      cwd: record.cwd,
      registeredAtMs: record.registeredAtMs,
      expiresAtMs: record.expiresAtMs,
    };
    const { snapshot: _snapshot, ...origin } = record;
    const key = `${record.id}@${record.registeredAtMs}`;
    const memory = parked.get(key);
    const snapshot = record.snapshot ?? inherited.get(key);
    let reason = 'it has no snapshot to resume from and is not restartable';
    if (memory) {
      await scripts().resume(spec, memory);
      parked.delete(key);
    } else {
      let resumed = false;
      if (snapshot) {
        try {
          await scripts().resume(spec, readSnapshot(snapshot));
          resumed = true;
        } catch (error) {
          reason = errorMessage(error);
        }
      }
      if (!resumed) {
        if (!record.restartable) throw new Error(reason);
        if (code === undefined) throw new Error('its start_monitor call is not on this branch');
        if (sha256(code) !== record.codeSha256) throw new Error('its code changed since registration');
        await scripts().start(spec);
      }
    }
    origins.set(record.id, origin);
    resumedAtMs.set(record.id, now());
  }

  function deliverUndeliveredResults(branch: readonly SessionEntry[]): void {
    branch.forEach((entry, index) => {
      if (entry.type !== 'custom' || entry.customType !== MONITOR_RESULT_ENTRY_TYPE) return;
      const result = entry.data as { id: string; status: string; summary: string; data?: unknown; atMs: number };
      const delivered = branch.slice(index + 1).some((later) => {
        if (later.type !== 'custom_message' || later.customType !== SANDPIPER_SYSTEM_NOTIFICATION_CUSTOM_TYPE)
          return false;
        const updates = Object.values((later.details as { data?: Record<string, unknown> } | undefined)?.data ?? {});
        return updates.some(
          (update) =>
            typeof update === 'object' &&
            update !== null &&
            (update as { id?: unknown }).id === result.id &&
            (update as { atMs?: unknown }).atMs === result.atMs,
        );
      });
      // The agent asked for those stops itself; the stop_monitor result already told it.
      if (!delivered && result.status !== 'stopped') {
        deliver(
          {
            id: result.id,
            kind: result.status,
            summary: result.summary,
            ...(result.data === undefined ? {} : { data: result.data }),
            atMs: result.atMs,
          },
          false,
        );
      }
    });
  }

  return {
    save,
    scriptStarted(spec: ScriptMonitorSpec, origin: ScriptOrigin): void {
      origins.set(spec.id, {
        id: spec.id,
        registeredAtMs: spec.registeredAtMs,
        expiresAtMs: spec.expiresAtMs,
        cwd: spec.cwd,
        restartable: origin.restartable,
        toolCallId: origin.toolCallId,
        codeSha256: sha256(origin.code),
      });
      save();
    },
    /** Record a script's final result in the transcript, outside the model's context. */
    scriptEnded(listing: ScriptListing): void {
      const notice = listing.lastNotice;
      const file = logFile(listing.id);
      pi.appendEntry(MONITOR_RESULT_ENTRY_TYPE, {
        version: 1,
        id: listing.id,
        registeredAtMs: listing.registeredAtMs,
        status: listing.status,
        summary: notice?.summary ?? listing.status,
        ...(notice?.data === undefined ? {} : { data: notice.data }),
        atMs: notice?.atMs ?? now(),
        ...(file === undefined ? {} : { log: file }),
      });
    },
    /** An update is late when it was due before its monitor was restored, or arrives as a script resumes. */
    late(update: MonitorUpdate): boolean {
      const restored = restoredAtMs.get(update.id);
      if (restored !== undefined && (update.scheduledAtMs ?? update.atMs) < restored) return true;
      const resumed = resumedAtMs.get(update.id);
      return resumed !== undefined && update.atMs - resumed < RESUME_GRACE_MS;
    },
    /** Make the live monitors match the latest saved set on the current branch. */
    async reconcile(ctx: ExtensionContext, start?: SessionStartEvent): Promise<void> {
      const warnOnce = (key: string, message: string) => {
        if (warned.has(key)) return;
        warned.add(key);
        ctx.ui.notify(message, 'warning');
      };
      const branch = ctx.sessionManager.getBranch();
      const readable = latestSaved(branch);
      if (!readable)
        warnOnce('unreadable', 'Could not restore reminders or monitors: their saved state is not readable');
      const monitors = readable ?? [];
      const inherited =
        start?.reason === 'fork' ? forkedSnapshots(start.previousSessionFile) : new Map<string, SnapshotRef>();
      const missing = new Map(monitors.map((monitor) => [idOf(monitor), monitor]));
      const failed = new Set<SavedMonitor>();
      paused = true;
      try {
        for (const { id, registeredAtMs } of activeReminders()) {
          const wanted = missing.get(id);
          if (wanted && registeredOf(wanted) === registeredAtMs) missing.delete(id);
          else withdrawReminder(id);
        }
        for (const { id, registeredAtMs } of runningScripts()) {
          const wanted = missing.get(id);
          if (wanted && registeredOf(wanted) === registeredAtMs) {
            missing.delete(id);
            continue;
          }
          const state = await scripts().withdraw(id, true);
          if (state) parked.set(`${id}@${registeredAtMs}`, state);
        }
        for (const monitor of missing.values()) {
          try {
            if ('plan' in monitor) {
              restoredAtMs.set(monitor.plan.id, now());
              reminders().restoreReminder(monitor.plan);
            } else await restoreScript(monitor.script, branch, inherited);
          } catch (error) {
            failed.add(monitor);
            const kind = 'plan' in monitor ? 'reminder' : 'monitor';
            warnOnce(JSON.stringify(monitor), `Could not restore ${kind} ${idOf(monitor)}: ${errorMessage(error)}`);
          }
        }
      } finally {
        paused = false;
      }
      written = JSON.stringify(
        monitors
          .filter((monitor) => !failed.has(monitor))
          .map((monitor) => ('script' in monitor ? { script: { ...omitSnapshot(monitor.script) } } : monitor)),
      );
      // Once a snapshot has been resumed, it must not be resumed again after a crash.
      if (monitors.some((monitor) => 'script' in monitor && monitor.script.snapshot)) written = '';
      save();
      if (start) deliverUndeliveredResults(branch);
    },
    /** Snapshot running scripts to files beside the session so the next runtime can resume them. */
    async shutdown(ctx: ExtensionContext): Promise<void> {
      paused = true;
      const dir = snapshotDir(ctx);
      const running = runningScripts();
      if (!dir || running.length === 0) return;
      const saved = records();
      for (const listing of running) {
        const state = await scripts().withdraw(listing.id, true);
        const origin = origins.get(listing.id);
        if (!state || origin?.registeredAtMs !== listing.registeredAtMs) continue;
        mkdirSync(dir, { recursive: true });
        // A fork keeps resuming from this file, so later shutdowns write new files instead of replacing it.
        const file = join(
          dir,
          `${listing.id.replace(/[^A-Za-z0-9_-]/g, '_')}-${listing.registeredAtMs}-${now()}.snapshot.gz`,
        );
        writeFileSync(file, state.snapshot);
        const stateFile = `${file}.state.json`;
        const stateJson = JSON.stringify({ calls: state.calls, handles: state.handles });
        writeFileSync(stateFile, stateJson);
        const index = saved.findIndex((monitor) => 'script' in monitor && monitor.script.id === listing.id);
        const record = saved[index];
        if (record && 'script' in record) {
          // A copy: earlier entries still reference the record without a snapshot.
          saved[index] = {
            script: {
              ...record.script,
              snapshot: {
                file,
                sha256: sha256(state.snapshot),
                stateFile,
                stateSha256: sha256(stateJson),
                format: MONITOR_SNAPSHOT_FORMAT,
              },
            },
          };
        }
      }
      write(saved);
    },
  };
}

function omitSnapshot(record: ScriptRecord): Origin {
  const { snapshot: _snapshot, ...origin } = record;
  return origin;
}
