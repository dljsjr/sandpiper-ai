import { JSDOM, VirtualConsole } from 'jsdom';

/**
 * Parses fetched HTML into an inert DOM: no script execution, no remote resource loading.
 *
 * jsdom's default virtual console forwards page console output and its own diagnostics, such as
 * "Could not parse CSS stylesheet", to the process console, which writes over the TUI. A virtual
 * console with no listeners drops them.
 */
export function parseHtml(html: string, url: string): JSDOM {
  return new JSDOM(html, {
    url,
    runScripts: undefined,
    resources: undefined,
    pretendToBeVisual: false,
    virtualConsole: new VirtualConsole(),
  });
}
