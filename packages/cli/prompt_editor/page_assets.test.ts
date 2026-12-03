import { describe, expect, it } from 'vitest';
import { inlineEditorBundle } from './page_assets.js';

describe('inlineEditorBundle', () => {
  it('inlines the bundled Markdown editor before the controller', () => {
    const html = [
      '<body>',
      '<script data-prompt-markdown-bundle></script>',
      '<script>window.controllerReady = true;</script>',
      '</body>',
    ].join('\n');

    const result = inlineEditorBundle(html, "window.promptMarkdown = { ready: true, source: '$&' };");

    expect(result).toContain("window.promptMarkdown = { ready: true, source: '$&' };");
    expect(result.indexOf('window.promptMarkdown')).toBeLessThan(result.indexOf('window.controllerReady'));
    expect(result).not.toContain('data-prompt-markdown-bundle');
  });

  it('keeps a closing script tag in the bundle from ending the inline script', () => {
    const result = inlineEditorBundle('<script data-prompt-markdown-bundle></script>', "x = '</script>';");

    expect(result).toBe("<script>x = '<\\/script>';</script>");
  });

  it('rejects a page without the bundle insertion point', () => {
    expect(() => inlineEditorBundle('<body></body>', 'bundle')).toThrow(Error);
  });
});
