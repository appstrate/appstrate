// SPDX-License-Identifier: Apache-2.0

import { useLocation } from "react-router-dom";
import { useStore } from "zustand";
import { libraryReadSpaceId } from "../lib/page-space";
import { pageSpaceStore } from "../stores/page-space-store";
import { libraryRow, useCatalogueLibrary } from "./use-library";
import { useSpansSpaces } from "./use-spans-spaces";
import { useStudioSpace } from "./use-scope";
import { useSpaces } from "./use-spaces";

/**
 * The space a package's page reads the package in (spec §5.3): the one a Studio address naming a
 * space names; under « Tous les espaces » and on the package's sheet the one derived from the
 * package itself (`libraryReadSpaceId`), from the organization library and the reader's space
 * listing — never a remembered space, so a fresh load in a new tab renders the same page. `pending`
 * while those load; `error` when either read failed; `spaceId: null` once known when the reader
 * reads the package in no space. The page's split buttons act in this space whenever the reader
 * may act there (`usePageSpace` prefers it after the same pick), so a page never reads in one
 * space while defaulting its actions to another.
 */
export function usePackageReadSpace(packageId: string | undefined): {
  spaceId: string | null;
  pending: boolean;
  error: unknown;
} {
  const space = useStudioSpace();
  const spanning = useSpansSpaces();
  const { pathname } = useLocation();
  const picked = useStore(pageSpaceStore, (s) => (s.pathname === pathname ? s.spaceId : null));
  const library = useCatalogueLibrary({ enabled: spanning && !!packageId });
  const { data: listed, error: spacesError } = useSpaces();
  if (!spanning) return { spaceId: space, pending: false, error: null };
  const error = library.error ?? spacesError;
  if (error) return { spaceId: null, pending: false, error };
  if (!library.data || !listed) return { spaceId: null, pending: true, error: null };
  const row = packageId ? libraryRow(library.data, packageId) : undefined;
  const spaceId = row ? libraryReadSpaceId(row, listed, picked) : null;
  return { spaceId, pending: false, error: null };
}
