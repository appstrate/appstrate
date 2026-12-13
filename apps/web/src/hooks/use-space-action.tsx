// SPDX-License-Identifier: Apache-2.0

/**
 * Acting from « Tous les espaces » or a package sheet: a row's action runs in the row's space; an
 * action naming no space acts in the page's space (`usePageSpace`). Either way the act receives
 * that space and every request it sends names it (`scopeHeader`): the address never moves for it,
 * and no request reads a remembered target. In one space it is that space's action, unchanged.
 */

import { routeVerdict } from "../lib/route-access";
import type { SpaceNeed } from "../lib/role-refusal";
import { spacesWhere, type SpaceGate } from "../lib/space-lists";
import { useAppConfig } from "./use-app-config";
import { useCanReach } from "./use-can-reach";
import { useCurrentSpaceId } from "./use-scope";
import { useSpansSpaces } from "./use-spans-spaces";
import { usePageSpace } from "./use-page-space";
import { usePermissions } from "./use-permissions";
import { usePageSpaceReason } from "./use-role-refusal";
import { useSpaces } from "./use-spaces";

/**
 * An action, run in the space it acts in: what it writes names `spaceId`, and a flow it opens (a
 * dialog, a launch) is rendered in it (`ReadSpaceProvider`).
 */
export type SpaceAct = (spaceId: string) => void;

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

/** How {@link useSpaceAction} acts in a space. */
interface SpaceActionOptions {
  /**
   * Before acting in a space other than the working one, reads what the act opens there and
   * resolves to the `act` to run; a failed read (it reports itself) runs nothing.
   */
  prepare?: (spaceId: string, act: SpaceAct) => Promise<SpaceAct>;
}

/**
 * An action naming no space. In « Tous les espaces » it acts in the page's space (`usePageSpace`)
 * when that space grants `need`. `offered`: show it. `ready`: it can act now (else greyed, with
 * its `reason`: the role refusal when the page's space holds the object and only the role there
 * refuses, else that the page's space cannot serve).
 * `spaceId`: the space `run` acts in, `null` when it cannot act.
 * `run(act)`: performs `act` in the page's space (the working one, in one space).
 * `runIn(spaceId, act)`: the same in one of `targets`, for a deed that names its own space.
 */
export function useSpaceAction(
  need: SpaceNeed,
  among?: readonly string[],
  { prepare }: SpaceActionOptions = {},
) {
  const { spanning, targets, offered } = useSpacesFor(need, among);
  const page = usePageSpace();
  const workingSpaceId = useCurrentSpaceId();
  const target = spanning ? targets.find((space) => space.id === page.spaceId) : undefined;
  const reason = usePageSpaceReason(page, spanning && !target, need, among);

  const actIn = (spaceId: string, act: SpaceAct) => {
    if (!prepare || spaceId === workingSpaceId) return act(spaceId);
    prepare(spaceId, act).then(
      (prepared) => prepared(spaceId),
      () => undefined,
    );
  };

  // In one space the address names it; outside the Work shell there is none to act in.
  const spaceId = spanning ? (target?.id ?? null) : workingSpaceId;

  const run = (act: SpaceAct) => {
    if (spaceId) actIn(spaceId, act);
  };

  const runIn = (spaceId: string, act: SpaceAct) => {
    if (targets.some((space) => space.id === spaceId)) actIn(spaceId, act);
  };

  return {
    spanning,
    offered,
    targets,
    spaceId,
    // With no space to act in it says so, rather than offering a `run` that does nothing.
    ready: !!spaceId,
    reason,
    run,
    runIn,
  };
}
