// SPDX-License-Identifier: Apache-2.0

/** A page of the stack; `back` names what is under it (absent: the page's or the tab's name). */
export interface StackedPage<P> {
  page: P;
  back?: string | undefined;
}

/** The page a panel shows, the last of its stack; null while it shows a tab. */
export const shownPage = <P>(pages: readonly StackedPage<P>[]): P | null =>
  pages[pages.length - 1]?.page ?? null;
