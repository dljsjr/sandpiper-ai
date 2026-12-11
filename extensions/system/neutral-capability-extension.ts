import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { Host } from '../../packages/core/src/host.js';
import { MonitorScheduler } from '../../packages/core/src/monitor-scheduler.js';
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
    let isIdle = () => false;
    const notifications = createMonitorNotifications(
      (notice) => sendSystemNotification(pi, notice),
      () => isIdle(),
    );
    let scheduler: MonitorScheduler | undefined;
    const active = () => scheduler?.listMonitors().filter(({ status }) => status === 'active') ?? [];
    const refreshUi = registerMonitorUi(pi, active);
    const persistence = createMonitorPersistence(pi, {
      host,
      live: active,
      scheduler: () => getScheduler(),
      withdraw: (id) => {
        scheduler?.withdraw(id);
        notifications.discard(id);
      },
    });
    // The prompt diagnostic loads the schemas without running the scheduler.
    const getScheduler = () =>
      (scheduler ??= new MonitorScheduler({
        now: () => host.now(),
        notify: (notice) => notifications.send(notice, !persistence.late(notice)),
        onActivate: notifications.discard,
        onChange: () => {
          refreshUi();
          persistence.save();
        },
      }));
    registerMonitorTools(pi, {
      host,
      scheduler: getScheduler,
      discard: notifications.discard,
      scriptRegistered: persistence.registered,
    });
    pi.on('session_start', async (_event, ctx) => {
      isIdle = ctx.isIdle;
      await persistence.reconcile(ctx);
    });
    pi.on('session_tree', (_event, ctx) => persistence.reconcile(ctx));
    pi.on('turn_end', (event) => {
      if (event.outcome === 'completed' && event.context.pendingMessages.length === 0) notifications.turnEnded();
    });
    pi.on('session_shutdown', () => {
      persistence.close();
      notifications.close();
      scheduler?.shutdown();
    });
  };
}
