import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, Theme } from '@earendil-works/pi-coding-agent';
import {
  type Component,
  type KeybindingsManager,
  matchesKey,
  replaceControlCharacters,
  Text,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import type { MonitorSnapshot } from '../../packages/core/src/monitor-scheduler.js';
import type { MonitorListing } from './monitor-outcome.js';

const WIDGET_KEY = 'sandpiper:monitors';
const SHORTCUT = 'alt+m';

function summary(monitors: readonly MonitorListing[]): string {
  const reminders = monitors.filter(({ type }) => type === 'reminder').length;
  const scripts = monitors.length - reminders;
  return [
    scripts > 0 ? `${scripts} ${scripts === 1 ? 'monitor' : 'monitors'} active` : '',
    reminders > 0 ? `${reminders} ${reminders === 1 ? 'reminder' : 'reminders'} pending` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

const clock = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'short',
});

function triggerLabel(trigger: MonitorSnapshot['trigger']): string {
  if (trigger.kind !== 'every') return 'One time';
  const interval = trigger.durationMs;
  if (interval % 60_000 === 0) return `Every ${interval / 60_000}m`;
  return `Every ${interval / 1_000}s`;
}

function monitorText(monitor: MonitorListing, theme: Theme): string {
  const name = theme.fg('accent', theme.bold(replaceControlCharacters(monitor.id)));
  if (monitor.type === 'script') {
    const { expiresAtMs, lastNotice, failuresInRow, lastFailure, throttledMs, liveProcesses } = monitor;
    return [
      `${name} · Monitor${liveProcesses > 0 ? ` · ${liveProcesses} ${liveProcesses === 1 ? 'process' : 'processes'}` : ''}`,
      ...(expiresAtMs === null ? [] : [`Expires: ${clock.format(expiresAtMs)}`]),
      ...(lastNotice === null
        ? []
        : [`Last update: ${clock.format(lastNotice.atMs)}`, replaceControlCharacters(lastNotice.summary)]),
      ...(failuresInRow > 0
        ? [
            theme.fg(
              'warning',
              `Failing: ${failuresInRow} in a row${lastFailure ? ` (${replaceControlCharacters(lastFailure)})` : ''}`,
            ),
          ]
        : []),
      ...(throttledMs > 0
        ? [theme.fg('warning', `Throttled for ${Math.round(throttledMs / 1000)}s of computing`)]
        : []),
    ].join('\n');
  }
  const { trigger, nextRunAtMs, expiresAtMs, message, lastResult } = monitor;
  return [
    `${name} · Reminder · ${triggerLabel(trigger)}`,
    ...(nextRunAtMs === null ? [] : [`Next reminder: ${clock.format(nextRunAtMs)}`]),
    ...(expiresAtMs === null ? [] : [`Expires: ${clock.format(expiresAtMs)}`]),
    ...(lastResult === null ? [] : [`Last result: ${lastResult.kind} at ${clock.format(lastResult.atMs)}`]),
    ...(message ? [replaceControlCharacters(message)] : []),
  ].join('\n');
}

interface MonitorOverlay extends Component {
  update(monitors: readonly MonitorListing[]): void;
  close(): void;
}

function createOverlay(
  tui: TUI,
  theme: Theme,
  keys: KeybindingsManager,
  close: () => void,
  monitors: readonly MonitorListing[],
): MonitorOverlay {
  const body = new Text('', 1, 0);
  let scroll = 0;

  function invalidate() {
    body.setText(monitors.map((monitor) => monitorText(monitor, theme)).join('\n\n'));
  }

  invalidate();
  return {
    close,
    update(next) {
      monitors = next;
      invalidate();
      tui.requestRender();
    },
    invalidate,
    handleInput(data) {
      if (matchesKey(data, SHORTCUT) || keys.matches(data, 'tui.select.cancel')) close();
      else if (keys.matches(data, 'tui.select.up')) scroll--;
      else if (keys.matches(data, 'tui.select.down')) scroll++;
    },
    render(width) {
      const rows = tui.terminal.rows;
      const framed = width >= 3 && rows >= 5;
      const innerWidth = width - (framed ? 2 : 0);
      const lines = body.render(innerWidth);
      const capacity = Math.max(1, Math.floor(rows * 0.8) - (framed ? 4 : 2));
      const bottom = Math.max(0, lines.length - capacity);
      scroll = Math.max(0, Math.min(scroll, bottom));
      const title = ` ${theme.fg('accent', theme.bold('Active monitors and reminders'))}`;
      const footer = ` ${theme.fg('dim', `${SHORTCUT} to close${bottom > 0 ? ' · ↑/↓ to scroll' : ''}`)}`;
      const border = (line: string) => theme.fg('borderAccent', line);
      const edge = framed ? border('│') : '';
      const panel = [title, ...lines.slice(scroll, scroll + capacity), footer].map((line) => {
        const text = truncateToWidth(line, innerWidth);
        const padding = ' '.repeat(Math.max(0, innerWidth - visibleWidth(text)));
        return `${edge}${text}${padding}${edge}`;
      });
      if (framed) {
        const bar = '─'.repeat(innerWidth);
        panel.unshift(border(`╭${bar}╮`));
        panel.push(border(`╰${bar}╯`));
      }
      return panel.map((line) => theme.bg('toolPendingBg', line));
    },
  };
}

export function registerMonitorUi(pi: ExtensionAPI, active: () => readonly MonitorListing[]): () => void {
  let ui: ExtensionUIContext | undefined;
  let overlay: MonitorOverlay | undefined;
  let lastSummary = '';

  async function toggle(ctx: ExtensionContext) {
    if (ctx.mode !== 'tui') return;
    if (overlay) {
      overlay.close();
      return;
    }
    const monitors = active();
    if (monitors.length === 0) return;
    await ctx.ui.custom<void>(
      (tui, theme, keys, done) => {
        overlay = createOverlay(
          tui,
          theme,
          keys,
          () => {
            overlay = undefined;
            done();
          },
          monitors,
        );
        return overlay;
      },
      { overlay: true, overlayOptions: { width: '80%' } },
    );
  }

  function refresh() {
    if (!ui) return;
    const monitors = active();
    if (monitors.length > 0) overlay?.update(monitors);
    else overlay?.close();
    const text = summary(monitors);
    if (text === lastSummary) return;
    lastSummary = text;
    ui.setWidget(
      WIDGET_KEY,
      text
        ? (_tui, theme) => ({
            render: (width) => [
              truncateToWidth(` ${theme.fg('accent', text)} ${theme.fg('dim', `· ${SHORTCUT}`)}`, width),
            ],
            invalidate: () => {},
          })
        : undefined,
      { placement: 'belowEditor' },
    );
  }

  pi.registerShortcut(SHORTCUT, { description: 'Toggle active monitors and reminders', handler: toggle });
  pi.registerCommand('monitors', {
    description: 'Show active monitors and reminders',
    handler: (_args, ctx) => toggle(ctx),
  });
  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode === 'tui') ui = ctx.ui;
  });
  pi.on('session_shutdown', () => {
    overlay?.close();
    if (lastSummary) ui?.setWidget(WIDGET_KEY, undefined);
    lastSummary = '';
    ui = undefined;
  });
  return refresh;
}
