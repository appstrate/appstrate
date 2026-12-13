// SPDX-License-Identifier: Apache-2.0

/**
 * The space the catalogue's bulk activation acts in. The catalogue is an organization page: it
 * names no space and remembers none, so the target is the reader's explicit pick (or the one space
 * that can take the selection), never a default drawn from the scope they last worked in. A single
 * package's placement is « Gérer l'accès… », on its card.
 */

import type { PackageType } from "@appstrate/core/validation";
import { maySetPackageActive, type SpaceGrant } from "./package-permissions";
import { spacesWhere } from "./space-lists";

interface ListedSpace extends SpaceGrant {
  id: string;
  shows_studio: boolean;
}

/**
 * The spaces where the reader may activate a package of `type`: held with a role, and the type's
 * activation grant there, or the space owned (`maySetPackageActive`, the server's own rule).
 */
export function catalogueSpaces<S extends ListedSpace>(
  spaces: readonly S[] | undefined,
  type: PackageType,
): S[] {
  return spacesWhere(spaces, (_can, space) => maySetPackageActive(space, type, true));
}

/**
 * The space the bulk activation installs into, among the `candidates` where part of the selection
 * can be switched on: the pick while it is one of them, the only candidate when there is no choice
 * to make, else `null` (the button waits for a pick).
 */
export function catalogueBulkTarget(
  candidates: readonly { id: string }[],
  picked: string | null,
): string | null {
  if (picked && candidates.some((space) => space.id === picked)) return picked;
  return candidates.length === 1 ? (candidates[0]?.id ?? null) : null;
}

/** The pick kept once the ticked rows become `selection`: none once it empties, so the next one starts over. */
export function catalogueBulkPick(selection: ReadonlySet<string>, picked: string | null) {
  return selection.size === 0 ? null : picked;
}
