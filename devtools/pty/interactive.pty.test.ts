import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Terminal } from '@xterm/headless';
import { spawn } from 'bun';
import { expect, it } from 'vitest';
import { createIsolatedEnvironment, mockProviderArgs } from '../e2e/harness.js';
import { encodeMockScript, MOCK_MODEL_ID, MOCK_SCRIPT_ENV_VAR } from '../e2e/mock-provider.js';

const bin = fileURLToPath(new URL('../../packages/cli/bin/sandpiper', import.meta.url));
const freshReply = 'Reply without prior turns.';
const repeatReply = 'Reply with prior turns.';
const poll = { timeout: 10_000 };

function visibleRows(screen: Terminal): string[] {
  const buffer = screen.buffer.active;
  return Array.from({ length: screen.rows }, (_, y) =>
    (buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? '').trimEnd(),
  );
}

function startupChrome(rows: readonly string[], cwd: string) {
  return {
    header: rows.slice(0, 4).map((line) => line.replace(/(sandpiper v)\S+/, '$1<VERSION>')),
    editorAndFooter: rows
      .slice(-5)
      .map((line) => line.replace(cwd, '<CWD>').replace(/^\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kM]?/, '<CONTEXT>')),
  };
}

it.for(['Node', 'Bun'])('runs the fullscreen CLI under %s', async (runtime, { signal, onTestFinished }) => {
  const box = createIsolatedEnvironment({
    TERM: 'xterm-256color',
    [MOCK_SCRIPT_ENV_VAR]: encodeMockScript([
      { type: 'text', text: freshReply },
      { type: 'text', text: repeatReply },
    ]),
  });
  const screen = new Terminal({ cols: 100, rows: 24, allowProposedApi: true });
  onTestFinished(() => {
    screen.dispose();
    box.cleanup();
  });
  writeFileSync(join(box.agentDir, 'settings.json'), JSON.stringify({ quietStartup: 'header' }));
  const sessionDir = join(box.root, 'sessions');
  mkdirSync(sessionDir);
  const runtimeProbe = join(box.root, 'runtime-probe.mjs');
  const runtimeRecord = join(box.root, 'runtime.json');
  writeFileSync(
    runtimeProbe,
    `import { writeFileSync } from 'node:fs';
export default (pi) => pi.on('session_start', () => {
  writeFileSync(${JSON.stringify(runtimeRecord)}, JSON.stringify(process.versions.bun === undefined ? 'Node' : 'Bun'));
});
`,
  );

  let readClosed = false;
  const child = spawn(
    [
      runtime === 'Bun' ? process.execPath : 'node',
      bin,
      '--offline',
      '--session-dir',
      sessionDir,
      ...mockProviderArgs(),
      '-e',
      runtimeProbe,
    ],
    {
      cwd: box.cwd,
      env: box.env,
      signal,
      killSignal: 'SIGKILL',
      terminal: {
        cols: screen.cols,
        rows: screen.rows,
        data: (_pty, bytes) => screen.write(bytes),
        exit: () => {
          readClosed = true;
        },
      },
    },
  );
  const pty = child.terminal!;
  onTestFinished(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
    pty.close();
  });

  // DECRQM lets the test read cursor visibility from xterm, not from the child's output.
  const cursor: { visible?: boolean } = {};
  screen.onData((reply) => {
    if (reply === '\x1b[?25;1$y') cursor.visible = true;
    else if (reply === '\x1b[?25;2$y') cursor.visible = false;
    else if (!readClosed) pty.write(reply);
  });
  async function cursorVisible() {
    cursor.visible = undefined;
    await new Promise<void>((parsed) => screen.write('\x1b[?25$p', parsed));
    return cursor.visible;
  }

  const rows = () => visibleRows(screen);
  const text = () => rows().join('\n');
  const readyScreen = new RegExp(`sandpiper v[\\s\\S]*${MOCK_MODEL_ID}$`);
  await expect.poll(text, poll).toMatch(readyScreen);
  expect(screen.buffer.active.type).toBe('alternate');
  expect(await cursorVisible()).toBe(false);
  // The transcript can include notices about optional tools on PATH. Snapshot the surrounding layout.
  expect(startupChrome(rows(), box.cwd)).toMatchInlineSnapshot(`
    {
      "editorAndFooter": [
        "────────────────────────────────────────────────────────────────────────────────────────────────────",
        "",
        "────────────────────────────────────────────────────────────────────────────────────────────────────",
        "<CWD>",
        "<CONTEXT> (auto)                                                                              mock-1",
      ],
      "header": [
        "",
        " sandpiper v<VERSION>",
        " escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more",
        "",
      ],
    }
  `);

  const draft = 'Discard this draft';
  pty.write(draft);
  await expect.poll(text, poll).toContain(draft);
  pty.write('\x03'); // Ctrl+C clears the editor.
  await expect.poll(text, poll).not.toContain(draft);

  // Narrow enough to wrap a key hint without clipping the editor and footer.
  screen.resize(74, 18);
  pty.resize(74, 18);
  await expect
    .poll(() => {
      const grid = rows();
      return { wrappedHint: grid[3]?.trim(), editorBorder: grid.at(-5), footer: grid.at(-1) };
    }, poll)
    .toEqual({
      wrappedHint: 'ctrl+o more',
      editorBorder: '─'.repeat(74),
      footer: expect.stringMatching(new RegExp(`${MOCK_MODEL_ID}$`)),
    });

  pty.write('First session prompt\r');
  await expect.poll(text, poll).toContain(freshReply);
  expect(JSON.parse(readFileSync(runtimeRecord, 'utf8'))).toBe(runtime);
  expect(text()).toContain('First session prompt');
  pty.write('/new\r');
  await expect
    .poll(() => {
      const grid = text();
      return { ready: readyScreen.test(grid), previousReply: grid.includes(freshReply) };
    }, poll)
    .toEqual({ ready: true, previousReply: false });
  pty.write('Second session prompt\r');
  await expect.poll(text, poll).toContain(freshReply);
  expect(text()).not.toContain('First session prompt');
  expect(text()).not.toContain(repeatReply);

  pty.write('\x04'); // Ctrl+D exits an empty editor.
  await expect.poll(() => [child.exitCode, readClosed], poll).toEqual([0, true]);
  expect(await cursorVisible()).toBe(true);
  expect(screen.buffer.active.type).toBe('normal');
});
