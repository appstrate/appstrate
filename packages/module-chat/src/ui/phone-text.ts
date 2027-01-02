// SPDX-License-Identifier: Apache-2.0

// A landscape phone can cross md. Editable fields stay at 1rem on touch (iOS zooms into smaller
// ones): their font size follows the pointer, never the width. The composer and the user's bubble
// (`UserBubble`) share one size.

import { THREAD_WIDTH_CLASS } from "@appstrate/ui/transcript/turn";

/**
 * The composer's Lexical editor, styled through the library's `aui-lexical-*` classes: the text of
 * every message's box (`COMPOSER_TEXT_CLASS`), on the element that holds it.
 */
export const COMPOSER_INPUT_CLASS =
  "relative max-h-40 w-full overflow-y-auto [&_.aui-lexical-input]:min-h-11 [&_.aui-lexical-input]:py-2.5 [&_.aui-lexical-input]:text-base desktop-pointer:[&_.aui-lexical-input]:min-h-8 desktop-pointer:[&_.aui-lexical-input]:py-1.5 desktop-pointer:[&_.aui-lexical-input]:text-sm @md/composer:[&_.aui-lexical-input]:py-1 @md/composer:desktop-pointer:[&_.aui-lexical-input]:min-h-9 @md/composer:desktop-pointer:[&_.aui-lexical-input]:py-1 [&_.aui-lexical-input]:break-words [&_.aui-lexical-input]:whitespace-pre-wrap [&_.aui-lexical-input]:outline-none";

/** Running text a phone reads (a hint, a state, a message): 16 px, the dense size from `md`. */
export const READING_TEXT_CLASS = "text-base md:text-sm";

/** The same, where the desktop is denser still (the sidebar's states and actions). */
export const READING_TEXT_DENSE_CLASS = "text-base md:text-xs";

/** Secondary text (a chip, a meta line, a status): 14 px on a phone, never smaller. */
export const NOTE_TEXT_CLASS = "text-sm md:text-xs";

/** "New conversation" in the sidebar: a row aligned left like the conversations below it on a phone. */
export const NEW_CONVERSATION_CLASS =
  "max-md:justify-start max-md:gap-3 max-md:font-medium desktop-pointer:pr-9 pr-12";

/** Its icon on a phone, in a round tile as the rows below it have theirs. */
export const NEW_CONVERSATION_ICON_CLASS =
  "max-md:bg-sidebar-accent max-md:flex max-md:size-8 max-md:items-center max-md:justify-center max-md:rounded-full md:contents";

/** The search toggle, beside « new conversation »: the row's height, hidden on the icon rail. */
export const SEARCH_TOGGLE_CLASS =
  "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent desktop-pointer:size-8 flex size-11 items-center justify-center rounded-md group-data-[collapsible=icon]:hidden [&>svg]:size-5 desktop-pointer:[&>svg]:size-4";

/** The conversation search field of the sidebar: a filled field, the rows' height. */
export const SEARCH_INPUT_CLASS =
  "bg-muted desktop-pointer:h-8 desktop-pointer:pl-7 desktop-pointer:pr-7 h-11 rounded-xl border-0 pr-12 pl-10 text-base shadow-none focus-visible:ring-0 focus-visible:ring-offset-0 md:text-base [&::-webkit-search-cancel-button]:hidden";

/** The conversation's side padding, one for the thread, its bands and its skeleton. */
export const THREAD_SIDE_PADDING_CLASS = "px-4";

/**
 * The transcript scroller: it keeps its scroll to itself (no rubber-band or pull-to-refresh of the
 * page). Its content box is the room the messages' column has: the `thread` container its lines
 * size against.
 */
export const THREAD_VIEWPORT_CLASS = `@container/thread relative flex min-h-0 flex-1 flex-col items-center overflow-y-auto overscroll-contain pt-6 ${THREAD_SIDE_PADDING_CLASS}`;

/** The sticky footer holding the composer; `group/footer` lets the disclaimer react to the focus. */
export const THREAD_FOOTER_CLASS = `group/footer bg-canvas sticky bottom-0 mt-2 flex flex-col items-center gap-2 pb-4 ${THREAD_WIDTH_CLASS}`;

/** The line under the composer, as the conversation skeleton draws it too. */
const DISCLAIMER_TEXT_CLASS = "text-muted-foreground/70 px-4 text-center text-xs";

/** Under the composer from `md` up; a phone has it as the last line of the "+" panel. */
export const DISCLAIMER_CLASS = `${DISCLAIMER_TEXT_CLASS} max-md:hidden`;
