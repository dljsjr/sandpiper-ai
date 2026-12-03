#!/usr/bin/env bun

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeTattlerTransport } from '../../extensions/tattler/tattler-ipc.js';
import { resolveTattlerRuntimeDir } from '../../extensions/tattler/tattler-runtime-dir.js';
import { createNodeHost } from '../core/src/node-host.js';
import { loadPiCli } from './deferred_pi_import.js';
import {
  clearInheritedSecretExports,
  configurePiEnvironment,
  mirrorPiSandpiperEnvironment,
  resolveStandalonePaths,
} from './standalone_bootstrap.js';

interface PiMetadata {
  readonly packageDir: string;
  readonly version: string;
}

function resolvePiMetadata(): PiMetadata {
  const piDistDir = dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
  const piPackageDir = dirname(piDistDir);
  const packageJson = JSON.parse(readFileSync(join(piPackageDir, 'package.json'), 'utf-8')) as {
    version: string;
  };
  return { packageDir: piPackageDir, version: packageJson.version };
}

async function writeStdout(text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${text}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

// Rendering runs a real turn against a capture provider, so extensions may write to stdout in
// response to it (terminal notifications on agent_end, for example). That output belongs to a
// turn nobody asked for: drop it, so stdout carries only the diagnostic's output and stderr only
// real warnings.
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

function printHelp(): void {
  console.log(`sandpiper-system-prompt - render the effective Sandpiper system prompt

Usage:
  sandpiper-system-prompt [sandpiper options]
  sandpiper-system-prompt --edit [editor options] [sandpiper options]

The command performs normal extension, tool, skill, and context discovery without
loading stored provider credentials or sending a request to a model. The rendered
prompt is written to stdout. Use
--approve to include untrusted project-local resources and --json to include
file-backed prompt source metadata.

--edit opens the prompt in a Glimpse window instead, where edits to file-backed
parts are staged, previewed as diffs, and written to their files. Editor options:
  --prompt-source <path>  another file to look for in the prompt (repeatable)
  --edit-title <text>     header title (default: Sandpiper)
  --edit-subtitle <text>  header subtitle`);
}

const processTitle = 'sandpiper-system-prompt';
const host = createNodeHost();
const args = host.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  printHelp();
} else {
  try {
    clearInheritedSecretExports(host.env);
    host.setTitle(processTitle);
    host.env.AI_AGENT = 'sandpiper';
    host.env.PI_OFFLINE = '1';
    const scriptDir = dirname(fileURLToPath(import.meta.url));
    const standalonePaths = resolveStandalonePaths({
      startDir: scriptDir,
      env: host.env,
    });
    const piMetadata = resolvePiMetadata();

    configurePiEnvironment(
      {
        cwd: host.cwd,
        packageDir: standalonePaths.packageDir,
        piPackageDir: piMetadata.packageDir,
        piVersion: piMetadata.version,
      },
      host.env,
    );
    mirrorPiSandpiperEnvironment(host.env);
    const { getAgentDir } = await loadPiCli();
    const agentDir = getAgentDir();

    if (args.includes('--edit')) {
      const { runPromptEditor } = await import('./prompt_editor/command.js');
      await runPromptEditor(
        {
          args,
          cwd: host.cwd,
          agentDir,
          entry: fileURLToPath(import.meta.url),
          executable: process.execPath,
          execArgs: process.execArgv,
        },
        host,
      );
    } else {
      const { createOnePasswordStartup } = await import('../../extensions/onepassword/startup.js');
      const { renderSystemPrompt } = await import('./system_prompt_diagnostic.js');
      const tattlerRuntimeDir = await resolveTattlerRuntimeDir(
        host,
        {
          processTitle,
          userRunDir: host.uid === undefined ? undefined : join('/run/user', String(host.uid)),
          fallbackTmpDir: '/tmp',
        },
        (message) => console.error(message),
      );
      const result = await withExtensionStdoutDiscarded(() =>
        renderSystemPrompt({
          args,
          cwd: host.cwd,
          host,
          agentDir,
          onePassword: createOnePasswordStartup(host),
          tattlerRuntimeDir,
          tattlerTransport: nodeTattlerTransport,
        }),
      );
      for (const warning of result.warnings) {
        console.error(`Warning: ${warning}`);
      }
      await writeStdout(result.json ? JSON.stringify(result) : result.prompt);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    host.setExitCode(1);
  }
}
