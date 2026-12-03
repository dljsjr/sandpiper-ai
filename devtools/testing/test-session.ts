import { onTestFinished } from 'vitest';
import { createSandbox, type ModelScript, type ProcessOptions, type Sandbox, startProcess } from './session-harness.js';

export async function testSandbox(): Promise<Sandbox> {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  return box;
}

export async function testSession(box: Sandbox, model: ModelScript, options: ProcessOptions) {
  const session = await startProcess(box, model, options);
  onTestFinished(() => session.dispose());
  return session;
}
