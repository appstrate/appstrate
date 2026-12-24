// SPDX-License-Identifier: Apache-2.0

/** What the documentation and the OpenAPI checks read of a Markdown text. */

/** Beyond this, a paragraph holds more than one idea (`docs/site/README.md`). */
export const MAX_PARAGRAPH_WORDS = 120;

/** One line of Markdown with its number, and whether a code fence holds it. */
export interface Line {
  text: string;
  number: number;
  fenced: boolean;
}

export function linesOf(markdown: string): Line[] {
  let fence: string | null = null;
  return markdown.split("\n").map((text, index) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    const line = { text, number: index + 1, fenced: fence !== null || marker !== undefined };
    if (marker && fence === null) fence = marker;
    else if (marker && fence !== null && marker.startsWith(fence)) fence = null;
    return line;
  });
}

/** The words of a line a reader reads: a code span is one, a link's target none. */
export const proseOf = ({ text, fenced }: Line): string =>
  fenced ? "" : text.replace(/(`+)(.+?)\1/g, "code").replace(/\]\([^)]*\)/g, "]");

/**
 * The lines where a paragraph passes `MAX_PARAGRAPH_WORDS`. A table row, a heading, a JSX tag or
 * a blank line ends a paragraph; a list item starts its own.
 */
export function overlongParagraphs(lines: Line[]): number[] {
  const found: number[] = [];
  let words = 0;
  for (const line of lines) {
    const prose = proseOf(line);
    if (/^\s*$|^\s*\||^#|^\s*<\/?[A-Z]/.test(prose)) {
      words = 0;
      continue;
    }
    if (/^\s*(?:[-*]|\d+\.)\s/.test(prose)) words = 0;
    const before = words;
    words += prose.trim().split(/\s+/).length;
    if (before <= MAX_PARAGRAPH_WORDS && words > MAX_PARAGRAPH_WORDS) found.push(line.number);
  }
  return found;
}
