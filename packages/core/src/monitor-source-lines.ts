export const MONITOR_SOURCE_LINE_BYTES = 16 * 1024;
const CUT_MARKER = ' [line cut at 16 KiB]';

export class MonitorSourceLines {
  private readonly line = Buffer.alloc(MONITOR_SOURCE_LINE_BYTES);
  private length = 0;
  private afterCR = false;
  private skipping = false;

  constructor(private readonly emit: (line: string) => void) {}

  private append(chunk: Uint8Array): void {
    this.line.set(chunk, this.length);
    this.length += chunk.length;
  }

  private flush(): void {
    const line = this.line.toString('utf8', 0, this.length);
    this.length = 0;
    this.emit(line);
  }

  /** Returns false when a line exceeded the buffer. With `cut`, the line is shortened instead. */
  write(chunk: Uint8Array, cut = false): boolean {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      const followsCR = this.afterCR;
      this.afterCR = byte === 13;
      if (byte !== 10 && byte !== 13) {
        if (this.skipping) {
          start = i + 1;
          continue;
        }
        if (this.length + i - start >= this.line.length) {
          if (!cut) return false;
          this.append(chunk.subarray(start, i));
          this.length = this.line.length - CUT_MARKER.length;
          this.line.write(CUT_MARKER, this.length);
          this.length += CUT_MARKER.length;
          this.flush();
          this.skipping = true;
          start = i + 1;
        }
        continue;
      }
      if (this.skipping) this.skipping = false;
      else if (!(byte === 10 && followsCR)) {
        this.append(chunk.subarray(start, i));
        this.flush();
      }
      start = i + 1;
    }
    if (!this.skipping) this.append(chunk.subarray(start));
    return true;
  }

  /** Bytes of an unfinished line, which a resumed reader must read again. */
  get pendingBytes(): number {
    return this.skipping ? 0 : this.length;
  }

  finish(): void {
    if (this.length > 0) this.flush();
  }
}
