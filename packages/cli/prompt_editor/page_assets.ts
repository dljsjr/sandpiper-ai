const BUNDLE_MARKER = '<script data-prompt-markdown-bundle></script>';

/** Puts the Markdown editor bundle in the page, before the page's own script. */
export function inlineEditorBundle(html: string, bundle: string): string {
  if (!html.includes(BUNDLE_MARKER)) {
    throw new Error('Markdown editor bundle insertion point is missing');
  }
  const safeBundle = bundle.replaceAll('</script', '<\\/script');
  return html.replace(BUNDLE_MARKER, () => `<script>${safeBundle}</script>`);
}
