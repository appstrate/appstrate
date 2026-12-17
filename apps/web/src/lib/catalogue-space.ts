// SPDX-License-Identifier: Apache-2.0

/** The catalogue names no space: the bulk install asks its space at the click. */

import type { PackageType } from "@appstrate/core/validation";
import { maySetPackageActive, type SpaceGrant } from "./package-permissions";
import { spacesWhere } from "./space-lists";

interface ListedSpace extends SpaceGrant {
  id: string;
  shows_studio: boolean;
}

export function catalogueSpaces<S extends ListedSpace>(
  spaces: readonly S[] | undefined,
  type: PackageType,
): S[] {
  return spacesWhere(spaces, (_can, space) => maySetPackageActive(space, type, true));
}

/**
 * The spaces `rows` would switch on in (`installs`), each with the rows it would receive; a space
 * with nothing to install is left out.
 */
export function catalogueInstallPlan<S extends { id: string }, R>(
  spaces: readonly S[],
  rows: readonly R[],
  installs: (row: R, spaceId: string) => boolean,
): { space: S; rows: R[] }[] {
  return spaces
    .map((space) => ({ space, rows: rows.filter((row) => installs(row, space.id)) }))
    .filter((entry) => entry.rows.length > 0);
}
