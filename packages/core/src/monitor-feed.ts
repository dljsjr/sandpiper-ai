import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, openSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const MEMORY_BYTES = 1024 * 1024;
const BATCH_ITEMS = 256;
const BATCH_BYTES = 64 * 1024;
const READ_CHUNK = 64 * 1024;

export function monitorTempPath(tmpDir: string, monitorId: string, label: string, extension: string): string {
  const safe = `${monitorId}-${label}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);
  return join(tmpDir, `sandpiper-monitor-${safe}-${randomBytes(8).toString('hex')}${extension}`);
}

/**
 * Items waiting for a script to read them. Memory holds up to 1 MiB; later items go to a temp file
 * that reads drain in order, so a script that falls behind never loses output.
 */
export class SpillQueue<T> {
  private memory: { item: T; bytes: number }[] = [];
  private memoryBytes = 0;
  private file: string | undefined;
  private written = 0;
  private readOffset = 0;
  private carry = '';

  constructor(
    private readonly tmpDir: string,
    private readonly monitorId: string,
    private readonly label: string,
  ) {}

  get empty(): boolean {
    return this.memory.length === 0 && this.file === undefined;
  }

  push(item: T): void {
    const json = JSON.stringify(item);
    const bytes = Buffer.byteLength(json);
    if (this.file === undefined && this.memoryBytes + bytes <= MEMORY_BYTES) {
      this.memory.push({ item, bytes });
      this.memoryBytes += bytes;
      return;
    }
    this.file ??= monitorTempPath(this.tmpDir, this.monitorId, this.label, '.jsonl');
    appendFileSync(this.file, `${json}\n`);
    this.written += bytes + 1;
  }

  take(): T[] {
    const items: T[] = [];
    let bytes = 0;
    while (this.memory.length > 0 && items.length < BATCH_ITEMS && bytes < BATCH_BYTES) {
      const next = this.memory.shift() as { item: T; bytes: number };
      this.memoryBytes -= next.bytes;
      bytes += next.bytes;
      items.push(next.item);
    }
    if (this.memory.length === 0 && this.file !== undefined && items.length < BATCH_ITEMS) {
      items.push(...this.readSpilled(BATCH_ITEMS - items.length));
    }
    return items;
  }

  clear(): void {
    this.memory = [];
    this.memoryBytes = 0;
    this.dropFile();
  }

  private readSpilled(limit: number): T[] {
    const file = this.file as string;
    const items: T[] = [];
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.allocUnsafe(READ_CHUNK);
      while (items.length < limit && this.readOffset < this.written) {
        const read = readSync(fd, buffer, 0, Math.min(READ_CHUNK, this.written - this.readOffset), this.readOffset);
        if (read === 0) break;
        this.readOffset += read;
        const lines = (this.carry + buffer.toString('utf8', 0, read)).split('\n');
        this.carry = lines.pop() ?? '';
        for (const line of lines) items.push(JSON.parse(line) as T);
      }
    } finally {
      closeSync(fd);
    }
    if (this.readOffset >= this.written && this.carry === '') this.dropFile();
    return items;
  }

  private dropFile(): void {
    if (this.file === undefined) return;
    rmSync(this.file, { force: true });
    this.file = undefined;
    this.written = 0;
    this.readOffset = 0;
    this.carry = '';
  }
}
