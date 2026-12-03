import { createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import autotoon, { convertToolResult } from './autotoon.js';
import { TOON_HEADER } from './core.js';

const records = Array.from({ length: 50 }, () => ({ id: 1, name: 'café', value: 42 }));
const json = JSON.stringify(records);
const image = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXwAAAABJRU5ErkJggg==',
} as const;

const result = {
  toolName: 'probe',
  content: [{ type: 'text' as const, text: json }],
  isError: false,
};

describe('AutoTOON tool results', () => {
  it('preserves the exact read result even for convertible JSON', () => {
    const raw = `${JSON.stringify(records, null, 2).replaceAll('\n', '\r\n')}\r\n`;
    const event = {
      ...result,
      toolName: 'read',
      content: [{ type: 'text' as const, text: raw }, image],
      details: { truncation: { truncated: false } },
      structuredContent: { source: 'fixture.json' },
    };
    const original = structuredClone(event);

    expect(convertToolResult(event)).toBeUndefined();
    expect(event).toEqual(original);
  });

  it('does not modify even a large JSON error result', () => {
    expect(convertToolResult({ ...result, isError: true })).toBeUndefined();
  });

  it('does not replace the result when every JSON block is below the size threshold', () => {
    expect(convertToolResult({ ...result, content: [{ type: 'text', text: '{"key":"value"}' }] })).toBeUndefined();
  });

  it('leaves nested tool results unchanged', () => {
    expect(convertToolResult({ ...result, parentToolCallId: 'tc-parent' })).toBeUndefined();
  });

  it('preserves exact text and structured content through the built-in read tool', async () => {
    const box = await testSandbox();
    const source = `${JSON.stringify(records, null, 2)}\n`;
    const path = box.write('project/fixture.json', source);
    const model = createModelScript({ toolCall: 'read', arguments: { path } }, { text: 'read the fixture' });
    const proc = await testSession(box, model, { extensions: [autotoon] });

    await proc.prompt('Read the fixture');

    expect(proc.toolResults()).toMatchObject([
      {
        toolName: 'read',
        isError: false,
        result: { content: [{ type: 'text', text: source }], structuredContent: source },
      },
    ]);
  });

  it('converts the built-in bash tool result without changing its structured output', async () => {
    const box = await testSandbox();
    const model = createModelScript(
      { toolCall: 'bash', arguments: { command: 'print records' } },
      { text: 'read the records' },
    );
    const proc = await testSession(box, model, {
      extensions: [
        autotoon,
        (pi) =>
          pi.registerTool(
            createBashToolDefinition(box.cwd, {
              operations: {
                async exec(_command, _cwd, { onData }) {
                  onData(Buffer.from(json));
                  return { exitCode: 0 };
                },
              },
            }),
          ),
      ],
    });

    await proc.prompt('Print the records');

    expect(proc.toolResults()).toMatchObject([
      {
        toolName: 'bash',
        isError: false,
        result: {
          content: [{ type: 'text', text: expect.stringContaining(TOON_HEADER) }],
          structuredContent: { output: json, exit_code: 0, truncated: false },
        },
      },
    ]);
  });

  it('converts JSON in Pi tool results without changing non-JSON blocks or metadata', async () => {
    const box = await createSandbox();
    onTestFinished(() => box.dispose());
    const model = createModelScript({ toolCall: 'probe' }, { text: 'done' });
    const plainText = { type: 'text', text: 'A note alongside the data' } as const;
    const proc = await startProcess(box, model, {
      extensions: [
        autotoon,
        (pi) =>
          pi.registerTool({
            name: 'probe',
            label: 'Probe',
            description: 'Return records and other content',
            parameters: Type.Object({}),
            outputSchema: Type.Object({
              records: Type.Array(
                Type.Object({
                  id: Type.Number(),
                  name: Type.String(),
                  value: Type.Number(),
                }),
              ),
            }),
            async execute() {
              return {
                content: [plainText, { type: 'text', text: json }, image],
                structuredContent: { records },
                details: { present: true },
              };
            },
          }),
      ],
    });
    onTestFinished(() => proc.dispose());

    await proc.prompt('Get the records');

    expect(proc.toolResults()).toMatchObject([
      {
        toolName: 'probe',
        isError: false,
        result: {
          content: [plainText, { type: 'text', text: expect.stringContaining(TOON_HEADER) }, image],
          structuredContent: { records },
          details: { present: true },
        },
      },
    ]);
  });
});
