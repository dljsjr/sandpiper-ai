import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SpillQueue } from './monitor-feed.js';

let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

it('spills to a file past its memory budget and reads everything back in order', () => {
  dir = mkdtempSync(join(tmpdir(), 'monitor-feed-'));
  const queue = new SpillQueue<string>(dir, 'build', 'process');
  const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index} ${'x'.repeat(100)}`);
  for (const line of lines) queue.push(line);
  expect(readdirSync(dir)).toHaveLength(1);
  const read: string[] = [];
  while (!queue.empty) read.push(...queue.take());
  expect(read).toEqual(lines);
  expect(readdirSync(dir)).toHaveLength(0);
});

it('removes its spill file when cleared', () => {
  dir = mkdtempSync(join(tmpdir(), 'monitor-feed-'));
  const queue = new SpillQueue<string>(dir, 'build', 'process');
  for (let index = 0; index < 20_000; index++) queue.push('y'.repeat(100));
  const [file] = readdirSync(dir);
  queue.clear();
  expect(existsSync(join(dir, file as string))).toBe(false);
  expect(queue.empty).toBe(true);
});
