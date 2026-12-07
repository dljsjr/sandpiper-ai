import type { MonitorDetails, MonitorNotice, MonitorSnapshot } from '../../packages/core/src/monitor-scheduler.js';

type MonitorToolSuccess =
  | { readonly kind: 'registered'; readonly monitor: MonitorSnapshot; readonly warnings?: readonly string[] }
  | { readonly kind: 'stopped'; readonly monitor: MonitorSnapshot }
  | { readonly kind: 'listed'; readonly monitors: readonly MonitorSnapshot[] }
  | { readonly kind: 'details'; readonly monitor: MonitorDetails };

type MonitorToolFailure =
  | { readonly kind: 'stop-failed'; readonly monitor: MonitorSnapshot }
  | { readonly kind: 'invalid'; readonly reason: string; readonly id?: string }
  | { readonly kind: 'not-found'; readonly id: string }
  | { readonly kind: 'not-active'; readonly id: string };

export type MonitorToolOutcome = { readonly domain: 'monitor' } & (MonitorToolSuccess | MonitorToolFailure);

const STOP_HINT = 'Cancel an active reminder or monitor with stop_monitor.';
const iso = (timeMs: number) => new Date(timeMs).toISOString();

function formatEvent(event: MonitorNotice): string {
  const message = event.message === undefined ? '' : `: ${JSON.stringify(event.message)}`;
  const payload = event.dataJson === undefined ? '' : ` ${event.dataJson}`;
  const missed = event.missedTicks ? ` (missed ticks: ${event.missedTicks})` : '';
  const dropped = event.dropped ? ` (dropped events: ${event.dropped})` : '';
  const sourceError = event.sourceError === undefined ? '' : ` (source: ${JSON.stringify(event.sourceError)})`;
  const handler = event.handlerResult === undefined ? '' : ` (handler: ${event.handlerResult})`;
  const cleanup =
    event.cleanupError === undefined ? '' : ` (cleanup after ${event.endedBy}: ${JSON.stringify(event.cleanupError)})`;
  return `${event.kind} at ${iso(event.atMs)}${missed}${dropped}${handler}${message}${payload}${sourceError}${cleanup}`;
}

function formatRow(monitor: MonitorSnapshot): string {
  const { id, trigger, nextRunAtMs, lastResult, failuresInRow, status } = monitor;
  const when =
    trigger.kind === 'at' ? iso(trigger.atMs) : trigger.kind === 'source' ? trigger.type : `${trigger.durationMs}ms`;
  const next = nextRunAtMs === null ? 'none' : iso(nextRunAtMs);
  const last = lastResult === null ? 'none' : `${lastResult.kind} at ${iso(lastResult.atMs)}`;
  return `${JSON.stringify(id)} | ${monitor.type} | ${status} | ${trigger.kind} ${when} | next ${next} | last ${last} | failures ${failuresInRow}`;
}

export function renderMonitorToolOutcome(outcome: MonitorToolOutcome): string {
  switch (outcome.kind) {
    case 'registered': {
      const { id, type, nextRunAtMs, expiresAtMs } = outcome.monitor;
      const nextLabel = type === 'reminder' ? 'Scheduled for' : 'First run:';
      const next = nextRunAtMs === null ? '' : ` ${nextLabel} ${iso(nextRunAtMs)}.`;
      const expiry = expiresAtMs === null ? '' : ` Expires at ${iso(expiresAtMs)}.`;
      const label = type === 'script' ? 'Monitor' : 'Reminder';
      return [
        `${label} ${JSON.stringify(id)} registered.${next}${expiry} Cancel it with stop_monitor.`,
        ...(outcome.warnings ?? []).map((warning) => `Warning: ${warning}`),
      ].join('\n');
    }
    case 'stopped':
      return `${JSON.stringify(outcome.monitor.id)} canceled by stop_monitor.`;
    case 'stop-failed':
      return `stop_monitor removed ${JSON.stringify(outcome.monitor.id)} from the scheduler but could not finish cleanup: ${outcome.monitor.lastResult?.message ?? 'unknown error'}`;
    case 'listed': {
      const rows = outcome.monitors.map(formatRow);
      return [...(rows.length > 0 ? rows : ['No reminders or monitors.']), STOP_HINT].join('\n');
    }
    case 'details': {
      const { monitor } = outcome;
      return [
        formatRow(monitor),
        ...(monitor.expiresAtMs === null ? [] : [`Expires at ${iso(monitor.expiresAtMs)}.`]),
        ...(monitor.message === undefined ? [] : [`Message: ${JSON.stringify(monitor.message)}`]),
        'Recent events:',
        ...(monitor.history.length > 0 ? monitor.history.map((event) => `- ${formatEvent(event)}`) : ['- none']),
        STOP_HINT,
      ].join('\n');
    }
    case 'invalid':
      return outcome.id === undefined ? outcome.reason : `${JSON.stringify(outcome.id)}: ${outcome.reason}`;
    case 'not-found':
      return `No reminder or monitor with ID ${JSON.stringify(outcome.id)}. ${STOP_HINT}`;
    case 'not-active':
      return `No active reminder or monitor ${JSON.stringify(outcome.id)} to cancel with stop_monitor.`;
  }
}
