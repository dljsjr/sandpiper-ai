import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import type { OnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { createReporter, type Reporter } from '../../extensions/system/reporter.js';
import type { TattlerTransport } from '../../extensions/tattler/tattler-ipc.js';
import type { TattlerRuntimeDirWarning } from '../../extensions/tattler/tattler-outcome.js';
import type { Host } from '../core/src/host.js';
import type { OutputPort } from './cli_output.js';
import { type CliStartupFailure, reportStartupFailure, startupFailure } from './cli_startup_failure.js';
import type { bootstrapOnePassword } from './onepassword_bootstrap.js';
import type { SandpiperExtensionDeps } from './sandpiper_resources.js';
import {
  clearInheritedSecretExports,
  configureCliPackageEnvironment,
  type PiMetadata,
} from './standalone_bootstrap.js';

// Pi dispatches these commands before parsing flags and does not export a classifier.
const PI_SUBCOMMANDS = new Set(['auth', 'config', 'install', 'list', 'mcp', 'remove', 'uninstall', 'update']);

type Pi = typeof import('@earendil-works/pi-coding-agent');

type PiCliSurface = Pick<Pi, 'applyAgentDirArg' | 'getAgentDir' | 'parseArgs' | 'VERSION'> & {
  main(args: string[], options: { extensionFactories: InlineExtension[] }): Promise<number>;
};

export interface StandaloneDeps {
  readonly host: Host;
  readonly output: OutputPort;
  readonly startDir: string;
  readonly resolvePiMetadata: () => PiMetadata;
  readonly loadPi: () => Promise<PiCliSurface>;
  readonly onePassword: OnePasswordStartup;
  readonly bootstrapOnePassword: typeof bootstrapOnePassword;
  readonly createExtensionFactories: (deps: SandpiperExtensionDeps) => Promise<InlineExtension[]>;
  readonly tattlerTransport: TattlerTransport;
  readonly resolveTattlerRuntimeDir: (warn: (outcome: TattlerRuntimeDirWarning) => void) => Promise<string | undefined>;
}

type Startup =
  | CliStartupFailure
  | { readonly kind: 'version'; readonly sandpiper: string; readonly pi: string }
  | { readonly kind: 'ready'; readonly run: () => Promise<number> };

function warnAtSessionStart(reporter: Reporter, outcome: TattlerRuntimeDirWarning): InlineExtension {
  let reported = false;
  return {
    name: 'sandpiper-startup-warning',
    factory(pi) {
      pi.on('session_start', (_event, ctx) => {
        if (reported) return;
        reported = true;
        reporter.report(ctx, outcome);
      });
    },
  };
}

async function prepare(deps: StandaloneDeps): Promise<Startup> {
  const { host, output, onePassword } = deps;
  const reporter = createReporter(output.writeStderr);
  clearInheritedSecretExports(host.env);
  host.setTitle('sandpiper');
  host.env.AI_AGENT = 'sandpiper';
  const piMetadata = deps.resolvePiMetadata();
  configureCliPackageEnvironment(host, deps.startDir, piMetadata);

  const pi = await deps.loadPi();
  const args = host.argv.slice(2);
  const agentDirArgs = pi.applyAgentDirArg([...args]);
  if (agentDirArgs.kind === 'error') return startupFailure(agentDirArgs.message);
  const parsed = pi.parseArgs(agentDirArgs.args);
  const invalidArgs = parsed.diagnostics.some(({ type }) => type === 'error');
  const [first] = agentDirArgs.args;
  const piSubcommand = first !== undefined && PI_SUBCOMMANDS.has(first);
  if (parsed.version && !invalidArgs && !piSubcommand) {
    return { kind: 'version', sandpiper: pi.VERSION, pi: piMetadata.version };
  }
  const agentDir = pi.getAgentDir();
  const offline = agentDirArgs.args.includes('--offline') || /^(1|true|yes)$/i.test(host.env.PI_OFFLINE ?? '');
  if (!parsed.help && !parsed.version && !invalidArgs && !offline) {
    await deps.bootstrapOnePassword(host.cwd, agentDir, parsed.projectTrustOverride, onePassword);
    if (onePassword.startupFailure !== undefined) {
      host.onExit(() => {
        const outcome = onePassword.takeStartupFailure();
        if (outcome !== undefined) reporter.report(undefined, outcome);
      });
    }
  }

  let tattlerWarning: TattlerRuntimeDirWarning | undefined;
  const tattlerRuntimeDir = await deps.resolveTattlerRuntimeDir((outcome) => {
    tattlerWarning = outcome;
  });
  const extensionFactories = await deps.createExtensionFactories({
    host,
    onePassword,
    agentDir,
    tattlerRuntimeDir,
    tattlerTransport: deps.tattlerTransport,
    promptChangeDiffDir: host.env.HOME,
    reporter,
  });
  if (tattlerWarning !== undefined) extensionFactories.push(warnAtSessionStart(reporter, tattlerWarning));
  return { kind: 'ready', run: () => pi.main(args, { extensionFactories }) };
}

export async function main(deps: StandaloneDeps): Promise<number> {
  const outcome = await prepare(deps).catch(startupFailure);
  switch (outcome.kind) {
    case 'startup-failed':
      return reportStartupFailure(deps.output, outcome);
    case 'version':
      await deps.output.writeStdout(`Sandpiper ${outcome.sandpiper}\nPi ${outcome.pi}`);
      return 0;
    case 'ready':
      return outcome.run();
  }
}
