// SPDX-License-Identifier: Apache-2.0

/**
 * How a transcript draws what the model wrote: markdown, in one prose. The package carries no
 * markdown parser: the app provides one renderer, once, around everything that draws a transcript
 * (a run's Journal, the chat and the runs nested in either), and `MessageBlock` draws an
 * assistant's text through it; without one, the text is drawn as written. The chat's own answer,
 * streamed, keeps assistant-ui's primitive (its typewriter) in the same prose. What a run was given
 * to read is no such text: it is drawn as it was sent (`instructions-block.tsx`).
 */

import { createContext, type ReactNode } from "react";

/** Draws a markdown string, in {@link TRANSCRIPT_PROSE_CLASS}. */
export type TranscriptMarkdown = (text: string) => ReactNode;

export const TranscriptMarkdownContext = createContext<TranscriptMarkdown | null>(null);

/**
 * Rendered markdown, at the base size of the typography plugin: its own backticks around code and
 * quotes around a quotation are left out, a table wider than the text scrolls in its own box.
 */
const PROSE_CLASS =
  "prose prose-code:before:content-none prose-code:after:content-none prose-blockquote:[quotes:none] prose-base dark:prose-invert max-w-none break-words [&_code]:text-[0.85em] [&_pre>code]:text-[1em] [&_pre]:rounded-md [&_pre]:p-3 [&_pre]:text-sm desktop-pointer:[&_pre]:text-xs [&_table]:block [&_table]:overflow-x-auto";

/** The body, inline code and code blocks follow the message size, by pointer. */
export const TRANSCRIPT_PROSE_CLASS = `${PROSE_CLASS} desktop-pointer:prose-sm`;

/**
 * The same sizes in a run's Trace, where a text is one line among others: titles at the text's size,
 * lines and gaps closer, inline code that does not stand out. Without `prose-sm`, whose own titles
 * and gaps would come back under a fine pointer.
 */
export const TRACE_PROSE_CLASS = `${PROSE_CLASS} desktop-pointer:text-sm leading-normal prose-headings:mt-4 prose-headings:mb-2 prose-headings:text-[1em] prose-headings:leading-normal prose-headings:font-semibold prose-p:my-2 prose-ul:my-2 prose-ol:my-2 prose-li:my-0.5 prose-pre:my-2 [&_:not(pre)>code]:bg-muted [&_:not(pre)>code]:rounded-sm [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:font-normal [&>:first-child]:mt-0 [&>:last-child]:mb-0`;
