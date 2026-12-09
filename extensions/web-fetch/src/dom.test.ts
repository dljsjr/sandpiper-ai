import { VirtualConsole } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { parseHtml } from './dom.js';

describe('parseHtml', () => {
  it('should not forward jsdom diagnostics or page console output anywhere', () => {
    const dom = parseHtml('<html><head><style>a{}}}</style></head><body></body></html>', 'https://example.com/');

    expect(dom.virtualConsole.eventNames()).toEqual(new VirtualConsole().eventNames());
  });
});
