// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { listAdmitsOn, spacesWhere, type ListSurface, type SpaceList } from "../lib/space-lists";
import { useSpaceLabelOf, useSpaces } from "./use-spaces";
import { useAllSpaces, useCurrentSpaceId, usePackageSheet } from "./use-scope";

/**
 * Whether the page spans the organization's spaces: « Tous les espaces » (`useAllSpaces()`, the
 * Studio's address naming `all`, `/o/<org>/s/all/…`) or a package sheet, which belongs to no space
 * and reads the same way. A surface passes it to its data hooks as `spanning`; a data hook never
 * reads it itself. A row's detail page acts in the one space it was opened in, and reads it to name
 * that space, list across spaces, or ask where to act.
 */
export function useSpansSpaces(): boolean {
  const all = useAllSpaces();
  const sheet = usePackageSheet();
  return all || sheet;
}

/**
 * A sentence about the working space, its keys in `ns`: `plain` (« cet espace ») with a space
 * selected; in « Tous les espaces », where the page names it, `named` with that space as
 * `{{space}}`, and nothing until its name is known.
 */
export function useWorkingSpaceWording(ns: string) {
  const { t } = useTranslation(ns);
  const spanning = useSpansSpaces();
  const space = useSpaceLabelOf()(useCurrentSpaceId());
  return (plain: string, named: string, options: Record<string, unknown> = {}): string =>
    !spanning ? t(plain, options) : space ? t(named, { ...options, space }) : "";
}

/**
 * The spaces that admit `list` on `surface`: where a list spanning spaces finds its rows, judged
 * by each row's space rather than the working one.
 */
export function useAdmittingSpaces(list: SpaceList, surface: ListSurface = "studio") {
  const { data: spaces } = useSpaces();
  return spacesWhere(spaces, listAdmitsOn(list, surface));
}

/**
 * The space a surface may call « ici »: the one the address names, the chat's included. Under « Tous
 * les espaces » and in the Organization frame (the catalogue) nothing is « here ».
 */
export function useHereSpaceId(): string | null {
  const spanning = useSpansSpaces();
  const working = useCurrentSpaceId();
  return spanning ? null : working;
}
