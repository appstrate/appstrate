// SPDX-License-Identifier: Apache-2.0

/** The column every shell lays its pages in: the header's gutter, centred; the chat draws none. */
const SPACING = "px-gutter mx-auto w-full pt-8 pb-18";

export const PAGE_COLUMN = `max-w-page ${SPACING}`;

/**
 * A page that marks itself `data-page-fill` takes the room under the header whole, without the
 * column, and scrolls inside itself.
 */
export const FILLED_PAGE =
  "has-[[data-page-fill]]:flex has-[[data-page-fill]]:max-w-none has-[[data-page-fill]]:flex-1 has-[[data-page-fill]]:flex-col has-[[data-page-fill]]:p-0 has-[[data-page-fill]]:min-h-0";

/** The narrow column of the Instance shell's forms. */
export const NARROW_PAGE_COLUMN = `max-w-md ${SPACING}`;
