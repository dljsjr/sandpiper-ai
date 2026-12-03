import { appendFileSync } from 'node:fs';
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type JsonObject,
} from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export const MOCK_PROVIDER_ID = 'sandpiper-integration-mock';
export const MOCK_MODEL_ID = 'mock-1';
export const MOCK_SCRIPT_ENV_VAR = 'SANDPIPER_INTEGRATION_MOCK_SCRIPT';
export const MOCK_RECORD_ENV_VAR = 'SANDPIPER_INTEGRATION_MOCK_RECORD';

export type MockScriptStep =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'toolCall'; readonly toolName: string; readonly arguments: JsonObject };

export function encodeMockScript(script: readonly MockScriptStep[]): string {
  return JSON.stringify(script);
}

export default function (pi: ExtensionAPI): void {
  const mock = fauxProvider({ provider: MOCK_PROVIDER_ID, models: [{ id: MOCK_MODEL_ID }] });
  const rawScript = process.env[MOCK_SCRIPT_ENV_VAR];
  const script = rawScript === undefined ? undefined : (JSON.parse(rawScript) as readonly MockScriptStep[]);
  const record = process.env[MOCK_RECORD_ENV_VAR];
  const respond: FauxResponseFactory = (context) => {
    mock.appendResponses([respond]);
    if (record) appendFileSync(record, `${JSON.stringify(context)}\n`);
    if (!script) return fauxAssistantMessage('ok');
    const index = context.messages.filter(({ role }) => role === 'assistant').length;
    const step = script[index];
    if (!step) throw new Error(`Mock script exhausted at step ${index}`);
    return step.type === 'text'
      ? fauxAssistantMessage(step.text)
      : fauxAssistantMessage(fauxToolCall(step.toolName, step.arguments), { stopReason: 'toolUse' });
  };
  mock.setResponses([respond]);
  pi.registerProvider(mock.provider);
}
