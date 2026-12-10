// SPDX-License-Identifier: Apache-2.0

/**
 * The deeds on a package in the catalogue, behind a row's « … » and the sheet's « Actions »:
 * everything that decides where a package goes. Its own page uses it, and links here to change
 * where it goes.
 */

import type { LibraryPackageItem } from "../hooks/use-library";
import { mayManageActivation } from "./activation-spaces";
import { mayOpenAudience, revokableHere } from "./catalogue-gates";
import { mayMoveHome } from "./package-home";

export interface CatalogueDeeds {
  /** « Gérer l'accès… »: {@link mayOpenAudience}. */
  audience: boolean;
  /** « Gérer l'activation… »: a space holding the package lets the reader flip its switch. */
  activation: boolean;
  /** « Changer de propriétaire… »: {@link mayMoveHome}. */
  moveHome: boolean;
  /** « Retirer » out of the current space: {@link revokableHere}. */
  revokeHere: boolean;
}

export const NO_CATALOGUE_DEEDS: CatalogueDeeds = {
  audience: false,
  activation: false,
  moveHome: false,
  revokeHere: false,
};

export interface CatalogueDeedContext {
  /** The space the catalogue stands in; `null` in « Tous les espaces ». */
  here: string | null | undefined;
  /** The team spaces « Accès » lists (`useAudienceSpaceIds`). */
  audienceSpaces: ReadonlySet<string>;
  /** The spaces the reader lists (`useSpaces`), whose switches « Activation » shows. */
  spaces: readonly { id: string }[];
  /** The reader's grant in a space (`useRowSpaceGrants`). */
  grants: (spaceId: string, permission: string) => boolean;
}

export function catalogueDeeds(pkg: LibraryPackageItem, ctx: CatalogueDeedContext): CatalogueDeeds {
  return {
    audience: mayOpenAudience(pkg, ctx.audienceSpaces),
    activation: mayManageActivation(pkg, ctx.spaces),
    moveHome: mayMoveHome(pkg, ctx.grants),
    revokeHere: revokableHere(pkg, ctx.here),
  };
}
