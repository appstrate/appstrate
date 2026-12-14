// SPDX-License-Identifier: Apache-2.0

/**
 * Acting from « Tous les espaces » or a package sheet: the act receives its space and every
 * request it sends names it; the address never moves for it.
 */

import { useState, type ReactNode } from "react";
import { routeVerdict } from "../lib/route-access";
import type { SpaceNeed } from "../lib/role-refusal";
import { spacesWhere, type SpaceGate } from "../lib/space-lists";
import type { StepPreselect } from "../lib/space-step";
import { useAppConfig } from "./use-app-config";
import { useCanReach } from "./use-can-reach";
import { useCurrentSpaceId } from "./use-scope";
import { useSpansSpaces } from "./use-spans-spaces";
import { usePermissions } from "./use-permissions";
import { useSpaces } from "./use-spaces";
import { useSpaceStep } from "./use-space-step";

/** A flow the act opens (a dialog, a launch) is rendered in `spaceId` (`ReadSpaceProvider`). */
export type SpaceAct = (spaceId: string) => void;

/**
 * Where an action naming no space may act: `targets`, the spaces granting `need` (among `among`
 * when given) across spaces, else the working space when it grants it; `offered` when there is one;
 * `anyOf`, the one to read from when any of them answers the same (the working space first);
 * `outside`, how many other spaces of the reader grant `need` but lack the object (outside `among`).
 */
export function useSpacesFor(need: SpaceNeed, among?: readonly string[]) {
  const spanning = useSpansSpaces();
  const { can } = usePermissions();
  const canReach = useCanReach();
  const { features } = useAppConfig();
  const { data: spaces } = useSpaces();
  const workingSpaceId = useCurrentSpaceId();

  const grants = (
    gate: SpaceGate,
    space: { id: string; personal: boolean; shows_studio: boolean },
  ) =>
    "permission" in need
      ? gate(need.permission)
      : routeVerdict(need.route, gate, space.shows_studio, features, space.personal) === "granted";
  const holds = (id: string) => !among || among.includes(id);
  const eligible = spanning
    ? spacesWhere(spaces, (gate, space) => holds(space.id) && grants(gate, space))
    : [];
  const outside = spanning
    ? spacesWhere(spaces, (gate, space) => !holds(space.id) && grants(gate, space)).length
    : 0;
  const offered = spanning
    ? eligible.length > 0
    : "permission" in need
      ? can(need.permission)
      : canReach(need.route);
  const anyOf = (eligible.find((space) => space.id === workingSpaceId) ?? eligible[0])?.id;
  const working = spaces?.find((space) => space.id === workingSpaceId);
  const targets = spanning ? eligible : offered && working ? [working] : [];
  return { spanning, offered, anyOf, targets, outside };
}

/** How an action asks for its space in « Tous les espaces » when several spaces fit. */
export interface SpaceStepCopy {
  /** « Lancer “X” dans quel espace ? » */
  title: string;
  /** The verb of the confirm button (« Lancer »). */
  confirm: string;
  /** Which space the step opens on; the personal one by default. */
  preselect?: StepPreselect;
  ownerSpaceId?: string | null;
  /** Why the reader's other spaces are not offered (« l'agent n'y est pas actif »); no summary line without it. */
  excludedReason?: string;
}

interface SpaceActionOptions {
  /**
   * Before acting in a space other than the working one, reads what the act opens there and
   * resolves to the `act` to run; a failed read (it reports itself) runs nothing.
   */
  prepare?: (spaceId: string, act: SpaceAct) => Promise<SpaceAct>;
  /** The copy of the space step; every action offered in « Tous les espaces » gives it. */
  step?: SpaceStepCopy;
}

/**
 * An action naming no space. In a space it acts there. In « Tous les espaces » it acts at once in
 * the only space that grants `need`, and asks which one (`step`, render it beside the trigger)
 * when there are several. `runIn`: in one of `targets`, for a deed naming its own space.
 */
export function useSpaceAction(
  need: SpaceNeed,
  among?: readonly string[],
  { prepare, step: copy }: SpaceActionOptions = {},
) {
  const { spanning, targets, offered, outside } = useSpacesFor(need, among);
  const workingSpaceId = useCurrentSpaceId();
  const { ask, node, pending: picking } = useSpaceStep();
  const [reading, setReading] = useState(false);

  /** Acts in `spaceId`, once `prepare` has read what the act opens there. Rejects when the read fails. */
  const actIn = async (spaceId: string, act: SpaceAct) => {
    if (!prepare || spaceId === workingSpaceId) return act(spaceId);
    setReading(true);
    try {
      (await prepare(spaceId, act))(spaceId);
    } finally {
      setReading(false);
    }
  };

  const run = (act: SpaceAct) => {
    if (!spanning) {
      if (workingSpaceId) act(workingSpaceId);
      return;
    }
    const [only] = targets;
    if (targets.length === 1 && only) {
      actIn(only.id, act).catch(() => undefined);
      return;
    }
    if (targets.length < 2 || !copy) return;
    ask({
      spaces: targets,
      title: copy.title,
      confirm: copy.confirm,
      preselect: copy.preselect,
      ownerSpaceId: copy.ownerSpaceId,
      excluded:
        copy.excludedReason && outside > 0
          ? { count: outside, reason: copy.excludedReason }
          : undefined,
      onPick: (spaceId) => actIn(spaceId, act),
    });
  };

  const runIn = (spaceId: string, act: SpaceAct) => {
    if (targets.some((space) => space.id === spaceId)) actIn(spaceId, act).catch(() => undefined);
  };

  const step: ReactNode = node;
  return {
    spanning,
    offered,
    targets,
    ready: spanning ? targets.length > 0 : !!workingSpaceId,
    pending: reading || picking,
    run,
    runIn,
    step,
  };
}
