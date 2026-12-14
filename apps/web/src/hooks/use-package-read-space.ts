// SPDX-License-Identifier: Apache-2.0

import { useLocation } from "react-router-dom";
import { useStore } from "zustand";
import { libraryReadSpaceId } from "../lib/read-space";
import { readSpaceStore } from "../stores/read-space-store";
import { libraryRow, useCatalogueLibrary } from "./use-library";
import { useSpansSpaces } from "./use-spans-spaces";
import { useStudioSpace } from "./use-scope";
import { useSpaces } from "./use-spaces";

/**
 * Under « Tous les espaces » and on its sheet, derived from the package itself, never a remembered
 * space, so a fresh load in a new tab renders the same page.
 */
export function usePackageReadSpace(packageId: string | undefined): {
  spaceId: string | null;
  pending: boolean;
  error: unknown;
} {
  const space = useStudioSpace();
  const spanning = useSpansSpaces();
  const { pathname } = useLocation();
  const picked = useStore(readSpaceStore, (s) => (s.pathname === pathname ? s.spaceId : null));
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
