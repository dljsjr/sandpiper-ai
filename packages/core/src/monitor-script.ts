export type MonitorHeaders = Record<string, string | { readonly env: string; readonly prefix?: string }>;

export type MonitorEvent = { readonly type: 'sse'; readonly event: string; readonly id: string; readonly data: string };

export type MonitorIOArgs =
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
