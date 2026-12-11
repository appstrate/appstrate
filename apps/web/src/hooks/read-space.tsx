// SPDX-License-Identifier: Apache-2.0

/**
 * The space a page of « Tous les espaces » reads in, named by the page itself (spec §5.3): a
 * package page's space (`usePackageReadSpace`), a run's, a schedule's, a file's or a notification's
 * own. Every read below it that asks `useCurrentSpaceId` reads there, with the space in its key and
 * its headers. Outside it, under « Tous les espaces », no read has a space: the address names none.
 */

import { createContext, useContext, type ReactNode } from "react";

const ReadSpaceContext = createContext<string | null>(null);

export function ReadSpaceProvider({
  spaceId,
  children,
}: {
  spaceId: string | null;
  children: ReactNode;
}) {
  return <ReadSpaceContext.Provider value={spaceId}>{children}</ReadSpaceContext.Provider>;
}

/** The space the enclosing page reads in; `null` outside a page naming one. */
export function useReadSpace(): string | null {
  return useContext(ReadSpaceContext);
}
