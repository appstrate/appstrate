// SPDX-License-Identifier: Apache-2.0

/**
 * The deeds on a package in the catalogue, behind a row's « … » and the sheet's « Actions »:
 * everything that decides where a package goes. Its own page uses it, and links here to change
 * where it goes.
 */

import type { LibraryPackageItem } from "../hooks/use-library";
import { activationGate, mayOpenAudience, runsIn } from "./catalogue-gates";
import { mayMoveHome } from "./package-home";

export interface CatalogueDeeds {
  /**
   * « Gérer l'accès… », where the owner, the access and each space's switch are decided: the
   * reader may change the access ({@link mayOpenAudience}), flip a switch in a space holding the
   * package ({@link maySwitchSomewhere}) or move its owner ({@link mayMoveHome}).
   */
  audience: boolean;
}

export const NO_CATALOGUE_DEEDS: CatalogueDeeds = { audience: false };

export interface CatalogueDeedContext {
  /** The team spaces « Accès » lists (`useAudienceSpaceIds`). */
  audienceSpaces: ReadonlySet<string>;
  /** The spaces the reader lists (`useSpaces`), their personal one included. */
  spaces: readonly { id: string }[];
  /** The reader's grant in a space (`useRowSpaceGrants`). */
  grants: (spaceId: string, permission: string) => boolean;
}

/** One listed space holding the package (on or off) lets the reader flip its switch. */
export function maySwitchSomewhere(
  pkg: Pick<LibraryPackageItem, "placements" | "activation">,
  spaces: readonly { id: string }[],
): boolean {
  const listed = new Set(spaces.map((space) => space.id));
  return pkg.placements.some(
    (placement) =>
      placement.state !== "none" &&
      listed.has(placement.space_id) &&
      activationGate(pkg, placement.space_id, !runsIn(pkg, placement.space_id)).allowed,
  );
}

export function catalogueDeeds(pkg: LibraryPackageItem, ctx: CatalogueDeedContext): CatalogueDeeds {
  // It has no « Accès »: its owner and its space never change.
  if (pkg.is_assistant) return NO_CATALOGUE_DEEDS;
  return {
    audience:
      mayOpenAudience(pkg, ctx.audienceSpaces) ||
      maySwitchSomewhere(pkg, ctx.spaces) ||
      mayMoveHome(pkg, ctx.grants),
  };
}
