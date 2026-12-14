/** Host calls that create work. Calls that only wait, such as reading the next line, are not paced. */
export type PacedCall = 'exec' | 'spawn' | 'http' | 'read';

/**
 * What each call counts for. Measured duration is deliberately ignored: a build that runs for an hour
 * is waiting, not host work, and counting it would delay every later stage.
 */
const COST_MS: Record<PacedCall, number> = { exec: 200, spawn: 200, http: 500, read: 20 };
const TIME_CONSTANT_MS = 30_000;
/** The sustained share of time a monitor may spend on host work before its calls are delayed. */
const TARGET_LOAD = 0.25;
const MAX_DELAY_MS = 60_000;

/**
 * An exponentially weighted moving average of each monitor's host-work load. Short bursts pass; a
 * sustained loop is delayed in proportion to how far its load exceeds the target.
 */
export class MonitorPacer {
  private load = 0;
  private updatedAt: number;

  constructor(private readonly now: () => number) {
    this.updatedAt = now();
  }

  /** How long to wait before starting the next call. */
  delayMs(): number {
    this.decay();
    if (this.load <= TARGET_LOAD) return 0;
    return Math.min(MAX_DELAY_MS, Math.ceil(TIME_CONSTANT_MS * Math.log(this.load / TARGET_LOAD)));
  }

  record(call: PacedCall): void {
    this.decay();
    this.load += COST_MS[call] / TIME_CONSTANT_MS;
  }

  private decay(): void {
    const now = this.now();
    this.load *= Math.exp(-(now - this.updatedAt) / TIME_CONSTANT_MS);
    this.updatedAt = now;
  }
}
