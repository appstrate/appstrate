// SPDX-License-Identifier: Apache-2.0

/** A page of the stack; `back` names the page under it (absent: the tab is). */
export interface StackedPage<P> {
  page: P;
  back?: string | undefined;
}

/** The page a panel shows, the last of its stack; null while it shows a tab. */
export const shownPage = <P>(pages: readonly StackedPage<P>[]): P | null =>
  pages[pages.length - 1]?.page ?? null;

/** `page` in the place of the shown one, its way back as it was. */
export const turnedTo = <P>(
  pages: readonly StackedPage<P>[],
  page: P,
): readonly StackedPage<P>[] => [...pages.slice(0, -1), { ...pages[pages.length - 1], page }];
