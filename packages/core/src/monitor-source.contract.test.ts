import { once } from 'node:events';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { MonitorEvent } from './monitor-script.js';
import { createMonitorSourceOpener } from './monitor-source.js';
import { createNodeHost } from './node-host.js';

const host = { ...createNodeHost(), env: {} };

async function monitorFixture() {
  const cwd = await mkdtemp(join(host.tmpDir, 'sandpiper-monitor-source-'));
  const controller = new AbortController();
  onTestFinished(async () => {
    controller.abort();
    await rm(cwd, { recursive: true, force: true });
  });
  const events: MonitorEvent[] = [];
  const end = vi.fn();
  return {
    cwd,
    controller,
    events,
    end,
    sink: { event: (event: MonitorEvent) => events.push(event), end },
  };
}

it('observes writes and atomic replacement of a file resolved against the session directory', async () => {
  const { cwd, sink, controller, events, end } = await monitorFixture();
  const path = join(cwd, 'target');
  const replacement = join(cwd, 'replacement');
  await writeFile(path, 'initial');
  createMonitorSourceOpener(host, cwd)({ type: 'file', path: 'target' }, sink, controller.signal);
  await writeFile(path, 'changed');
  await vi.waitFor(() => expect(events).toContainEqual({ type: 'file', event: 'change', path }), { timeout: 3_000 });
  events.length = 0;
  await writeFile(join(cwd, 'sibling'), 'not monitored');
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(events).toHaveLength(0);
  await writeFile(replacement, 'new inode');
  await rename(replacement, path);
  await vi.waitFor(() => expect(events).toContainEqual({ type: 'file', event: 'rename', path }), { timeout: 3_000 });
  events.length = 0;
  await writeFile(path, 'changed after rename');
  await vi.waitFor(() => expect(events).toContainEqual({ type: 'file', event: 'change', path }), { timeout: 3_000 });
  controller.abort();
  const count = events.length;
  await writeFile(path, 'changed after stop');
  expect(events).toHaveLength(count);
  expect(end).not.toHaveBeenCalled();
});

it.skipIf(host.platform === 'win32')('drains real stdout and stderr before reporting process EOF', async () => {
  const { cwd, sink, controller, events, end } = await monitorFixture();
  createMonitorSourceOpener(host, cwd)(
    {
      type: 'process',
      command: process.execPath,
      args: ['-e', "process.stdout.write('first\\nlast'); process.stderr.write('detail');"],
    },
    sink,
    controller.signal,
  );
  await vi.waitFor(() => expect(end).toHaveBeenCalledExactlyOnceWith(undefined), { timeout: 5_000 });
  expect(events).toEqual([
    { type: 'process', stream: 'stdout', line: 'first' },
    { type: 'process', stream: 'stdout', line: 'last' },
    { type: 'process', stream: 'stderr', line: 'detail' },
  ]);
});

it.skipIf(host.platform === 'win32')('kills an output producer and its descendants on stop', async () => {
  const { cwd, sink, controller, events, end } = await monitorFixture();
  createMonitorSourceOpener(host, cwd)(
    {
      type: 'process',
      command: process.execPath,
      args: [
        '-e',
        `const { spawn } = require('node:child_process');
         const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { stdio: 'ignore' });
         console.log(process.pid + ' ' + child.pid);
         setInterval(() => {}, 1_000);`,
      ],
    },
    sink,
    controller.signal,
  );
  const event = await vi.waitFor(
    () => {
      const first = events[0];
      if (first?.type !== 'process') throw new Error('Process has not reported its PIDs');
      return first;
    },
    { timeout: 5_000 },
  );
  const pids = event.line.split(' ');
  expect(pids).toHaveLength(2);
  expect(pids.every((pid) => /^[1-9]\d*$/.test(pid))).toBe(true);
  controller.abort();
  for (const pid of pids) {
    await vi.waitFor(
      async () => {
        const { stdout } = await host.run('/bin/ps', ['-o', 'stat=', '-p', pid], { cwd, env: {} });
        const status = stdout.trim();
        expect(status === '' || status.startsWith('Z')).toBe(true);
      },
      { timeout: 5_000 },
    );
  }
  expect(end).not.toHaveBeenCalled();
});

it('streams over loopback, reconnects with an exact UTF-8 ID, and closes a live connection on stop', async () => {
  const { cwd, sink, controller, events, end } = await monitorFixture();
  const headers: (string | undefined)[] = [];
  let disconnected = false;
  const server = createServer((request, response) => {
    headers.push(request.headers['last-event-id']?.toString());
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (headers.length === 1) {
      response.end('id: 🪺\ndata: first\n\n');
    } else {
      response.once('close', () => {
        disconnected = true;
      });
      response.write('data: second\n\n');
    }
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback server address');
  createMonitorSourceOpener(host, cwd)(
    { type: 'sse', url: `http://127.0.0.1:${address.port}/events` },
    sink,
    controller.signal,
  );
  await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 5_000 });
  controller.abort();
  await vi.waitFor(() => expect(disconnected).toBe(true), { timeout: 5_000 });
  expect(headers).toEqual([undefined, Buffer.from('🪺').toString('latin1')]);
  expect(events).toEqual([
    { type: 'sse', event: 'message', id: '🪺', data: 'first' },
    { type: 'sse', event: 'message', id: '🪺', data: 'second' },
  ]);
  expect(end).not.toHaveBeenCalled();
});
