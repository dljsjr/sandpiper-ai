import { InteractiveMode } from '@earendil-works/pi-coding-agent';
import type { Terminal } from '@earendil-works/pi-tui';
import xterm from '@xterm/headless';
import { expect, it, onTestFinished, vi } from 'vitest';
import { buildUnboundRuntime, createModelScript, type ModelScript } from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox } from '../../devtools/testing/test-session.js';
import { createMonitorExtension } from './extension-factories.js';

async function open(model: ModelScript) {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const box = await testSandbox();
  vi.stubEnv('PI_CODING_AGENT_DIR', box.agentDir);
  vi.stubEnv('PI_OFFLINE', '1');
  const screen = new xterm.Terminal({ cols: 100, rows: 24, allowProposedApi: true });
  onTestFinished(() => screen.dispose());
  const runtime = await buildUnboundRuntime(box, model, {
    extensions: [createMonitorExtension({ ...createTestHost({ cwd: box.cwd }).host, now: () => Date.now() })],
    tools: ['set_reminder', 'start_monitor', 'stop_monitor'],
  });
  onTestFinished(() => runtime.dispose());
  let input: (data: string) => void;
  screen.onData((data) => input(data));
  const terminal: Terminal = {
    start: (onInput) => {
      input = onInput;
    },
    stop: () => {},
    drainInput: async () => {},
    write: (data) => screen.write(data),
    columns: screen.cols,
    rows: screen.rows,
    kittyProtocolActive: false,
    moveBy: () => {},
    hideCursor: () => {},
    showCursor: () => {},
    clearLine: () => {},
    clearFromCursor: () => {},
    clearScreen: () => {},
    setTitle: () => {},
    setProgress: () => {},
    setProgramStatus: () => {},
  };
  const tui = new InteractiveMode(runtime, { terminal, tuiMode: 'fullscreen', initialThemeSetting: 'dark' });
  onTestFinished(() => tui.stop());
  await tui.init();

  return {
    prompt: (text: string) => runtime.session.prompt(text),
    press: (keys: string) => input(keys),
    rows: () => {
      const buffer = screen.buffer.active;
      return Array.from(
        { length: screen.rows },
        (_, row) =>
          buffer
            .getLine(buffer.viewportY + row)
            ?.translateToString(true)
            .trim() ?? '',
      );
    },
  };
}

it('adds one row below the editor for live reminders and removes it when the last one stops', async () => {
  const terminal = await open(
    createModelScript(
      { toolCall: 'set_reminder', arguments: { id: 'build-ready', after: '5m' } },
      { text: 'Scheduled' },
      { toolCall: 'stop_monitor', arguments: { id: 'build-ready' } },
      { text: 'Canceled' },
    ),
  );
  const status = /1 reminder pending.*alt\+m/i;
  expect(terminal.rows().join('\n')).not.toMatch(status);

  await terminal.prompt('Schedule a reminder.');
  await expect.poll(() => terminal.rows().at(-3)).toMatch(status);

  await terminal.prompt('Cancel the reminder.');
  await expect.poll(() => terminal.rows().join('\n')).not.toMatch(status);
});

it('toggles the live details overlay with Alt+M and closes it when the last entry stops', async () => {
  const terminal = await open(
    createModelScript(
      {
        toolCall: 'set_reminder',
        arguments: { id: 'build-ready', every: '5m', repeat_for: '1h', message: 'Check CI' },
      },
      {
        toolCall: 'start_monitor',
        arguments: {
          id: 'quiet-probe',
          expires_after: '1h',
          code: 'export default async () => { await sleep("1h"); };',
        },
      },
      { text: 'Scheduled' },
      { toolCall: 'stop_monitor', arguments: { id: 'build-ready' } },
      { toolCall: 'stop_monitor', arguments: { id: 'quiet-probe' } },
      { text: 'Canceled' },
    ),
  );
  const grid = () => terminal.rows().join('\n');
  const title = 'Active monitors and reminders';
  const shortcut = '\x1bm';

  await terminal.prompt('Schedule a reminder and a monitor.');
  terminal.press(shortcut);
  await expect.poll(grid, { message: 'Shortcut opens the overlay' }).toContain(title);
  expect(grid()).toMatch(/╭─+╮[^\n]*\n[^\n]*│ Active monitors and reminders +│/);
  expect(grid()).toMatch(/│ alt\+m to close +│[^\n]*\n[^\n]*╰─+╯/);
  expect(grid()).toMatch(/1 monitor active.*1 reminder pending/);
  expect(grid()).toMatch(/quiet-probe[\s\S]*build-ready[\s\S]*Check CI|build-ready[\s\S]*Check CI[\s\S]*quiet-probe/);
  expect(grid()).toContain('Next reminder:');
  expect(grid()).toContain('Expires:');

  terminal.press(shortcut);
  await expect.poll(grid).not.toContain(title);
  const inspecting = terminal.prompt('/monitors');
  await expect.poll(grid, { message: 'Slash command opens the overlay' }).toContain(title);

  await terminal.prompt('Stop both entries.');
  await inspecting;
  await expect.poll(grid).not.toContain(title);

  await terminal.prompt('/monitors');
  terminal.press(shortcut);
  terminal.press('Editor still focused');
  await expect.poll(grid).toContain('Editor still focused');
  expect(grid()).not.toContain(title);
});
