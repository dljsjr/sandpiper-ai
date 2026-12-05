export const MONITOR_SOURCE_LINE_BYTES = 16 * 1024;

export class MonitorSourceLines {
  private readonly line = Buffer.alloc(MONITOR_SOURCE_LINE_BYTES);
  private length = 0;
  private afterCR = false;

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

  write(chunk: Uint8Array): boolean {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      const followsCR = this.afterCR;
      this.afterCR = byte === 13;
      if (byte !== 10 && byte !== 13) {
        if (this.length + i - start >= this.line.length) return false;
        continue;
      }
      if (!(byte === 10 && followsCR)) {
        this.append(chunk.subarray(start, i));
        this.flush();
      }
      start = i + 1;
    }
    this.append(chunk.subarray(start));
    return true;
  }

  finish(): void {
    if (this.length > 0) this.flush();
  }
}
