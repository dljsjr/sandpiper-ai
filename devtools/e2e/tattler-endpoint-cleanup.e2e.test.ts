import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JsonAgentSessionEvent, RpcCommand, RpcResponse } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createIsolatedEnvironment, mockProviderArgs, sourceArgs } from './harness.js';
import { encodeMockScript, MOCK_SCRIPT_ENV_VAR } from './mock-provider.js';

const exitAfterRun = fileURLToPath(new URL('./fixtures/exit-after-run.ts', import.meta.url));

it('runs a Sandpiper turn over RPC and removes its Tattler endpoint on exit without session_shutdown', async () => {
  const reply = 'RPC reply with line\u2028and paragraph\u2029separators';
  const box = createIsolatedEnvironment({
    [MOCK_SCRIPT_ENV_VAR]: encodeMockScript([
      { type: 'toolCall', toolName: 'tool_search', arguments: { query: 'list_peers' } },
      { type: 'toolCall', toolName: 'list_peers', arguments: {} },
      { type: 'text', text: reply },
    ]),
  });
  onTestFinished(box.cleanup);
  const child = spawn('bun', sourceArgs(...mockProviderArgs(), '--mode', 'rpc', '-e', exitAfterRun), {
    cwd: box.cwd,
    env: box.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: AbortSignal.timeout(25_000),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const closed = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  const failed = Promise.withResolvers<never>();
  child.once('error', failed.reject);
  child.stdin.once('error', failed.reject);
  child.once('close', (code, signal) => closed.resolve({ code, signal }));
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed.promise;
  });

  const tattlerDir = join(box.runtimeDir, 'sandpiper');
  const files = () => (existsSync(tattlerDir) ? readdirSync(tattlerDir) : []);
  const sockets = () => files().filter((name) => name.endsWith('.sock'));
  await Promise.race([
    failed.promise,
    (async () => {
      const identityFile = await vi.waitFor(
        () => {
          const name = files().find((entry) => entry.endsWith('.id'));
          if (!name) throw new Error('The RPC session has not published a Tattler endpoint');
          return name;
        },
        { timeout: 20_000, interval: 50 },
      );
      const identity = JSON.parse(readFileSync(join(tattlerDir, identityFile), 'utf8')) as { socketPath: string };
      expect(sockets()).toHaveLength(1);
      expect(sockets().map((name) => join(tattlerDir, name))).toEqual([identity.socketPath]);

      const prompt: RpcCommand = { type: 'prompt', id: 'prompt-1', message: 'List the peers.' };
      child.stdin.write(`${JSON.stringify(prompt)}\n`);
      expect(await closed.promise, stderr).toEqual({ code: 3, signal: null });
      expect(sockets()).toEqual([]);
    })(),
  ]);

  const records = stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as JsonAgentSessionEvent | RpcResponse);
  expect(records.find(({ type }) => type === 'response')).toMatchObject({
    id: 'prompt-1',
    command: 'prompt',
    success: true,
  });
  const tools = records.filter((record) => record.type === 'tool_execution_end');
  expect(tools.map(({ toolName, isError }) => ({ toolName, isError }))).toEqual([
    { toolName: 'tool_search', isError: false },
    { toolName: 'list_peers', isError: false },
  ]);
  expect(records.filter(({ type }) => type === 'message_end').at(-1)).toMatchObject({
    message: { role: 'assistant', content: [{ type: 'text', text: reply }] },
  });
  expect(records.at(-1)).toMatchObject({ type: 'agent_settled', aborted: false });
});
