import { promptEditorPage } from '../../../devtools/build/prompt-editor-page.js' with { type: 'macro' };
import type { Host } from '../../core/src/host.js';
import { getSandpiperUserProfilePath } from '../../core/src/user-profile.js';
import { runPromptDiagnostic } from './diagnostic.js';
import { loadGlimpse, openGlimpseWindow } from './glimpse.js';
import { parsePromptEditorOptions } from './options.js';
import { openSourceWithSystem, runEditorSession } from './session.js';
import { PromptEditorState } from './state.js';

export interface PromptEditorCommand {
  /** The command line, including `--edit` and the editor flags. */
  readonly args: readonly string[];
  readonly cwd: string;
  readonly agentDir: string;
  readonly executable: string;
  readonly execArgs: readonly string[];
  /** The diagnostic entry script, run again without `--edit` for each render. */
  readonly entry: string;
}

/** `sandpiper-system-prompt --edit`: opens the rendered prompt in an editor window until the window closes. */
export async function runPromptEditor(
  command: PromptEditorCommand,
  host: Pick<Host, 'env' | 'run' | 'platform' | 'spawn'>,
): Promise<void> {
  const options = parsePromptEditorOptions(command.args, command.cwd);
  const glimpse = await loadGlimpse(host.env);
  const state = await PromptEditorState.create({
    render: () =>
      runPromptDiagnostic(
        {
          program: command.executable,
          args: [...command.execArgs, command.entry, '--json', ...options.diagnosticArgs],
          cwd: command.cwd,
          env: host.env,
        },
        host,
      ),
    catalog: {
      promptSources: options.promptSources,
      userProfile: getSandpiperUserProfilePath(command.agentDir),
    },
    identity: { key: options.title.toLowerCase(), name: options.title, job: options.subtitle ?? options.title },
  });
  const window = openGlimpseWindow(glimpse, promptEditorPage(), {
    width: 1280,
    height: 900,
    title: `${options.title} · System Prompt Editor`,
  });
  await runEditorSession(window, state, {
    openSource: (path, reveal) => openSourceWithSystem(path, reveal, host),
    watchIntervalMs: 1000,
  });
}
