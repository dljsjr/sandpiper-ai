#!/usr/bin/env bun

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { nodeTattlerTransport } from '../../extensions/tattler/tattler-ipc.js';
import { resolveTattlerRuntimeDir } from '../../extensions/tattler/tattler-runtime-dir.js';
import { createNodeHost } from '../core/src/node-host.js';
import { createOutputPort } from './cli_output.js';
import { loadPiCli } from './deferred_pi_import.js';
import { resolvePiMetadata } from './standalone_bootstrap.js';
import { main } from './system_prompt_main.js';

// Extension notifications from the capture turn do not belong in the diagnostic output.
async function withExtensionStdoutDiscarded<T>(render: () => Promise<T>): Promise<T> {
  const stdoutWrite = process.stdout.write;
  const consoleLog = console.log;
  const consoleInfo = console.info;
  const discardWrite = (_chunk: unknown, encodingOrCallback?: unknown, callback?: unknown): boolean => {
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    if (typeof done === 'function') queueMicrotask(() => done());
    return true;
  };
  process.stdout.write = discardWrite as typeof process.stdout.write;
  console.log = () => {};
  console.info = () => {};
  try {
    return await render();
  } finally {
    process.stdout.write = stdoutWrite;
    console.log = consoleLog;
    console.info = consoleInfo;
  }
}

const host = createNodeHost();
const entry = fileURLToPath(import.meta.url);
process.exitCode = await main({
  host,
  startDir: dirname(entry),
  output: createOutputPort(process.stdout, process.stderr.fd),
  resolvePiMetadata,
  loadPi: loadPiCli,
  onePassword: createOnePasswordStartup(host),
  tattlerTransport: nodeTattlerTransport,
  resolveTattlerRuntimeDir: (warn) =>
    resolveTattlerRuntimeDir(
      host,
      {
        processTitle: 'sandpiper-system-prompt',
        userRunDir: host.uid === undefined ? undefined : join('/run/user', String(host.uid)),
        fallbackTmpDir: '/tmp',
      },
      warn,
    ),
  async renderSystemPrompt(options) {
    const { renderSystemPrompt } = await import('./system_prompt_diagnostic.js');
    const { createSandpiperExtensionFactories } = await import('./sandpiper_resources.js');
    return withExtensionStdoutDiscarded(() => renderSystemPrompt(options, createSandpiperExtensionFactories));
  },
  async runPromptEditor(command) {
    const { runPromptEditor } = await import('./prompt_editor/command.js');
    await runPromptEditor({ ...command, entry, executable: process.execPath, execArgs: process.execArgv }, host);
  },
});
