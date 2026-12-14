import { fromMarkdown } from 'mdast-util-from-markdown';
import { toString as nodeText } from 'mdast-util-to-string';
import type { WebFetchFilterDetails, WebFetchFilterSpec, WebFetchFilterType } from './types.js';

export type MarkdownDocument = string;

export interface WebFetchFilterContext {
  readonly url: string;
}

export interface WebFetchFilterResult<TContent> {
  readonly content: TContent;
  readonly details: WebFetchFilterDetails;
}

export interface MarkdownFilterObject {
  readonly type: WebFetchFilterType;
  filterMarkdown(
    markdown: MarkdownDocument,
    context: WebFetchFilterContext,
  ): WebFetchFilterResult<MarkdownDocument> | Promise<WebFetchFilterResult<MarkdownDocument>>;
}

export type WebFetchFilter = MarkdownFilterObject;

function stripMarkdownLinks(text: string): string {
  return text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
}

function normalizeHeadingText(text: string): string {
  return stripMarkdownLinks(text)
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[\\*_~[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase();
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** True when `phrase` occurs in `text` without a letter or digit directly before or after it. */
function containsPhrase(text: string, phrase: string): boolean {
  if (phrase === '') return false;

  for (let at = text.indexOf(phrase); at !== -1; at = text.indexOf(phrase, at + 1)) {
    const before = text[at - 1];
    const after = text[at + phrase.length];
    const bounded = (character: string | undefined) => character === undefined || !WORD_CHARACTER.test(character);
    if (bounded(before) && bounded(after)) return true;
  }

  return false;
}

/** The anchor GitHub and most Markdown renderers give a heading: its text, lowercased, without punctuation. */
function headingSlug(text: string): string {
  return text
    .trim()
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

interface MarkdownHeading {
  readonly depth: number;
  readonly text: string;
  /** Offset of the heading's first character in the source text. */
  readonly start: number;
}

/** Headings at the top level of the document, in source order. */
function collectMarkdownHeadings(markdown: MarkdownDocument): readonly MarkdownHeading[] {
  return fromMarkdown(markdown).children.flatMap((node) => {
    const start = node.position?.start.offset;
    if (node.type !== 'heading' || start === undefined) return [];
    return [{ depth: node.depth, text: nodeText(node), start }];
  });
}

/** Each heading's section: the heading and what follows it up to the next heading at its level or above. */
function sections(markdown: MarkdownDocument, include: (heading: MarkdownHeading) => boolean): string[] {
  const headings = collectMarkdownHeadings(markdown);
  // Slice the source instead of serializing the tree, so each section keeps the author's formatting.
  return headings.flatMap((heading, index) => {
    if (!include(heading)) return [];
    const end = headings.slice(index + 1).find((candidate) => candidate.depth <= heading.depth)?.start;
    return [markdown.slice(heading.start, end).trim()];
  });
}

/** The section of the heading whose anchor is `slug`, as a URL fragment names it. */
export function markdownSlugSection(markdown: MarkdownDocument, slug: string): string | undefined {
  return sections(markdown, (heading) => headingSlug(heading.text) === slug.toLocaleLowerCase())[0];
}

/** The section of the first heading with this text and depth, compared without Markdown markup. */
export function markdownHeadingSection(markdown: MarkdownDocument, text: string, depth: number): string | undefined {
  const target = normalizeHeadingText(text);
  return sections(markdown, (heading) => heading.depth === depth && normalizeHeadingText(heading.text) === target)[0];
}

class MarkdownSectionFilter implements MarkdownFilterObject {
  readonly type: WebFetchFilterType;

  constructor(
    type: WebFetchFilterType,
    private readonly heading: string,
    private readonly level?: number,
  ) {
    this.type = type;
  }

  filterMarkdown(markdown: MarkdownDocument): WebFetchFilterResult<MarkdownDocument> {
    const target = normalizeHeadingText(this.heading);
    const atLevel = (heading: MarkdownHeading) => this.level === undefined || heading.depth === this.level;
    const exact = sections(markdown, (heading) => atLevel(heading) && normalizeHeadingText(heading.text) === target);
    const matches =
      exact.length > 0
        ? exact
        : sections(
            markdown,
            (heading) => atLevel(heading) && containsPhrase(normalizeHeadingText(heading.text), target),
          );

    return {
      content: matches.join('\n\n').trim(),
      details: {
        type: this.type,
        matched: matches.length > 0,
        matchCount: matches.length,
      },
    };
  }
}

export function createWebFetchFilter(spec: WebFetchFilterSpec | undefined): WebFetchFilter | undefined {
  if (!spec) return undefined;

  return new MarkdownSectionFilter(spec.type, spec.heading, spec.level);
}
