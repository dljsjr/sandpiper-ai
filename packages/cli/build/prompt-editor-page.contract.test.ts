import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

it('builds the Markdown editor into the page without external script references', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sandpiper-editor-assets-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const module = new URL('./prompt-editor-page.ts', import.meta.url);
  const output = join(cwd, 'editor.html');
  execFileSync(
    process.env.BUN_EXECUTABLE ?? 'bun',
    [
      '--eval',
      `
    import { promptEditorPage } from ${JSON.stringify(module.href)};
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(output)}, await promptEditorPage());`,
    ],
    {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd },
    },
  );
  const page = readFileSync(output, 'utf8');
  expect(page).toContain('window.promptMarkdown');
  expect(page).not.toContain('data-prompt-markdown-bundle');
  expect(page).not.toContain('<script src=');
  expect(page).not.toContain('cdn.jsdelivr');
  expect(page.indexOf('window.promptMarkdown')).toBeLessThan(page.indexOf('window.promptEditor ='));
});
