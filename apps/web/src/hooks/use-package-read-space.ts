// SPDX-License-Identifier: Apache-2.0

import { useLocation } from "react-router-dom";
import { useStore } from "zustand";
import type { PackageType } from "@appstrate/core/validation";
import { packageReadSpaceId } from "../lib/page-space";
import { pageSpaceStore } from "../stores/page-space-store";
import { useOrgIndexRow } from "./use-packages";
import { useAllSpaces, useStudioSpace } from "./use-scope";
import { useSpaces } from "./use-spaces";

/**
 * The space a package's page reads the package in (spec §5.3): the one its address names; under
 * « Tous les espaces » the one derived from the package itself (`packageReadSpaceId`), from the
 * organization's index and the reader's space listing — never a remembered space, so a fresh load
 * in a new tab renders the same page. `pending` while those load; `spaceId: null` once known when
 * the reader reads the package in no space.
 */
export function usePackageReadSpace(
  type: PackageType,
  packageId: string | undefined,
): { spaceId: string | null; pending: boolean; error: unknown } {
  const space = useStudioSpace();
  const all = useAllSpaces();
  const { pathname } = useLocation();
  const picked = useStore(pageSpaceStore, (s) => (s.pathname === pathname ? s.spaceId : null));
  const { row, error } = useOrgIndexRow(type, packageId, all);
  const { data: listed, isError } = useSpaces();
  if (!all) return { spaceId: space, pending: false, error: null };
  if (error) return { spaceId: null, pending: false, error };
  if (row === undefined || (!listed && !isError))
    return { spaceId: null, pending: true, error: null };
  const spaceId = row
    ? packageReadSpaceId(row.space_ids, listed ?? [], picked, row.home_space_id)
    : null;
  return { spaceId, pending: false, error: null };
}
