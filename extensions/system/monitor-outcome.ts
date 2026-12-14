import type { MonitorDetails, MonitorNotice, MonitorSnapshot } from '../../packages/core/src/monitor-scheduler.js';
import type { ScriptListing, ScriptNotice } from '../../packages/core/src/monitor-script-host.js';
import type { ScriptDetails } from '../../packages/core/src/monitor-scripts.js';

export type MonitorListing = MonitorSnapshot | ScriptListing;
type ListingDetails = MonitorDetails | (ScriptDetails & { readonly logFile?: string });

type MonitorToolSuccess =
  | { readonly kind: 'registered'; readonly monitor: MonitorListing; readonly warnings?: readonly string[] }
  | { readonly kind: 'stopped'; readonly monitor: MonitorListing }
  | { readonly kind: 'listed'; readonly monitors: readonly MonitorListing[] }
  | { readonly kind: 'details'; readonly monitor: ListingDetails };

type MonitorToolFailure =
  | { readonly kind: 'invalid'; readonly reason: string; readonly id?: string }
  | { readonly kind: 'not-found'; readonly id: string }
  | { readonly kind: 'not-active'; readonly id: string };

export type MonitorToolOutcome = { readonly domain: 'monitor' } & (MonitorToolSuccess | MonitorToolFailure);

const STOP_HINT = 'Cancel an active reminder or monitor with stop_monitor.';
const iso = (timeMs: number) => new Date(timeMs).toISOString();

function formatReminderEvent(event: MonitorNotice): string {
  const message = event.message === undefined ? '' : `: ${JSON.stringify(event.message)}`;
  const missed = event.missedTicks ? ` (missed ticks: ${event.missedTicks})` : '';
  return `${event.kind} at ${iso(event.atMs)}${missed}${message}`;
}

function formatScriptEvent(event: ScriptNotice): string {
  const data = event.data === undefined ? '' : ` ${JSON.stringify(event.data)}`;
  return `${event.kind} at ${iso(event.atMs)}: ${JSON.stringify(event.summary)}${data}`;
}

function formatRow(monitor: MonitorListing): string {
  if (monitor.type === 'script') {
    const { id, status, expiresAtMs, lastNotice, failuresInRow, throttledMs, liveProcesses } = monitor;
    const expiry = expiresAtMs === null ? 'no expiry' : `expires ${iso(expiresAtMs)}`;
    const last = lastNotice === null ? 'none' : `${lastNotice.kind} at ${iso(lastNotice.atMs)}`;
    const extra = [
      failuresInRow > 0 ? `poll failures ${failuresInRow}` : '',
      throttledMs > 0 ? `throttled ${Math.round(throttledMs / 1000)}s` : '',
      liveProcesses > 0 ? `processes ${liveProcesses}` : '',
    ].filter(Boolean);
    return [`${JSON.stringify(id)} | script | ${status} | ${expiry} | last ${last}`, ...extra].join(' | ');
  }
  const { id, trigger, nextRunAtMs, lastResult, status } = monitor;
  const when = trigger.kind === 'at' ? iso(trigger.atMs) : `${trigger.durationMs}ms`;
  const next = nextRunAtMs === null ? 'none' : iso(nextRunAtMs);
  const last = lastResult === null ? 'none' : `${lastResult.kind} at ${iso(lastResult.atMs)}`;
  return `${JSON.stringify(id)} | reminder | ${status} | ${trigger.kind} ${when} | next ${next} | last ${last}`;
}

function formatDetails(monitor: ListingDetails): string[] {
  if (monitor.type === 'script') {
    return [
      formatRow(monitor),
      ...(monitor.lastFailure === undefined ? [] : [`Last poll failure: ${JSON.stringify(monitor.lastFailure)}`]),
      ...(monitor.logFile === undefined ? [] : [`Log of every update and console line: ${monitor.logFile}`]),
      'Recent updates:',
      ...(monitor.history.length > 0 ? monitor.history.map((event) => `- ${formatScriptEvent(event)}`) : ['- none']),
    ];
  }
  return [
    formatRow(monitor),
    ...(monitor.expiresAtMs === null ? [] : [`Expires at ${iso(monitor.expiresAtMs)}.`]),
    ...(monitor.message === undefined ? [] : [`Message: ${JSON.stringify(monitor.message)}`]),
    'Recent events:',
    ...(monitor.history.length > 0 ? monitor.history.map((event) => `- ${formatReminderEvent(event)}`) : ['- none']),
  ];
}

export function renderMonitorToolOutcome(outcome: MonitorToolOutcome): string {
  switch (outcome.kind) {
    case 'registered': {
      const { monitor } = outcome;
      const expiry = monitor.expiresAtMs === null ? '' : ` Expires at ${iso(monitor.expiresAtMs)}.`;
      const head =
        monitor.type === 'script'
          ? `Monitor ${JSON.stringify(monitor.id)} started.${expiry} Updates arrive as notifications; stop it with stop_monitor.`
          : `Reminder ${JSON.stringify(monitor.id)} registered.${monitor.nextRunAtMs === null ? '' : ` Scheduled for ${iso(monitor.nextRunAtMs)}.`}${expiry} Cancel it with stop_monitor.`;
      return [head, ...(outcome.warnings ?? []).map((warning) => `Warning: ${warning}`)].join('\n');
    }
    case 'stopped':
      return `${JSON.stringify(outcome.monitor.id)} stopped by stop_monitor.`;
    case 'listed': {
      const rows = outcome.monitors.map(formatRow);
      return [...(rows.length > 0 ? rows : ['No reminders or monitors.']), STOP_HINT].join('\n');
    }
    case 'details':
      return [...formatDetails(outcome.monitor), STOP_HINT].join('\n');
    case 'invalid':
      return outcome.id === undefined ? outcome.reason : `${JSON.stringify(outcome.id)}: ${outcome.reason}`;
    case 'not-found':
      return `No reminder or monitor with ID ${JSON.stringify(outcome.id)}. ${STOP_HINT}`;
    case 'not-active':
      return `No active reminder or monitor ${JSON.stringify(outcome.id)} to cancel with stop_monitor.`;
  }
}
