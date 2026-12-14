/** Messages between the monitor runtime on the main thread and its worker threads. */

export interface MonitorWorkerConfig {
  /** Continuous guest computation allowed before the worker pauses. */
  readonly sliceMs: number;
  /** Pause after each slice, which bounds a busy script's share of a core. */
  readonly pauseMs: number;
  /** Deadline for loading the module and for each hook. */
  readonly phaseDeadlineMs: number;
  readonly memoryLimitBytes: number;
}

/** Data a worker receives at startup. */
export interface MonitorWorkerData extends MonitorWorkerConfig {
  /**
   * Shared with the main thread. Index 0: the VM computing right now, or 0. Index 1: a VM the main
   * thread wants interrupted, because the worker cannot answer messages while that VM computes.
   * Index 2: a count of entries into guest code.
   */
  readonly control: SharedArrayBuffer;
}

export type MonitorOutcomeKind = 'completed' | 'failed';

export interface MonitorScriptOutcome {
  readonly kind: MonitorOutcomeKind;
  readonly summary: string;
  readonly data?: unknown;
}

export type MonitorWorkerRequest =
  | { readonly type: 'create'; readonly vmId: number; readonly code: string }
  | { readonly type: 'restore'; readonly vmId: number; readonly snapshot: Uint8Array }
  | { readonly type: 'start'; readonly vmId: number; readonly defaultSummary: string }
  | {
      readonly type: 'settle';
      readonly vmId: number;
      readonly callId: number;
      readonly ok: boolean;
      /** JSON of the value, or of `{ name, message }` for an error. */
      readonly json: string | undefined;
    }
  | { readonly type: 'stop'; readonly vmId: number; readonly reason: string }
  | { readonly type: 'snapshot'; readonly vmId: number }
  | { readonly type: 'dispose'; readonly vmId: number };

export type MonitorWorkerEvent =
  | { readonly type: 'globals'; readonly names: readonly string[] }
  | { readonly type: 'created'; readonly vmId: number }
  | { readonly type: 'createFailed'; readonly vmId: number; readonly error: string }
  | {
      readonly type: 'call';
      readonly vmId: number;
      readonly callId: number;
      readonly name: string;
      readonly args: readonly unknown[];
    }
  | { readonly type: 'send'; readonly vmId: number; readonly name: string; readonly args: readonly unknown[] }
  | { readonly type: 'outcome'; readonly vmId: number; readonly outcome: MonitorScriptOutcome }
  | { readonly type: 'stopped'; readonly vmId: number; readonly error?: string }
  | { readonly type: 'snapshotted'; readonly vmId: number; readonly snapshot: Uint8Array }
  | { readonly type: 'snapshotFailed'; readonly vmId: number; readonly error: string }
  | { readonly type: 'throttled'; readonly vmId: number; readonly pausedMs: number };
