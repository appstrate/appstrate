// SPDX-License-Identifier: Apache-2.0

import { isOwnPersonalSpace } from "./own-personal-space";
import { isSpaceEnterable } from "./space-lists";

/** The fallback pick, else `preferred`, else the reader's personal space, among `eligible`. */
export function preferredReadSpaceId(
  eligible: readonly { id: string; personal: boolean; access: "member" | "none" }[],
  picked: string | null,
  preferred: string | null | undefined,
): string | null {
  const has = (id: string | null | undefined): id is string =>
    !!id && eligible.some((space) => space.id === id);
  if (has(picked)) return picked;
  if (has(preferred)) return preferred;
  return eligible.find(isOwnPersonalSpace)?.id ?? null;
}

/** Among the spaces the reader enters (an `access: "none"` space 403s every read). */
export function packageReadSpaceId(
  holdingIds: readonly string[],
  listed: readonly { id: string; personal: boolean; access: "member" | "none" }[],
  picked: string | null,
  homeSpaceId: string | null | undefined,
): string | null {
  const holding = listed.filter(
    (space) => isSpaceEnterable(space) && holdingIds.includes(space.id),
  );
  return (
    preferredReadSpaceId(holding, picked, homeSpaceId) ??
    holdingIds.find((id) => holding.some((s) => s.id === id)) ??
    null
  );
}

interface LibraryHolding {
  source: string;
  home_space_id: string | null;
  placements: readonly { space_id: string }[];
}

/** Placed spaces, switched on or off; a system package is held by every space of the reader's. */
export function libraryReadSpaceId(
  row: LibraryHolding,
  listed: readonly { id: string; personal: boolean; access: "member" | "none" }[],
  picked: string | null,
): string | null {
  const holding =
    row.source === "system"
      ? listed.filter((space) => space.access === "member").map((space) => space.id)
      : row.placements.map((placement) => placement.space_id);
  return packageReadSpaceId(holding, listed, picked, row.home_space_id);
}
