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
import { main } from './standalone_main.js';

const host = createNodeHost();
process.exitCode = await main({
  host,
  startDir: dirname(fileURLToPath(import.meta.url)),
  output: createOutputPort(process.stdout, process.stderr.fd),
  resolvePiMetadata,
  async loadPi() {
    const pi = await loadPiCli();
    return {
      ...pi,
      async main(args, options) {
        await pi.main(args, options);
        return Number(process.exitCode ?? 0);
      },
    };
  },
  onePassword: createOnePasswordStartup(host),
  async bootstrapOnePassword(...args) {
    const { bootstrapOnePassword } = await import('./onepassword_bootstrap.js');
    await bootstrapOnePassword(...args);
  },
  async createExtensionFactories(deps) {
    const { createSandpiperExtensionFactories } = await import('./sandpiper_resources.js');
    return createSandpiperExtensionFactories(deps);
  },
  tattlerTransport: nodeTattlerTransport,
  resolveTattlerRuntimeDir: (warn) =>
    resolveTattlerRuntimeDir(
      host,
      {
        processTitle: 'sandpiper',
        userRunDir: host.uid === undefined ? undefined : join('/run/user', String(host.uid)),
        fallbackTmpDir: '/tmp',
      },
      warn,
    ),
});
