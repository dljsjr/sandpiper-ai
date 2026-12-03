import { initTheme } from '@earendil-works/pi-coding-agent';
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import { registerStartupHeader, SandpiperHeader } from './startup-header.js';

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function render(header: SandpiperHeader): string {
  return header.render(200).join('\n');
}

describe('Sandpiper startup header', () => {
  beforeAll(() => {
    // Pi's key hint helpers style text with Pi's global theme.
    initTheme(undefined, false);
  });

  it("shows Sandpiper's name and version instead of Pi's logo", () => {
    const header = new SandpiperHeader(plainTheme, '1.2.3');

    expect(render(header)).toContain('sandpiper v1.2.3');
    expect(render(header)).not.toContain('Pi can explain its own features');
  });

  it('shows compact key hints, and the full list when startup help is expanded', () => {
    const header = new SandpiperHeader(plainTheme, '1.2.3');
    expect(render(header)).toContain('commands');
    expect(render(header)).not.toContain('to cycle models');

    header.setExpanded(true);

    expect(render(header)).toContain('to cycle models');
  });

  it.each(['tui', 'rpc', 'print'] as const)('installs the header only in the TUI (%s)', async (mode) => {
    const box = await createSandbox();
    onTestFinished(() => box.dispose());
    const proc = await startProcess(box, createModelScript(), { mode, extensions: [registerStartupHeader] });
    onTestFinished(() => proc.dispose());

    expect(proc.ui.filter((event) => event.kind === 'header')).toEqual(
      mode === 'tui' ? [{ kind: 'header', installed: true }] : [],
    );
  });
});
