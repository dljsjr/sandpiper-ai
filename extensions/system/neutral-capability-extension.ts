import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { Host } from '../../packages/core/src/host.js';
import { MonitorScheduler } from '../../packages/core/src/monitor-scheduler.js';
import { type CreateProcessOutputBuffer, ProcessManager } from '../../packages/core/src/process-manager.js';
import { sendSystemNotification } from '../../packages/core/src/system-notification.js';
import { createBackgroundProcessOutputBuffer, registerBackgroundProcessTools } from './background-process-tools.js';
import { registerClockHooks } from './clock.js';
import { registerContextManagementHooks } from './context-management.js';
import { createMonitorNotifications } from './monitor-notifications.js';
import { registerMonitorTools } from './monitor-tools.js';
import { registerMonitorUi } from './monitor-ui.js';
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
    const refreshUi = registerMonitorUi(
      pi,
      () => scheduler?.listMonitors().filter(({ status }) => status === 'active') ?? [],
    );
    registerMonitorTools(pi, {
      // The prompt diagnostic loads the schemas without running the scheduler.
      host,
      scheduler: () =>
        (scheduler ??= new MonitorScheduler({
          now: () => host.now(),
          notify: notifications.send,
          onActivate: notifications.discard,
          onChange: refreshUi,
        })),
      discard: notifications.discard,
    });
    pi.on('session_start', (_event, ctx) => {
      isIdle = ctx.isIdle;
    });
    pi.on('turn_end', (event) => {
      if (event.outcome === 'completed' && event.context.pendingMessages.length === 0) notifications.turnEnded();
    });
    pi.on('session_shutdown', () => {
      notifications.close();
      scheduler?.shutdown();
    });
  };
}
