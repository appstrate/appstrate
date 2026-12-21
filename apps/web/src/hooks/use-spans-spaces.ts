// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { listAdmitsOn, spacesWhere, type ListSurface, type SpaceList } from "../lib/space-lists";
import { useSpaceLabelOf, useSpaces } from "./use-spaces";
import { useAllSpaces, useCurrentSpaceId, usePackageSheet } from "./use-scope";

/** « Tous les espaces » or a package sheet. Surfaces pass it to their data hooks as `spanning`. */
export function useSpansSpaces(): boolean {
  const all = useAllSpaces();
  const sheet = usePackageSheet();
  return all || sheet;
}

/** `plain` in a space; under « Tous les espaces » `named` with `{{space}}`, empty until known (`settings` keys). */
export function useWorkingSpaceWording() {
  const { t } = useTranslation("settings");
  const spanning = useSpansSpaces();
  const space = useSpaceLabelOf()(useCurrentSpaceId());
  return (plain: string, named: string, options: Record<string, unknown> = {}): string =>
    !spanning ? t(plain, options) : space ? t(named, { ...options, space }) : "";
}

export function useAdmittingSpaces(list: SpaceList, surface: ListSurface = "studio") {
  const { data: spaces } = useSpaces();
  return spacesWhere(spaces, listAdmitsOn(list, surface));
}

export function useHereSpaceId(): string | null {
  const spanning = useSpansSpaces();
  const working = useCurrentSpaceId();
  return spanning ? null : working;
}
