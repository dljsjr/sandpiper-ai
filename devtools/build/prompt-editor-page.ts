import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inlineEditorBundle } from '../../packages/cli/prompt_editor/page_assets.js';

/** Bun evaluates this macro when it transpiles the editor command, embedding the page in the CLI bundle. */
export function promptEditorPage(): string {
  const page = new URL('../../packages/cli/prompt_editor/page/', import.meta.url);
  const html = readFileSync(new URL('prompt-editor.html', page), 'utf8');
  const entry = fileURLToPath(new URL('prompt-markdown.ts', page));
  const bundle = execFileSync(process.execPath, ['build', entry, '--target=browser', '--format=iife', '--minify'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return inlineEditorBundle(html, bundle);
}
