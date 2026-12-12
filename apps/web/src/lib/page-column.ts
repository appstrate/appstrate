// SPDX-License-Identifier: Apache-2.0

/**
 * The column every shell lays its pages in, under the shared header: one gutter (the header's),
 * one top and bottom spacing, centred. The width is the page's kind: wide for lists, a sheet and
 * the Studio's pages, a readable column for a settings page or a form (`SETTINGS_PAGE_WIDTH`,
 * inside the wide one), narrow for the Instance's forms (sign-in, an organization's creation).
 * The chat owns its height and draws no column.
 */
const SPACING = "px-gutter mx-auto w-full pt-8 pb-18";

/** The wide column: Work's pages, the catalogue, a package's sheet, the rail shells' panes. */
export const PAGE_COLUMN = `max-w-page ${SPACING}`;

/** The narrow column of the Instance shell's forms. */
export const NARROW_PAGE_COLUMN = `max-w-md ${SPACING}`;
