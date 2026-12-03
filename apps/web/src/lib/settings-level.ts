// SPDX-License-Identifier: Apache-2.0

/**
 * The levels a package's two-level settings are edited at (`SettingsLevelSelect`): the
 * organization's, which every space inherits and « Tous les espaces » shows, then the spaces the
 * caller may configure the package in. The choice is the global state itself: the organization is
 * chosen while the mode is on, a space while it is the working space out of the mode.
 */

import { overviewOffered, spacesWhere } from "./space-lists";

/** The option standing for the organization's level; a space option is the space's id. */
export const ORGANIZATION_LEVEL = "organization";

interface LevelSpace {
  id: string;
  access: string;
  permissions: readonly string[];
  shows_studio: boolean;
}

interface SettingsLevels<S> {
  /** The organization's level is offered: « Tous les espaces » is. */
  organization: boolean;
  /** The spaces offered, in the listing's order. */
  spaces: S[];
  /** The level shown: {@link ORGANIZATION_LEVEL} in the mode, else the working space. */
  selected: string | null;
  /** There is something to choose: at least two levels. */
  offered: boolean;
}

/**
 * The levels offered for a package placed in `spaceIds`: the organization's where the mode is
 * offered, then each of those spaces granting `permission`. Out of the mode the working space is
 * listed even when it is not among them, since it is the level shown.
 */
export function settingsLevels<S extends LevelSpace>({
  spaces,
  spaceIds,
  permission,
  workingSpaceId,
  overview,
}: {
  spaces: readonly S[] | undefined;
  spaceIds: readonly string[];
  permission: string;
  workingSpaceId: string | null;
  overview: boolean;
}): SettingsLevels<S> {
  const organization = overviewOffered(spaces);
  const working = !overview ? spaces?.find((space) => space.id === workingSpaceId) : undefined;
  const offeredSpaces = spacesWhere(
    spaces,
    (can, space) => (spaceIds.includes(space.id) && can(permission)) || space === working,
  );
  return {
    organization,
    spaces: offeredSpaces,
    selected: overview ? ORGANIZATION_LEVEL : workingSpaceId,
    offered: Number(organization) + offeredSpaces.length >= 2,
  };
}
