import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { Host } from '../../packages/core/src/host.js';
import { type CreateProcessOutputBuffer, ProcessManager } from '../../packages/core/src/process-manager.js';
import { sendSystemNotification } from '../../packages/core/src/system-notification.js';
import { createBackgroundProcessOutputBuffer, registerBackgroundProcessTools } from './background-process-tools.js';
import { registerClockHooks } from './clock.js';
import { registerContextManagementHooks } from './context-management.js';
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
