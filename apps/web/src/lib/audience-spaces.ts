// SPDX-License-Identifier: Apache-2.0

// The team spaces of « Accès » and the writes of a save, diffed from one library snapshot. The
// access (axes and the team spaces chosen one by one) is one write, which also places the package
// in the spaces it joins; switching an existing placement on or off is a step of its own.

import type { LibraryPackageItem, LibraryPlacement } from "../hooks/use-library";
import {
  activationGate,
  mayRemoveFromSpace,
  runsIn,
  type ActivationRefusal,
} from "./catalogue-gates";
import { isListedSpace, type TeamSpace } from "./team-space";
import {
  chosenWhenTeamAxisOff,
  hasOrgAxis,
  sameAccess,
  type ReachAccess,
  type ReachAxes,
} from "./reach-axes";

type AudienceRow = Pick<
  LibraryPackageItem,
  "access" | "home_space_id" | "home_shareable" | "placements" | "activation"
>;

/** A team space as the dialog names it; `member`: the reader belongs to it (a share needs it). */
export type AudienceSpace = TeamSpace & { member: boolean };

type SpaceVerb = "activate" | "share" | "deactivate" | "remove";

/**
 * What a space holds once saved. `awaitingMembers` is only this session's `share`: a standing
 * inactive placement is `off`.
 */
type SpaceAfter = "viaOffer" | "active" | "off" | "awaitingMembers" | "absent";

export type AudienceSpaceRow = AudienceSpace & {
  after: SpaceAfter;
  /** The write a tick away from what the offer leaves sends; `null` locks the checkbox. */
  verb: SpaceVerb | null;
  refusal: ActivationRefusal | null;
  /** The write this row adds to the save. */
  write: SpaceVerb | null;
  /**
   * The access places it: a share, or a switch-on where it holds no placement yet (`PUT …/access`
   * lands it on where the reader may activate).
   */
  joins: boolean;
  /** A placement the reader may take away (« Retirer »), whatever its state. */
  removable: boolean;
  /** The working space, marked « ici ». */
  here: boolean;
  /** The checkbox is ticked: the package runs there once saved, or waits for members. */
  checked: boolean;
};

/**
 * The placement's own state: an inactive one is off. `keptOffAxis` false: a team space the access
 * cannot name (a system package's), whose offer placement the team axis takes away when it goes.
 */
function projectedAfter(
  placement: LibraryPlacement | undefined,
  next: ReachAxes,
  keptOffAxis: boolean,
): SpaceAfter {
  if (!placement || placement.state === "none") return next.all_team_spaces ? "viaOffer" : "absent";
  const offered = placement.via === "organization";
  if (offered && !next.all_team_spaces && !keptOffAxis) return "absent";
  if (placement.state === "inactive") return "off";
  return offered && next.all_team_spaces ? "viaOffer" : "active";
}

/** The row's checkbox is ticked. */
export const runs = (after: SpaceAfter) => after === "active" || after === "viaOffer";

/** Unticking only switches off; a space the reader may share to but not switch on takes `share`. */
function spaceVerb(
  row: AudienceRow,
  space: AudienceSpace,
  placement: LibraryPlacement | undefined,
  projected: SpaceAfter,
): { verb: SpaceVerb | null; refusal: ActivationRefusal | null } {
  const turnsOn = !runs(projected);
  const gate = activationGate(row, space.id, turnsOn);
  if (gate.allowed) return { verb: turnsOn ? "activate" : "deactivate", refusal: null };
  const shareable =
    turnsOn &&
    row.home_shareable &&
    space.member &&
    row.home_space_id !== space.id &&
    (!placement || placement.state === "none");
  return shareable ? { verb: "share", refusal: null } : { verb: null, refusal: gate.refusal };
}

const AFTER_VERB: Record<SpaceVerb, SpaceAfter> = {
  activate: "active",
  share: "awaitingMembers",
  deactivate: "off",
  remove: "absent",
};

