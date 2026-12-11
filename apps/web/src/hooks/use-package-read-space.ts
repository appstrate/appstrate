// SPDX-License-Identifier: Apache-2.0

import { useLocation } from "react-router-dom";
import { useStore } from "zustand";
import { libraryReadSpaceId } from "../lib/page-space";
import { pageSpaceStore } from "../stores/page-space-store";
import { libraryRow, useCatalogueLibrary, type LibraryPackageItem } from "./use-library";
import { useOverviewMode } from "./use-overview-mode";
import { useStudioSpace } from "./use-scope";
import { useSpaces } from "./use-spaces";

/**
 * The space a package's page reads the package in (spec §5.3): the one a Studio address naming a
 * space names; under « Tous les espaces » and on the package's sheet the one derived from the
 * package itself (`libraryReadSpaceId`), from the organization library and the reader's space
 * listing — never a remembered space, so a fresh load in a new tab renders the same page. `pending`
 * while those load; `spaceId: null` once known when the reader reads the package in no space.
 * `row` is the package's library entry, `null` when the library does not list it.
 */
export function usePackageReadSpace(packageId: string | undefined): {
  spaceId: string | null;
  pending: boolean;
  error: unknown;
  row: LibraryPackageItem | null | undefined;
} {
  const space = useStudioSpace();
  const { on } = useOverviewMode();
  const { pathname } = useLocation();
  const picked = useStore(pageSpaceStore, (s) => (s.pathname === pathname ? s.spaceId : null));
  const library = useCatalogueLibrary({ enabled: on && !!packageId });
  const { data: listed, isError } = useSpaces();
  if (!on) return { spaceId: space, pending: false, error: null, row: undefined };
  if (library.error) return { spaceId: null, pending: false, error: library.error, row: null };
  if (!library.data || (!listed && !isError))
    return { spaceId: null, pending: true, error: null, row: undefined };
  const row = packageId ? (libraryRow(library.data, packageId) ?? null) : null;
  const spaceId = row ? libraryReadSpaceId(row, listed ?? [], picked) : null;
  return { spaceId, pending: false, error: null, row };
}
