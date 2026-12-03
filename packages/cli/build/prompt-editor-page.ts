import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createNodeHost } from '../../core/src/node-host.js';
import { inlineEditorBundle } from '../prompt_editor/page_assets.js';

/** Bun evaluates this macro when it transpiles the editor command, embedding the page in the CLI bundle. */
export async function promptEditorPage(): Promise<string> {
  const host = createNodeHost();
  const executable = host.argv[0];
  if (!executable) throw new Error('Cannot determine the Bun executable for the prompt editor build');
  const page = new URL('../prompt_editor/page/', import.meta.url);
  const html = readFileSync(new URL('prompt-editor.html', page), 'utf8');
  const entry = fileURLToPath(new URL('prompt-markdown.ts', page));
  const bundle = await host.run(executable, ['build', entry, '--target=browser', '--format=iife', '--minify'], {
    maxBuffer: 64 * 1024 * 1024,
  });
  if (bundle.exitCode !== 0)
    throw new Error(`Prompt editor build failed (${bundle.exitCode ?? bundle.signal}): ${bundle.stderr}`);
  return inlineEditorBundle(html, bundle.stdout);
}
