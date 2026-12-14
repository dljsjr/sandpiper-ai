/**
 * The section of an HTML page that a URL fragment names.
 * Framework-independent — no pi imports.
 */

import { parseHtml } from './dom.js';

const HEADINGS = 'h1, h2, h3, h4, h5, h6';
const DOCUMENT_POSITION_FOLLOWING = 4;

/** The fragment of a URL, decoded, or nothing when it has none. */
export function urlFragment(url: string): string | undefined {
  const hash = new URL(url).hash.slice(1);
  if (!hash) return undefined;
  try {
    return decodeURIComponent(hash);
  } catch {
    // A fragment with a stray % is still a name an id can carry.
    return hash;
  }
}

function headingRank(element: Element): number {
  return Number(element.tagName.slice(1));
}

function follows(reference: Node, node: Node): boolean {
  return (reference.compareDocumentPosition(node) & DOCUMENT_POSITION_FOLLOWING) !== 0 && !reference.contains(node);
}

/** The element a fragment points at: its id, a named anchor, or GitHub's prefixed id for rendered Markdown. */
function fragmentTarget(document: Document, id: string): Element | undefined {
  return (
    document.getElementById(id) ??
    document.getElementsByName(id)[0] ??
    document.getElementById(`user-content-${id}`) ??
    undefined
  );
}

function isHeading(element: Element | null): element is Element {
  return element?.matches(HEADINGS) === true;
}

/**
 * The heading of the target's section: the target itself or the heading around it, the first
 * heading inside a container, or for an empty anchor the heading beside it or else the next one.
 */
function sectionHeading(document: Document, target: Element): Element | undefined {
  const heading = target.closest(HEADINGS) ?? target.querySelector(HEADINGS);
  if (heading) return heading;
  if (target.textContent?.trim()) return undefined;
  const beside = [target.previousElementSibling, target.nextElementSibling].find(isHeading);
  return beside ?? Array.from(document.querySelectorAll(HEADINGS)).find((candidate) => follows(target, candidate));
}

/**
 * From the start of the target, or of its heading when that comes first, up to the next heading at
 * the heading's level or above. A container target is kept whole, and the section stays inside the
 * page's main content.
 */
function headingSectionHtml(document: Document, target: Element, heading: Element): string {
  const container = target.contains(heading) && target !== heading ? target : undefined;
  const boundary = heading.closest('main, article') ?? document.body;
  const rank = headingRank(heading);
  const next = Array.from(boundary.querySelectorAll(HEADINGS)).find(
    (candidate) => follows(heading, candidate) && !container?.contains(candidate) && headingRank(candidate) <= rank,
  );
  const range = document.createRange();
  range.setStartBefore(container ?? heading);
  if (next) range.setEndBefore(sectionStart(next, heading, boundary));
  else range.setEnd(boundary, boundary.childNodes.length);
  const wrapper = document.createElement('div');
  wrapper.append(range.cloneContents());
  return wrapper.innerHTML;
}

/** The outermost element that the next section starts with, so its wrappers stay out of this section. */
function sectionStart(next: Element, previous: Element, boundary: Element): Element {
  let start = next;
  for (
    let parent = start.parentElement;
    parent && parent !== boundary && !parent.contains(previous) && parent.querySelector(HEADINGS) === next;
    parent = parent.parentElement
  ) {
    start = parent;
  }
  return start;
}

/** A definition term with the descriptions that follow it, up to the next term. */
function definitionHtml(term: Element): string {
  const parts = [term.outerHTML];
  for (let next = term.nextElementSibling; next && next.tagName === 'DD'; next = next.nextElementSibling) {
    parts.push(next.outerHTML);
  }
  return `<dl>${parts.join('')}</dl>`;
}

/** The HTML of the section the fragment names, or nothing when no element carries it. */
export function htmlFragmentSection(html: string, url: string, id: string): string | undefined {
  const { document } = parseHtml(html, url).window;
  const target = fragmentTarget(document, id);
  if (!target) return undefined;
  const heading = sectionHeading(document, target);
  if (heading) return headingSectionHtml(document, target, heading);
  return target.tagName === 'DT' ? definitionHtml(target) : target.outerHTML;
}

/** The text and level of the heading that starts the fragment's section, when a heading starts it. */
export function htmlFragmentHeading(
  html: string,
  url: string,
  id: string,
): { readonly text: string; readonly depth: number } | undefined {
  const { document } = parseHtml(html, url).window;
  const target = fragmentTarget(document, id);
  const heading = target && sectionHeading(document, target);
  return heading ? { text: heading.textContent ?? '', depth: headingRank(heading) } : undefined;
}
