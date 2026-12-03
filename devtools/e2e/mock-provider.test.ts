import { expect, it } from 'vitest';
import { decodeMockScript, encodeMockScript, type MockScriptStep } from './mock-provider.js';

it('decodes text and tool steps with nested arguments', () => {
  const script = [
    { type: 'toolCall', toolName: 'fixture', arguments: { nested: [true, { count: 2 }, null] } },
    { type: 'text', text: 'Done.' },
  ] satisfies readonly MockScriptStep[];

  expect(decodeMockScript(encodeMockScript(script))).toEqual(script);
});

it.each([
  ['invalid JSON', '['],
  ['non-array input', '{}'],
  ['non-object step', '[null]'],
  ['unknown step type', '[{"type":"other"}]'],
  ['non-string text', '[{"type":"text","text":42}]'],
  ['missing tool name', '[{"type":"toolCall","arguments":{}}]'],
  ['non-object tool arguments', '[{"type":"toolCall","toolName":"fixture","arguments":[]}]'],
  ['malformed later step', '[{"type":"text","text":"First"},{"type":"toolCall","toolName":"fixture"}]'],
])('rejects %s before the provider starts', (_description, raw) => {
  expect(() => decodeMockScript(raw)).toThrow(TypeError);
});
