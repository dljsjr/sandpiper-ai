import { appendFileSync } from 'node:fs';
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type JsonObject,
  type JsonValue,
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

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function decodeMockScript(raw: string): readonly MockScriptStep[] {
  let decoded: JsonValue;
  try {
    decoded = JSON.parse(raw);
  } catch (cause) {
    throw new TypeError(`${MOCK_SCRIPT_ENV_VAR} must contain valid JSON`, { cause });
  }
  if (!Array.isArray(decoded)) throw new TypeError(`${MOCK_SCRIPT_ENV_VAR} must contain an array of steps`);
  return decoded.map((step: JsonValue, index): MockScriptStep => {
    if (isJsonObject(step)) {
      if (step.type === 'text' && typeof step.text === 'string') return { type: 'text', text: step.text };
      if (step.type === 'toolCall' && typeof step.toolName === 'string' && isJsonObject(step.arguments)) {
        return { type: 'toolCall', toolName: step.toolName, arguments: step.arguments };
      }
    }
    throw new TypeError(
      `${MOCK_SCRIPT_ENV_VAR} step ${index + 1} must be a text step with string text or a toolCall step with a string toolName and object arguments`,
    );
  });
}

export default function (pi: ExtensionAPI): void {
  const rawScript = process.env[MOCK_SCRIPT_ENV_VAR];
  const script = rawScript === undefined ? undefined : decodeMockScript(rawScript);
  const record = process.env[MOCK_RECORD_ENV_VAR];
  const mock = fauxProvider({ provider: MOCK_PROVIDER_ID, models: [{ id: MOCK_MODEL_ID }] });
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
