// SPDX-License-Identifier: Apache-2.0

/** A page of the stack; `back` names the page under it (absent: the tab is). */
export interface StackedPage<P> {
  page: P;
  back?: string | undefined;
}

/** The page a panel shows, the last of its stack; null while it shows a tab. */
export const shownPage = <P>(pages: readonly StackedPage<P>[]): P | null =>
  pages[pages.length - 1]?.page ?? null;
