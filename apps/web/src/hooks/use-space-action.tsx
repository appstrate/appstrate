// SPDX-License-Identifier: Apache-2.0

/**
 * Acting from « Tous les espaces » or a package sheet: a row's action runs in the row's space; an
 * action naming no space acts in the page's space (`usePageSpace`), entered first — named as the
 * write target while the action runs, the address unchanged (`actInSpace`). In one space it is
 * that space's action, unchanged.
 */

import { useCallback, useEffect, useRef } from "react";
import { routeVerdict } from "../lib/route-access";
import type { SpaceNeed } from "../lib/role-refusal";
import { spacesWhere, type SpaceGate } from "../lib/space-lists";
import { useAppConfig } from "./use-app-config";
import { useCanReach } from "./use-can-reach";
import { useCurrentSpaceId, useSpaceSwitcher } from "./use-current-space";
import { requestScopeChange } from "./use-unsaved-changes";
import { currentRequestScope } from "../lib/request-scope";
import { useSpansSpaces } from "./use-spans-spaces";
import { usePageSpace } from "./use-page-space";
import { usePermissions } from "./use-permissions";
import { usePageSpaceReason } from "./use-role-refusal";
import { useSpaces } from "./use-spaces";

/**
 * What an action gets from the space it entered (`actInSpace`): that space is the write target
 * while the action runs, and no longer. `keep()` holds it past the act's return, for a flow that
 * writes later (a dialog, a launch); the returned release ends it ({@link useActingHold}). An act
 * that never calls `keep` is settled once it returns.
 */
export interface ActingLease {
  keep: () => () => void;
}

/** An action, run in the space it entered. */
export type SpaceAct = (lease: ActingLease) => void;

function noRelease(): void {}
const NOTHING_HELD: ActingLease = { keep: () => noRelease };

/**
 * Performs `act` in `spaceId`: at once in the working space, else after entering it (behind the
 * unsaved-drafts question). Where entering names a write target without moving the address (« Tous
 * les espaces », a package sheet), the target is put back as it was when the action settles: a
 * later write naming no space never lands in the space an earlier action chose. Exported for its
 * test.
 */
export function actInSpace(
  spaceId: string,
  act: SpaceAct,
  switchSpace: (spaceId: string) => (() => void) | undefined,
): void {
  if (spaceId === currentRequestScope("write").spaceId) return act(NOTHING_HELD);
  requestScopeChange(() => {
    const release = switchSpace(spaceId) ?? noRelease;
    let kept = false;
    act({
      keep: () => {
        kept = true;
        return release;
      },
    });
    if (!kept) release();
  });
}

function useActInSpace(): (spaceId: string, act: SpaceAct) => void {
  const { switchSpace } = useSpaceSwitcher();
  return useCallback((spaceId, act) => actInSpace(spaceId, act, switchSpace), [switchSpace]);
}

/**
 * Holds an action's space while the flow it opened is `open` (its dialog, its launch, its
 * recovery): `hold(lease)` from the act; the space is released when `open` turns false, on unmount,
 * or by `release()` for an act that ends without opening anything.
 */
export function useActingHold(open: boolean): {
  hold: (lease: ActingLease) => void;
  release: () => void;
} {
  const held = useRef<(() => void) | null>(null);
  const release = useCallback(() => {
    const end = held.current;
    held.current = null;
    end?.();
  }, []);
  const hold = useCallback(
    (lease: ActingLease) => {
      release();
      held.current = lease.keep();
    },
    [release],
  );
  useEffect(() => {
    if (!open) release();
  }, [open, release]);
  useEffect(() => release, [release]);
  return { hold, release };
}

/**
 * Where an action naming no space may act: `targets`, the spaces granting `need` (among `among`
 * when given) across spaces, else the working space when it grants it; `offered` when there is one;
 * `anyOf`, the one to read from when any of them answers the same (the working space first).
 */
export function useSpacesFor(need: SpaceNeed, among?: readonly string[]) {
  const spanning = useSpansSpaces();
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
  const eligible = spanning ? spacesWhere(spaces, admits) : [];
  const offered = spanning
    ? eligible.length > 0
    : "permission" in need
      ? can(need.permission)
      : canReach(need.route);
  const anyOf = (eligible.find((space) => space.id === workingSpaceId) ?? eligible[0])?.id;
  const working = spaces?.find((space) => space.id === workingSpaceId);
  const targets = spanning ? eligible : offered && working ? [working] : [];
  return { spanning, offered, anyOf, targets };
}

/** How {@link useSpaceAction} enters a space. */
interface SpaceActionOptions {
  /**
   * Before entering another space, reads what the redrawn screen needs and resolves to the `act`
   * to run once entered; a failed read (it reports itself) runs nothing.
   */
  prepare?: (spaceId: string, act: SpaceAct) => Promise<SpaceAct>;
}

/**
 * An action naming no space. In « Tous les espaces » it acts in the page's space (`usePageSpace`)
 * when that space grants `need`. `offered`: show it. `ready`: it can act now (else greyed, with
 * its `reason`: the role refusal when the page's space holds the object and only the role there
 * refuses, else that the page's space cannot serve).
 * `run(act)`: performs `act` in the page's space, entering it first.
 * `runIn(spaceId, act)`: the same in one of `targets`, for a deed that names its own space.
 */
export function useSpaceAction(
  need: SpaceNeed,
  among?: readonly string[],
  { prepare }: SpaceActionOptions = {},
) {
  const { spanning, targets, offered } = useSpacesFor(need, among);
  const page = usePageSpace();
  const actInSpace = useActInSpace();
  const target = spanning ? targets.find((space) => space.id === page.spaceId) : undefined;
  const reason = usePageSpaceReason(page, spanning && !target, need, among);

  const actIn = (spaceId: string, act: SpaceAct) => {
    if (!prepare || spaceId === currentRequestScope("write").spaceId)
      return actInSpace(spaceId, act);
    prepare(spaceId, act).then(
      (prepared) => actInSpace(spaceId, prepared),
      () => undefined,
    );
  };

  const run = (act: SpaceAct) => {
    if (!spanning) return act(NOTHING_HELD);
    if (target) actIn(target.id, act);
  };

  const runIn = (spaceId: string, act: SpaceAct) => {
    if (targets.some((space) => space.id === spaceId)) actIn(spaceId, act);
  };

  return {
    spanning,
    offered,
    targets,
    ready: !spanning || !!target,
    reason,
    run,
    runIn,
  };
}
