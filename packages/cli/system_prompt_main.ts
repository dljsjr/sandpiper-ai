import type { OnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { createReporter } from '../../extensions/system/reporter.js';
import type { TattlerTransport } from '../../extensions/tattler/tattler-ipc.js';
import type { TattlerRuntimeDirWarning } from '../../extensions/tattler/tattler-outcome.js';
import type { Host } from '../core/src/host.js';
import type { OutputPort } from './cli_output.js';
import { reportStartupFailure, startupFailure } from './cli_startup_failure.js';
import type { PromptEditorCommand } from './prompt_editor/command.js';
import {
  clearInheritedSecretExports,
  configureCliPackageEnvironment,
  type PiMetadata,
} from './standalone_bootstrap.js';
import type { SystemPromptDiagnosticOptions, SystemPromptDiagnosticResult } from './system_prompt_diagnostic.js';

export interface SystemPromptDeps {
  readonly host: Host;
  readonly output: OutputPort;
  readonly startDir: string;
  readonly resolvePiMetadata: () => PiMetadata;
  readonly loadPi: () => Promise<Pick<typeof import('@earendil-works/pi-coding-agent'), 'getAgentDir'>>;
  readonly onePassword: OnePasswordStartup;
  readonly tattlerTransport: TattlerTransport;
  readonly resolveTattlerRuntimeDir: (warn: (outcome: TattlerRuntimeDirWarning) => void) => Promise<string | undefined>;
  readonly renderSystemPrompt: (options: SystemPromptDiagnosticOptions) => Promise<SystemPromptDiagnosticResult>;
  readonly runPromptEditor: (command: Pick<PromptEditorCommand, 'args' | 'cwd' | 'agentDir'>) => Promise<void>;
}

const HELP = `sandpiper-system-prompt - render the effective Sandpiper system prompt

Usage:
  sandpiper-system-prompt [sandpiper options]
  sandpiper-system-prompt --edit [editor options] [sandpiper options]

The command discovers extensions, tools, skills, and context without loading
stored credentials or making a model request. It writes the prompt to stdout.
Use --approve to include untrusted project-local resources. Use --json to
include the paths and locations of file-backed text. Use --blocks to print each
Sandpiper template block before the full prompt.

Use --edit to open the prompt in a Glimpse window instead. You can stage and
preview edits to file-backed text before saving them. Editor options:
  --prompt-source <path>  another file to look for in the prompt (repeatable)
  --edit-title <text>     header title (default: Sandpiper)
  --edit-subtitle <text>  header subtitle`;

function formatDiagnostic({ format, blocks, ...payload }: SystemPromptDiagnosticResult): string {
  if (format === 'json') return JSON.stringify({ ...payload, json: true });
  if (format !== 'blocks' || blocks.length === 0) return payload.prompt;
  const sections = blocks.map(
    ({ key, text }) => `-------- begin ${key} ---------\n${text}\n--------  end ${key}  ---------\n\n`,
  );
  return `${sections.join('')}\n\n${payload.prompt}`;
}

export async function main(deps: SystemPromptDeps): Promise<number> {
  const { host, output } = deps;
  const args = host.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    await output.writeStdout(HELP);
    return 0;
  }
  try {
    clearInheritedSecretExports(host.env);
    host.setTitle('sandpiper-system-prompt');
    host.env.AI_AGENT = 'sandpiper';
    host.env.SANDPIPER_OFFLINE = '1';
    configureCliPackageEnvironment(host, deps.startDir, deps.resolvePiMetadata());
    const pi = await deps.loadPi();
    const agentDir = pi.getAgentDir();
    if (args.includes('--edit')) {
      await deps.runPromptEditor({ args, cwd: host.cwd, agentDir });
      return 0;
    }
    const reporter = createReporter(output.writeStderr);
    const tattlerRuntimeDir = await deps.resolveTattlerRuntimeDir((outcome) => reporter.report(undefined, outcome));
    const result = await deps.renderSystemPrompt({
      args,
      cwd: host.cwd,
      host,
      agentDir,
      onePassword: deps.onePassword,
      tattlerRuntimeDir,
      tattlerTransport: deps.tattlerTransport,
    });
    for (const warning of result.warnings) output.writeStderr(`Warning: ${warning}`);
    await output.writeStdout(formatDiagnostic(result));
    return 0;
  } catch (error) {
    return reportStartupFailure(output, startupFailure(error));
  }
}
