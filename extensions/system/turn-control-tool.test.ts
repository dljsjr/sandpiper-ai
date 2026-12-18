import { registerTurnControlTool, renderDone } from 'pi-session/turn-control-tool';
import { expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';

it('declares the narrowly-guided done tool and terminates without a second model request', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const model = createModelScript({ toolCall: 'done' });
  const proc = await startProcess(box, model, { extensions: [registerTurnControlTool] });
  onTestFinished(() => proc.dispose());

  await proc.prompt('Finish without a response');

  expect(model.requests).toHaveLength(1);
  expect(model.requests[0]?.toolNames).toContain('done');
  expect(model.requests[0]?.systemPrompt).toContain('Do not use done for normal user requests');
  expect(model.requests[0]?.systemPrompt).toContain('call it by itself');
  expect(proc.session.getToolDefinition('done')?.description).toContain('without producing an assistant message');
  expect(proc.toolResults()).toMatchObject([
    {
      toolName: 'done',
      isError: false,
      result: {
        content: [{ type: 'text', text: '(no response needed)' }],
        details: {},
        terminate: true,
      },
    },
  ]);
});

it('renders neither the done call nor its result', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const proc = await startProcess(box, createModelScript(), { extensions: [registerTurnControlTool] });
  onTestFinished(() => proc.dispose());

  expect(proc.session.getToolDefinition('done')).toMatchObject({
    renderShell: 'self',
    renderCall: renderDone,
    renderResult: renderDone,
  });
  expect(renderDone().render(80)).toEqual([]);
});
