// SPDX-License-Identifier: Apache-2.0

/**
 * Acting from « Tous les espaces »: a row's action runs in the row's space; an action naming no
 * space acts in the page's space (`usePageSpace`) and enters it before continuing. Out of the mode
 * it is the working space's action, unchanged.
 */

import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { routeVerdict, type RoutePath } from "../lib/route-access";
import { spacesWhere, type SpaceGate } from "../lib/space-lists";
import { useAppConfig } from "./use-app-config";
import { useCanReach } from "./use-can-reach";
import { useCurrentSpaceId, useSpaceSwitcher } from "./use-current-space";
import { requestScopeChange } from "./use-unsaved-changes";
import { spaceStore } from "../stores/space-store";
import { useOverviewMode } from "./use-overview-mode";
import { usePageSpace } from "./use-page-space";
import { usePermissions } from "./use-permissions";
import { useSpaces } from "./use-spaces";

/** What an action needs of a space: a permission, or a route that opens there. */
type SpaceNeed = { permission: string } | { route: RoutePath };

/**
 * Performs `act` in `spaceId`: at once in the working space, else after entering it (behind the
 * unsaved-drafts question). Exported for its test.
 */
export function actInSpace(
  spaceId: string,
  act: () => void,
  switchSpace: (spaceId: string) => void,
): void {
  if (spaceId === spaceStore.getState().id) return act();
  requestScopeChange(() => {
    switchSpace(spaceId);
    act();
  });
}

function useActInSpace(): (spaceId: string, act: () => void) => void {
  const { switchSpace } = useSpaceSwitcher();
  return useCallback((spaceId, act) => actInSpace(spaceId, act, switchSpace), [switchSpace]);
}

/**
 * Where an action naming no space may act: `targets`, the spaces granting `need` (among `among`
 * when given) in the mode, else the working space when it grants it; `offered` when there is one;
 * `anyOf`, the one to read from when any of them answers the same (the working space first).
 */
export function useSpacesFor(need: SpaceNeed, among?: readonly string[]) {
  const { on } = useOverviewMode();
  const { can } = usePermissions();
  const canReach = useCanReach();
  const { features } = useAppConfig();
  const { data: spaces } = useSpaces();
  const workingSpaceId = useCurrentSpaceId();

  const admits = (
    gate: SpaceGate,
    space: { id: string; personal: boolean; shows_studio: boolean },
  ) =>
    (!among || among.includes(space.id)) &&
    ("permission" in need
      ? gate(need.permission)
      : routeVerdict(need.route, gate, space.shows_studio, features, space.personal) === "granted");
  const eligible = on ? spacesWhere(spaces, admits) : [];
  const offered = on
    ? eligible.length > 0
    : "permission" in need
      ? can(need.permission)
      : canReach(need.route);
  const anyOf = (eligible.find((space) => space.id === workingSpaceId) ?? eligible[0])?.id;
  const working = spaces?.find((space) => space.id === workingSpaceId);
  const targets = on ? eligible : offered && working ? [working] : [];
  return { on, offered, anyOf, targets };
}

/** How {@link useSpaceAction} enters a space. */
interface SpaceActionOptions {
  /**
   * Before entering another space, reads what the redrawn screen needs and resolves to the `act`
   * to run once entered; a failed read (it reports itself) runs nothing.
   */
  prepare?: (spaceId: string, act: () => void) => Promise<() => void>;
}

/**
 * An action naming no space. In « Tous les espaces » it acts in the page's space (`usePageSpace`)
 * when that space grants `need`. `offered`: whether to show it (some space grants it). `ready`:
 * whether it can act now (greyed otherwise: the page's space does not grant it, or is none yet).
 * `run(act)`: performs `act` in the page's space, entering it first. `target`: that space.
 * `link(to)`: a link going to `to` the same way.
 */
export function useSpaceAction(
  need: SpaceNeed,
  among?: readonly string[],
  { prepare }: SpaceActionOptions = {},
) {
  const { on, targets, offered: grantedHere } = useSpacesFor(need, among);
  const page = usePageSpace();
  const actInSpace = useActInSpace();
  const navigate = useNavigate();
  const target = on ? targets.find((space) => space.id === page.spaceId) : undefined;

  const actIn = (spaceId: string, act: () => void) => {
    if (!prepare || spaceId === spaceStore.getState().id) return actInSpace(spaceId, act);
    prepare(spaceId, act).then(
      (prepared) => actInSpace(spaceId, prepared),
      () => undefined,
    );
  };

  const run = (act: () => void) => {
    if (!on) return act();
    if (target) actIn(target.id, act);
  };

  return {
    on,
    offered: on ? targets.length > 0 : grantedHere,
    ready: !on || !!target,
    target,
    run,
    /** A link to `to`: plain out of the mode; in it, `onSelect` replaces the navigation with `run`. */
    link: (to: string): { to: string; onSelect?: () => void } => ({
      to,
      onSelect: on ? () => run(() => navigate(to)) : undefined,
    }),
  };
}
