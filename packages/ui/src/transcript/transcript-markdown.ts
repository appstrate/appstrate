// SPDX-License-Identifier: Apache-2.0

/**
 * How a transcript draws what the model wrote: markdown, in one prose. The package carries no
 * markdown parser: the app provides one renderer, once, around everything that draws a transcript
 * (a run's Journal, the chat and the runs nested in either), and `MessageBlock` draws an
 * assistant's text through it; without one, the text is drawn as written. The chat's own answer,
 * streamed, keeps assistant-ui's primitive (its typewriter) in the same prose.
 */

import { createContext, type ReactNode } from "react";

/** Draws a markdown string, in {@link TRANSCRIPT_PROSE_CLASS}. */
export type TranscriptMarkdown = (text: string) => ReactNode;

export const TranscriptMarkdownContext = createContext<TranscriptMarkdown | null>(null);

/**
 * Rendered markdown: the body, inline code and code blocks follow the message size, by pointer.
 * The typography plugin's own backticks around code and quotes around a quotation are left out. A
 * table wider than the text scrolls in its own box.
 */
export const TRANSCRIPT_PROSE_CLASS =
  "prose prose-code:before:content-none prose-code:after:content-none prose-blockquote:[quotes:none] prose-base desktop-pointer:prose-sm dark:prose-invert max-w-none break-words [&_code]:text-[0.85em] [&_pre>code]:text-[1em] [&_pre]:rounded-md [&_pre]:p-3 [&_pre]:text-sm desktop-pointer:[&_pre]:text-xs [&_table]:block [&_table]:overflow-x-auto";
