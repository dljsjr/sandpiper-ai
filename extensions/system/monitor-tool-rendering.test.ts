import { initTheme, type Theme, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { expect, it } from 'vitest';
import { createModelScript } from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { createMonitorExtension } from './extension-factories.js';

const args = { id: 'probe', after: '1m', expires_after: '2m' };
const theme = {
  fg: (color: string, text: string) => `${color}(${text})`,
  bold: (text: string) => text,
} as Theme;

function context(code: string, expanded = false): Parameters<NonNullable<ToolDefinition['renderCall']>>[2] {
  return {
    args: { ...args, code },
    toolCallId: 'call',
    invalidate: () => {},
    lastComponent: undefined,
    state: {},
    cwd: '/workspace',
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded,
    showImages: false,
    isError: false,
    durationMs: undefined,
    outputPad: 1,
    keyText: () => 'ctrl+o',
    keyHint: (_key, description) => `ctrl+o ${description}`,
  };
}

async function getTool() {
  const box = await testSandbox();
  const proc = await testSession(box, createModelScript(), {
    extensions: [createMonitorExtension(createTestHost({ cwd: box.cwd }).host)],
    tools: ['start_monitor'],
  });
  const tool = proc.session.getToolDefinition('start_monitor');
  if (!tool) throw new Error('start_monitor was not registered');
  return tool;
}

it('highlights the JavaScript and previews long scripts without losing the full expanded source', async () => {
  initTheme('dark', false);
  const tool = await getTool();
  const code = [
    'on("tick", () => {',
    ...Array.from({ length: 20 }, (_, i) => `  const value${i} = ${i};`),
    '  return quiet();',
    '});',
  ].join('\n');
  const render = (expanded: boolean) => {
    const ctx = context(code, expanded);
    return (
      tool
        .renderCall?.(ctx.args, theme, ctx)
        .render(80)
        .map((line) => line.trimEnd()) ?? []
    );
  };

  const shown = render(false);
  expect(shown[0]).toContain('start_monitor');
  expect(shown[2]).toContain('\x1b[');
  expect(shown.at(-1)).toContain('ctrl+o to expand');
  expect(shown.join('\n')).not.toContain('value19');
  expect(render(true).slice(1).map(stripTerminalSequences)).toEqual(code.split('\n'));
});

it('distinguishes successful registration from failure without hiding diagnostics', async () => {
  const tool = await getTool();
  const render = (text: string, isError: boolean, isPartial = false) => {
    const result = { content: [{ type: 'text' as const, text }], details: undefined };
    const ctx = { ...context('on("tick", quiet);'), isError, isPartial };
    return tool.renderResult?.(result, { expanded: false, isPartial }, theme, ctx).render(80).join('\n');
  };

  expect(render('Monitor registered.', false)).toContain('success(✓) Monitor registered.');
  expect(render('Invalid handler.', true)).toContain('error(✗) Invalid handler.');
  expect(render('Validating…', false, true)).toBe('');
});
