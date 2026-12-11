// SPDX-License-Identifier: Apache-2.0

/**
 * The space the catalogue adds to. The Organization frame names none, so its « Ajouter » and its
 * bulk activation are split buttons with a choice of space, as a package page's « Lancer dans… »
 * is: the eligible spaces and the default are the pure half, the pick lives in the page.
 */

import type { PackageType } from "@appstrate/core/validation";
import { ALL_SPACES, type StudioSpace } from "./addresses";
import { maySetPackageActive, type SpaceGrant } from "./package-permissions";
import { pageSpaceId } from "./page-space";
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
 * The space a catalogue page adds to, among its `eligible` ones: the pick, else the last single
 * space the reader worked in (`lastSpaceOf`), else their own personal space (`pageSpaceId`), else
 * the first eligible. `null` when none is eligible, and for a reader working across « Tous les
 * espaces » (`lastScope`): one space would not be theirs to pick, so a card offers « Gérer
 * l'accès… », which names the spaces.
 */
export function catalogueSpaceId(
  eligible: readonly { id: string; personal: boolean; access: "member" | "none" }[],
  picked: string | null,
  lastSpace: string | null,
  lastScope: StudioSpace | null,
): string | null {
  if (lastScope === ALL_SPACES) return null;
  return pageSpaceId(eligible, picked, lastSpace) ?? eligible[0]?.id ?? null;
}