/** What a save writes: the access once (`activating`: the spaces it switches on), then the switches. */
export type SaveStep =
  | { kind: "access"; access: ReachAccess; activating: string[] }
  | { kind: "space"; spaceId: string; verb: "activate" | "deactivate" };

/** A listed personal space (an orphaned one shows to administrators); an unlisted space counts as team. */
const isPersonalRow = (space: AudienceSpace) => isListedSpace(space) && space.personal;

/** The placements that hold the package in a team space apart from its home, an offer's included. */
const holdsPackage = (placement: LibraryPlacement | undefined) =>
  !!placement &&
  placement.state !== "none" &&
  (placement.via === "shared" || placement.via === "organization");

export interface AudienceInput {
  /** `null` until the reader touches the offer. */
  choice: ReachAxes | null;
  ticks: Readonly<Record<string, boolean>>;
  removals: ReadonlySet<string>;
  workingSpaceId: string | null;
  /** The space « Activer » opened the dialog for. */
  activation?: { spaceId: string; personal: boolean };
}

/** Everything the dialog shows and a save sends, from one library row. */
export function audiencePlan(
  row: LibraryPackageItem,
  spaces: readonly AudienceSpace[],
  input: AudienceInput,
) {
  const current = row.access;
  const personal = input.activation?.personal ? input.activation.spaceId : null;
  // The reader's personal space takes a package homed elsewhere through an offer only.
  const offerOnly = !!personal && row.home_space_id !== personal;
  // Serving the reader's personal space through the offer reaches every personal space.
  const chosen: ReachAxes = input.choice ?? {
    all_personal_spaces: current.all_personal_spaces || offerOnly,
    all_team_spaces: current.all_team_spaces,
  };
  // A package the deployment activates everywhere takes no offer: only its spaces are edited.
  const offerShown = !(row.active_by_default && !hasOrgAxis(current));
  // The offer edits every team space at once: the list is hidden, its ticks and removals void.
  const allTeams = offerShown && row.org_offerable && chosen.all_team_spaces;
  const ticks: Readonly<Record<string, boolean>> = allTeams ? {} : input.ticks;
  const removals = allTeams ? new Set<string>() : input.removals;
  // One row per team space, the working space first.
  const ordered = [
    ...spaces.filter((space) => space.id === input.workingSpaceId),
    ...spaces.filter((space) => space.id !== input.workingSpaceId),
  ];
  // A system package is the deployment's in every space: switched on there, never chosen.
  const choosable = row.source !== "system";
  const placementOf = (spaceId: string) =>
    row.placements.find((entry) => entry.space_id === spaceId);
  const rows: AudienceSpaceRow[] = ordered.map((space) => {
    const placement = placementOf(space.id);
    const teamRow = !isPersonalRow(space);
    const projected = projectedAfter(placement, chosen, choosable || !teamRow);
    const { verb, refusal } = spaceVerb(row, space, placement, projected);
    // The access names team spaces only; an offer reaching every team space would place it again.
    const removable =
      choosable &&
      teamRow &&
      !chosen.all_team_spaces &&
      mayRemoveFromSpace(row, space.id, ["shared", "organization"]);
    const tick = verb ? ticks[space.id] : undefined;
    const write =
      removable && removals.has(space.id)
        ? "remove"
        : tick !== undefined && tick !== runs(projected)
          ? verb
          : null;
    const unplaced = !placement || placement.state === "none";
    const joins = choosable && (write === "share" || (write === "activate" && unplaced && teamRow));
    const after = write ? AFTER_VERB[write] : projected;
    return {
      ...space,
      after,
      verb,
      refusal,
      write,
      joins,
      removable,
      here: space.id === input.workingSpaceId,
      checked: runs(after) || after === "awaitingMembers",
    };
  });
  // The access names the team spaces chosen one by one: those it has, the ones a save adds or
  // removes, and, once the team axis is left, every team space that held the package through it
  // (nothing is lost unless the reader removes it). Under the team axis it names none, nor ever
  // for a system package: leaving the axis withdraws what it held only through the offer.
  const leaving = choosable && current.all_team_spaces && !chosen.all_team_spaces;
  const holders = leaving
    ? rows
        .filter(
          (entry) =>
            !isPersonalRow(entry) &&
            entry.id !== row.home_space_id &&
            holdsPackage(placementOf(entry.id)),
        )
        .map((entry) => entry.id)
    : [];
  const nextIds = new Set(chosenWhenTeamAxisOff(current.space_ids, holders));
  for (const entry of rows) {
    if (entry.write === "remove") nextIds.delete(entry.id);
    if (entry.joins) nextIds.add(entry.id);
  }
  const next: ReachAccess = {
    all_personal_spaces: chosen.all_personal_spaces,
    all_team_spaces: chosen.all_team_spaces,
    space_ids: chosen.all_team_spaces ? [] : [...nextIds].sort(),
  };
  const access = sameAccess(current, next) ? null : next;
  // The switches of placements that stand, then the personal home.
  const switches = rows.flatMap((entry) =>
    !entry.joins && (entry.write === "activate" || entry.write === "deactivate")
      ? [{ spaceId: entry.id, verb: entry.write }]
      : [],
  );
  // A personal space has no row: its home is switched on directly.
  const home: SaveStep[] =
    personal && !offerOnly && !runsIn(row, personal)
      ? [{ kind: "space", spaceId: personal, verb: "activate" }]
      : [];
  const working = rows.find((entry) => entry.id === input.activation?.spaceId);
  const activating = rows
    .filter((entry) => entry.joins && entry.write === "activate")
    .map((entry) => entry.id);
  return {
    chosen,
    offerShown,
    offerOnly,
    rows,
    /** Spaces whose placement stays switched off once saved. */
    switchedOff: rows.filter((entry) => entry.after === "off").length,
    /** The access as it stands, the one a narrowing is measured from. */
    stored: current,
    /** The access a save writes, `null` when it leaves it as it stands. */
    access,
    /**
     * The team spaces a narrowing names: the rows, the home, a personal space and a system placement
     * of the space's own (it stands whatever the access) aside.
     */
    teamSpaces: rows.filter(
      (entry) =>
        !isPersonalRow(entry) &&
        entry.id !== row.home_space_id &&
        placementOf(entry.id)?.via !== "system",
    ),
    steps: [
      ...(access ? [{ kind: "access" as const, access, activating }] : []),
      ...switches.map((change) => ({ kind: "space" as const, ...change })),
      ...home,
    ] satisfies SaveStep[],
    /** The save leaves the activation's space running it. */
    activates: !!personal || (!!working && runs(working.after)),
  };
}

export type AudiencePlan = ReturnType<typeof audiencePlan>;

/** The spaces a save switches on, each asked about first (`beforeActivate`). */
export function activationsOf(steps: readonly SaveStep[]): string[] {
  return steps.flatMap((step) =>
    step.kind === "access" ? step.activating : step.verb === "activate" ? [step.spaceId] : [],
  );
}

/** The steps once the caller took the activations of `takenOver` over: those spaces drop out. */
export function withoutTakenOver(
  steps: readonly SaveStep[],
  takenOver: ReadonlySet<string>,
): SaveStep[] {
  return steps.flatMap((step): SaveStep[] => {
    if (step.kind === "space") {
      return step.verb === "activate" && takenOver.has(step.spaceId) ? [] : [step];
    }
    // Only a space the access joins leaves it: a standing placement stays chosen.
    const left = new Set(step.activating.filter((id) => takenOver.has(id)));
    return [
      {
        ...step,
        access: { ...step.access, space_ids: step.access.space_ids.filter((id) => !left.has(id)) },
        activating: step.activating.filter((id) => !left.has(id)),
      },
    ];
  });
}
