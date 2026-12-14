import type { Host } from './host.js';
import { checkMonitorScript } from './monitor-check.js';
import { MonitorInputError, validateId } from './monitor-plan.js';
import { MonitorRuntime } from './monitor-runtime.js';
import {
  type ScriptListing,
  ScriptMonitor,
  type ScriptMonitorSpec,
  type ScriptNotice,
  type ScriptResumeState,
} from './monitor-script-host.js';

export const MAX_RUNNING_SCRIPTS = 32;
const MAX_ENDED_SCRIPTS = 64;
const MAX_SCRIPT_HISTORY = 16;

export interface ScriptDetails extends ScriptListing {
  readonly history: readonly ScriptNotice[];
}

export interface ScriptMonitorsOptions {
  readonly host: Host;
  readonly now: () => number;
  readonly notice: (notice: ScriptNotice) => void;
  readonly log: (id: string, text: string) => void;
  readonly changed: () => void;
  /** A running script ended on its own or was stopped; withdrawn scripts are not reported. */
  readonly ended: (listing: ScriptListing) => void;
  readonly runtime?: MonitorRuntime;
}

interface Running {
  readonly monitor: ScriptMonitor;
  readonly history: ScriptNotice[];
  withdrawn: boolean;
}

/** All scripted monitors of one session runtime. */
export class ScriptMonitors {
  private runtime: MonitorRuntime | undefined;
  private readonly running = new Map<string, Running>();
  private readonly ended = new Map<string, ScriptDetails>();
  private closed = false;

  constructor(private readonly options: ScriptMonitorsOptions) {
    this.runtime = options.runtime;
  }

  has(id: string): boolean {
    return this.running.has(id);
  }

  get runningCount(): number {
    return this.running.size;
  }

  /** Check the script, load it, and start it. Throws `MonitorInputError` with every problem found. */
  async start(spec: ScriptMonitorSpec): Promise<{ listing: ScriptListing; warnings: readonly string[] }> {
    validateId(spec.id);
    this.reserve(spec.id);
    const runtime = this.ensureRuntime();
    const { errors, warnings } = checkMonitorScript(spec.code, await runtime.globalNames());
    if (errors.length > 0) throw new MonitorInputError(errors.join('\n'));
    this.reserve(spec.id);
    const entry: Running = { monitor: undefined as unknown as ScriptMonitor, history: [], withdrawn: false };
    this.running.set(spec.id, entry);
    try {
      const monitor = await ScriptMonitor.start(spec, this.services(entry));
      Object.assign(entry, { monitor });
    } catch (error) {
      this.running.delete(spec.id);
      throw error instanceof MonitorInputError ? error : new MonitorInputError(errorText(error));
    }
    this.ended.delete(spec.id);
    this.options.changed();
    return { listing: entry.monitor.listing(), warnings };
  }

  async resume(spec: ScriptMonitorSpec, state: ScriptResumeState): Promise<ScriptListing> {
    this.reserve(spec.id);
    const entry: Running = { monitor: undefined as unknown as ScriptMonitor, history: [], withdrawn: false };
    this.running.set(spec.id, entry);
    try {
      Object.assign(entry, { monitor: await ScriptMonitor.resume(spec, this.services(entry), state) });
    } catch (error) {
      this.running.delete(spec.id);
      throw error;
    }
    this.options.changed();
    return entry.monitor.listing();
  }

  listings(): ScriptListing[] {
    const running = [...this.running.values()].flatMap(({ monitor }) => (monitor ? [monitor.listing()] : []));
    const ended = [...this.ended.values()]
      .filter(({ id }) => !this.running.has(id))
      .map(({ history: _history, ...listing }) => listing);
    return [...running, ...ended];
  }

  details(id: string): ScriptDetails | undefined {
    const entry = this.running.get(id);
    if (entry?.monitor) return { ...entry.monitor.listing(), history: entry.history.slice() };
    const ended = this.ended.get(id);
    return ended && { ...ended, history: ended.history.slice() };
  }

  spec(id: string): ScriptMonitorSpec | undefined {
    return this.running.get(id)?.monitor?.spec;
  }

  async stop(id: string): Promise<ScriptListing | undefined> {
    const entry = this.running.get(id);
    if (!entry?.monitor) return undefined;
    await entry.monitor.stop('stopped');
    return this.ended.get(id) ?? entry.monitor.listing();
  }

  /** Capture a running script for later resumption, then end it without hooks or notices. */
  async withdraw(id: string, capture: boolean): Promise<ScriptResumeState | undefined> {
    const entry = this.running.get(id);
    if (!entry?.monitor) return undefined;
    const state = capture ? await entry.monitor.capture().catch(() => undefined) : undefined;
    entry.withdrawn = true;
    entry.monitor.withdraw();
    return state;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const id of [...this.running.keys()]) await this.withdraw(id, false);
    this.ended.clear();
    await this.runtime?.close();
    this.runtime = undefined;
  }

  private reserve(id: string): void {
    if (this.closed) throw new MonitorInputError('Monitors are closed');
    if (this.running.has(id)) throw new MonitorInputError('A monitor with this id is already active');
    if (this.running.size >= MAX_RUNNING_SCRIPTS) {
      throw new MonitorInputError(`At most ${MAX_RUNNING_SCRIPTS} scripted monitors can run at once`);
    }
  }

  private ensureRuntime(): MonitorRuntime {
    this.runtime ??= new MonitorRuntime();
    return this.runtime;
  }

  private services(entry: Running) {
    return {
      runtime: this.ensureRuntime(),
      host: this.options.host,
      now: this.options.now,
      notice: (notice: ScriptNotice) => {
        entry.history.push(notice);
        if (entry.history.length > MAX_SCRIPT_HISTORY) entry.history.shift();
        this.options.notice(notice);
      },
      log: this.options.log,
      changed: this.options.changed,
      ended: (monitor: ScriptMonitor) => {
        const id = monitor.spec.id;
        if (this.running.get(id) !== entry) return;
        this.running.delete(id);
        if (entry.withdrawn) {
          this.options.changed();
          return;
        }
        const listing = monitor.listing();
        this.ended.delete(id);
        this.ended.set(id, { ...listing, history: entry.history });
        if (this.ended.size > MAX_ENDED_SCRIPTS) {
          const oldest = this.ended.keys().next();
          if (!oldest.done) this.ended.delete(oldest.value);
        }
        this.options.changed();
        this.options.ended(listing);
      },
    };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
