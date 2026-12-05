export type MonitorJson = null | boolean | number | string | MonitorJson[] | { [key: string]: MonitorJson };
export type MonitorState = Record<string, MonitorJson>;
export type MonitorHeaders = Record<string, string | { readonly env: string; readonly prefix?: string }>;

export type MonitorSource =
  | { readonly type: 'process'; readonly command: string; readonly args?: readonly string[] }
  | { readonly type: 'file'; readonly path: string }
  | { readonly type: 'sse'; readonly url: string; readonly headers?: MonitorHeaders };

export type MonitorEvent =
  | { readonly type: 'process'; readonly stream: 'stdout' | 'stderr'; readonly line: string }
  | { readonly type: 'file'; readonly event: 'change' | 'rename'; readonly path: string }
  | { readonly type: 'sse'; readonly event: string; readonly id: string; readonly data: string };

export type MonitorInvocation =
  | { readonly kind: 'tick'; readonly scheduledAtMs: number; readonly missedTicks: number }
  | { readonly kind: 'event'; readonly events: readonly MonitorEvent[]; readonly dropped: number };

export type MonitorResult =
  | { readonly kind: 'quiet' }
  | { readonly kind: 'notify' | 'done'; readonly summary: string; readonly data?: MonitorJson };

export interface MonitorProgram {
  preflight(sample: MonitorInvocation, signal: AbortSignal): Promise<readonly string[]>;
  run(
    input: MonitorInvocation,
    state: MonitorState,
    signal: AbortSignal,
  ): Promise<{ result: MonitorResult; state: MonitorState }>;
}

export type MonitorIOArgs =
  | { readonly name: 'exec'; readonly command: string; readonly args: readonly string[]; readonly timeoutMs: number }
  | {
      readonly name: 'http';
      readonly url: URL;
      readonly method: string;
      readonly headers: MonitorHeaders;
      readonly body: string | undefined;
      readonly timeoutMs: number;
    }
  | { readonly name: 'read'; readonly path: string };

export type MonitorIOName = MonitorIOArgs['name'];
export type MonitorIOCall = (call: MonitorIOArgs, signal: AbortSignal) => Promise<unknown>;

export interface MonitorSourceSink {
  event(event: MonitorEvent): void;
  end(error?: string): void;
}

// A source whose teardown can fail returns an idempotent closer with a bounded diagnostic.
export type OpenMonitorSource = (
  source: MonitorSource,
  sink: MonitorSourceSink,
  signal: AbortSignal,
) => undefined | (() => string | undefined);
