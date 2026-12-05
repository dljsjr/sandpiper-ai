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

const WIDGET_KEY = 'sandpiper:monitors';
const SHORTCUT = 'alt+m';

function summary(monitors: readonly MonitorSnapshot[]): string {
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
  if (trigger.kind === 'source') return `Source: ${trigger.type}`;
  if (trigger.kind !== 'every') return 'One time';
  const interval = trigger.durationMs;
  if (interval % 60_000 === 0) return `Every ${interval / 60_000}m`;
  return `Every ${interval / 1_000}s`;
}

function monitorText(monitor: MonitorSnapshot, theme: Theme): string {
  const { id, type, trigger, nextRunAtMs, deadlineAtMs, message, lastResult } = monitor;
  const name = theme.fg('accent', theme.bold(replaceControlCharacters(id)));
  const kind = type === 'reminder' ? 'Reminder' : 'Monitor';
  const nextRun = nextRunAtMs !== null ? `Next run: ${clock.format(nextRunAtMs)}\n` : '';
  const last = lastResult === null ? '' : `\nLast result: ${lastResult.kind} at ${clock.format(lastResult.atMs)}`;
  const detail = message ?? lastResult?.message;
  return (
    `${name} · ${kind} · ${triggerLabel(trigger)}\n${nextRun}Deadline: ${clock.format(deadlineAtMs)}${last}` +
    (detail ? `\n${replaceControlCharacters(detail)}` : '')
  );
}

interface MonitorOverlay extends Component {
  update(monitors: readonly MonitorSnapshot[]): void;
  close(): void;
}

function createOverlay(
  tui: TUI,
  theme: Theme,
  keys: KeybindingsManager,
  close: () => void,
  monitors: readonly MonitorSnapshot[],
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
      const lines = body.render(width);
      const capacity = Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 2);
      const bottom = Math.max(0, lines.length - capacity);
      scroll = Math.max(0, Math.min(scroll, bottom));
      const title = ` ${theme.fg('accent', theme.bold('Active monitors and reminders'))}`;
      const footer = ` ${theme.fg('dim', `${SHORTCUT} to close${bottom > 0 ? ' · ↑/↓ to scroll' : ''}`)}`;
      return [title, ...lines.slice(scroll, scroll + capacity), footer].map((line) => {
        const text = truncateToWidth(line, width);
        return theme.bg('toolPendingBg', text + ' '.repeat(Math.max(0, width - visibleWidth(text))));
      });
    },
  };
}

export function registerMonitorUi(pi: ExtensionAPI, active: () => readonly MonitorSnapshot[]): () => void {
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
