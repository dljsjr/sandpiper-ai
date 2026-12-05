import type { MonitorEvent, MonitorInvocation } from './monitor-script.js';

const MAX_EVENTS = 32;
// Leave room for JSON framing and state in the VM input envelope.
const MAX_EVENT_BYTES = 1_048_576;

export class MonitorEventBuffer {
  private readonly queue: { event: MonitorEvent; bytes: number }[] = [];
  private bytes = 0;
  private dropped = 0;
  ended?: { error?: string };

  get pending(): boolean {
    return this.queue.length > 0;
  }

  push(event: MonitorEvent): void {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    this.queue.push({ event, bytes });
    this.bytes += bytes;
    while (this.queue.length > MAX_EVENTS || this.bytes > MAX_EVENT_BYTES) {
      const oldest = this.queue.shift();
      if (!oldest) break;
      this.bytes -= oldest.bytes;
      this.dropped++;
    }
  }

  take(): MonitorInvocation {
    const events = this.queue.splice(0).map((item) => item.event);
    const { dropped } = this;
    this.bytes = 0;
    this.dropped = 0;
    return { kind: 'event', events, dropped };
  }
}
