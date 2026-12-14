import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { Host } from '../../packages/core/src/host.js';
import { MonitorScheduler } from '../../packages/core/src/monitor-scheduler.js';
import { ScriptMonitors } from '../../packages/core/src/monitor-scripts.js';
import { type CreateProcessOutputBuffer, ProcessManager } from '../../packages/core/src/process-manager.js';
import { sendSystemNotification } from '../../packages/core/src/system-notification.js';
import { createBackgroundProcessOutputBuffer, registerBackgroundProcessTools } from './background-process-tools.js';
import { registerClockHooks } from './clock.js';
import { registerContextManagementHooks } from './context-management.js';
import { createMonitorNotifications } from './monitor-notifications.js';
import { createMonitorPersistence } from './monitor-persistence.js';
import { registerMonitorTools } from './monitor-tools.js';
import { registerMonitorUi } from './monitor-ui.js';
import { registerSessionSummaryHooks } from './session-summaries.js';
import {
  createSkillLoadingOperations,
  registerSkillLoadingTool,
  type SkillLoadingToolOperations,
} from './skill-loading-tool.js';
import { registerTurnControlTool } from './turn-control-tool.js';

export function createSkillLoadingExtension(
  agentDir: string,
  operations: SkillLoadingToolOperations = createSkillLoadingOperations(agentDir),
): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerSkillLoadingTool(pi, operations);
  };
}

export function createTurnControlExtension(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerTurnControlTool(pi);
  };
}

export function createContextManagementExtension(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerContextManagementHooks(pi);
  };
}

export function createSessionSummaryExtension(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerSessionSummaryHooks(pi);
  };
}

export function createClockExtension(now: () => number, timeZone: string): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerClockHooks(pi, now, timeZone);
  };
}

export interface BackgroundProcessExtensionOptions {
  readonly host: Pick<Host, 'spawn' | 'env' | 'onExit'>;
  readonly createOutputBuffer?: CreateProcessOutputBuffer;
}

export function createBackgroundProcessExtension(options: BackgroundProcessExtensionOptions): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const processManager = new ProcessManager({
      host: options.host,
      createOutputBuffer: options.createOutputBuffer ?? createBackgroundProcessOutputBuffer,
    });
    registerBackgroundProcessTools(pi, processManager, (notification) => sendSystemNotification(pi, notification));
  };
}

export function createMonitorExtension(host: Host): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const notifications = createMonitorNotifications({
      notify: (notice) => sendSystemNotification(pi, notice),
      tmpDir: host.tmpDir,
    });
    // The prompt diagnostic loads the tool schemas without starting a scheduler or monitor workers.
    let reminders: MonitorScheduler | undefined;
    let scripts: ScriptMonitors | undefined;
    const activeReminders = () => reminders?.listMonitors().filter(({ status }) => status === 'active') ?? [];
    const runningScripts = () => scripts?.listings().filter(({ status }) => status === 'running') ?? [];
    const refreshUi = registerMonitorUi(pi, () => [...activeReminders(), ...runningScripts()]);
    const changed = () => {
      refreshUi();
      persistence.save();
    };
    const persistence = createMonitorPersistence(pi, {
      reminders: () => getReminders(),
      scripts: () => getScripts(),
      activeReminders,
      runningScripts,
      withdrawReminder: (id) => {
        reminders?.withdraw(id);
        notifications.discard(id);
      },
      deliver: (update, wake) => notifications.add(update, wake),
      logFile: (id) => notifications.logFile(id),
      now: () => host.now(),
    });
    const getReminders = () =>
      (reminders ??= new MonitorScheduler({
        now: () => host.now(),
        notify: (notice) => notifications.add(notice, !persistence.late(notice)),
        onActivate: notifications.discard,
        onChange: changed,
      }));
    const getScripts = () =>
      (scripts ??= new ScriptMonitors({
        host,
        now: () => host.now(),
        notice: (notice) => notifications.add(notice, !persistence.late(notice)),
        log: (id, text) => notifications.log(id, text),
        changed,
        ended: (listing) => persistence.scriptEnded(listing),
      }));
    registerMonitorTools(pi, {
      reminders: getReminders,
      scripts: getScripts,
      discard: notifications.discard,
      logFile: (id) => notifications.logFile(id),
      scriptStarted: (spec, origin) => persistence.scriptStarted(spec, origin),
      now: () => host.now(),
    });
    pi.on('session_start', (event, ctx) => persistence.reconcile(ctx, event));
    pi.on('session_tree', (_event, ctx) => persistence.reconcile(ctx));
    pi.on('agent_start', () => notifications.runStarted());
    pi.on('turn_end', (event) => {
      if (event.outcome === 'completed' && event.context.pendingMessages.length === 0) notifications.turnEnded();
    });
    pi.on('agent_settled', (event) => notifications.runSettled(event.aborted));
    pi.on('session_before_compact', () => notifications.compactionStarted());
    pi.on('session_compact', () => notifications.compactionEnded());
    pi.on('session_compact_failed', () => notifications.compactionEnded());
    pi.on('tool_result', (event) => {
      // Writing a monitor needs its API reference, so loading start_monitor loads monitor_api with it.
      const loaded = (event.details as { loaded?: unknown } | undefined)?.loaded;
      if (event.toolName !== 'tool_search' || !Array.isArray(loaded) || !loaded.includes('start_monitor')) return;
      const active = pi.getActiveTools();
      if (!active.includes('monitor_api')) pi.setActiveTools([...active, 'monitor_api']);
    });
    pi.on('session_shutdown', async (_event, ctx) => {
      try {
        await persistence.shutdown(ctx);
      } finally {
        notifications.close();
        reminders?.shutdown();
        await scripts?.close();
      }
    });
  };
}
