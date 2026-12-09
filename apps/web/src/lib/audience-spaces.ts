// SPDX-License-Identifier: Apache-2.0

// The team spaces of « Accès » and the writes of a save, diffed from one library snapshot. A tick is
// the access: the package is placed in the space or not, switched on or off there by the space's own
// library. The access (the team axis and the team spaces chosen one by one) is one write, which also
// places the package in the spaces it joins; a withdrawal by a reader without the home's share is a
// step of its own (`DELETE …/shares/{spaceId}`). Where the dialog chooses no access (a system
// package, one the deployment activates everywhere) a tick switches the space on or off instead.

import type { LibraryPackageItem, LibraryPlacement } from "../hooks/use-library";
import {
  activationGate,
  mayChooseSpaces,
  mayRemoveFromSpace,
  runsIn,
  type ActivationRefusal,
} from "./catalogue-gates";
import type { TeamSpace } from "./team-space";
import {
  chosenWhenTeamAxisOff,
  hasOrgAxis,
  sameAccess,
  type ReachAccess,
  type ReachAxes,
  type ReachMode,
} from "./reach-axes";

type AudienceRow = Pick<
  LibraryPackageItem,
  "access" | "home_space_id" | "allowed_actions" | "placements" | "activation"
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
  /** A placement the reader may take away by unticking it, whatever its state. */
  removable: boolean;
  /** The working space, marked « ici ». */
  here: boolean;
  /** The package's home: its owner space. */
  home: boolean;
  /** The checkbox is ticked: the package is there once saved (on, off, or waiting for members). */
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

/** The package runs there. */
export const runs = (after: SpaceAfter) => after === "active" || after === "viaOffer";

/** The package is there, switched on or off, or waiting for its members. */
const held = (after: SpaceAfter) => after !== "absent";

/** A switch: unticking switches off; a space the reader may share to but not switch on takes `share`. */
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
    mayChooseSpaces(row) &&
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

/** The access: unticking removes; ticking places it as {@link spaceVerb} switches it on. */
function accessVerb(
  row: AudienceRow,
  space: AudienceSpace,
  placement: LibraryPlacement | undefined,
  projected: SpaceAfter,
  removable: boolean,
): { verb: SpaceVerb | null; refusal: ActivationRefusal | null } {
  if (!held(projected)) return spaceVerb(row, space, placement, projected);
  return { verb: removable ? "remove" : null, refusal: null };
}

/** What a save writes: the access once, then one space at a time. */
export type SaveStep =
  | { kind: "access"; access: ReachAccess }
  | { kind: "space"; spaceId: string; verb: "activate" | "deactivate" | "remove" };

/** The placements that hold the package in a team space apart from its home, an offer's included. */
const holdsPackage = (placement: LibraryPlacement | undefined) =>
  !!placement &&
  placement.state !== "none" &&
  (placement.via === "shared" || placement.via === "organization");

export interface AudienceInput {
  /** `null` until the reader touches the offer. */
  choice: ReachAxes | null;
  ticks: Readonly<Record<string, boolean>>;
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
  const chosen: ReachAxes = input.choice ?? { all_team_spaces: current.all_team_spaces };
  // A package the deployment activates everywhere takes no offer: only its spaces are edited.
  const offerShown = !(row.active_by_default && !hasOrgAxis(current));
  const { ticks } = input;
  // One row per team space: the home, then the working space, then the others.
  const rank = (id: string) => (id === row.home_space_id ? 0 : id === input.workingSpaceId ? 1 : 2);
  const ordered = [...spaces].sort((a, b) => rank(a.id) - rank(b.id));
  // A system package is the deployment's in every space: switched on there, never chosen.
  const choosable = row.source !== "system";
  // A tick is the access where the dialog chooses one, a switch elsewhere.
  const byAccess = choosable && offerShown;
  const activationSpaceId = input.activation?.spaceId;
  const placementOf = (spaceId: string) =>
    row.placements.find((entry) => entry.space_id === spaceId);
  const rows: AudienceSpaceRow[] = ordered.map((space) => {
    const placement = placementOf(space.id);
    const projected = projectedAfter(placement, chosen, choosable);
    // The access names team spaces only; the team axis covers them all, none is removed alone.
    const removable =
      choosable &&
      !chosen.all_team_spaces &&
      mayRemoveFromSpace(row, space.id, ["shared", "organization"]);
    const { verb, refusal } = byAccess
      ? accessVerb(row, space, placement, projected, removable)
      : spaceVerb(row, space, placement, projected);
    const tick = verb ? ticks[space.id] : undefined;
    // « Activer » opened the dialog for a space holding the package switched off: it switches it on.
    const switchedOn =
      byAccess &&
      space.id === activationSpaceId &&
      projected === "off" &&
      activationGate(row, space.id, true).allowed;
    const write: SpaceVerb | null = switchedOn
      ? "activate"
      : tick !== undefined && tick !== (byAccess ? held(projected) : runs(projected))
        ? verb
        : null;
    const unplaced = !placement || placement.state === "none";
    const joins = choosable && (write === "share" || (write === "activate" && unplaced));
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
      home: space.id === row.home_space_id,
      checked: byAccess ? held(after) : runs(after) || after === "awaitingMembers",
    };
  });
  // The access names the team spaces chosen one by one: those it has, the ones a save adds or
  // removes, and, once the team axis is left, every team space that held the package through it
  // (nothing is lost unless the reader removes it). Under the team axis it names none, nor ever
  // for a system package: leaving the axis withdraws what it held only through the offer.
  const leaving = choosable && current.all_team_spaces && !chosen.all_team_spaces;
  const holders = leaving
    ? rows.filter((entry) => holdsPackage(placementOf(entry.id))).map((entry) => entry.id)
    : [];
  const nextIds = new Set(chosenWhenTeamAxisOff(current.space_ids, holders));
  // A reader without the home's share withdraws one space at a time, outside the access.
  const withdrawals = rows
    .filter((entry) => entry.write === "remove" && !mayChooseSpaces(row))
    .map((entry) => entry.id);
  for (const entry of rows) {
    if (entry.write === "remove" && mayChooseSpaces(row)) nextIds.delete(entry.id);
    if (entry.joins) nextIds.add(entry.id);
  }
  const next: ReachAccess = {
    all_team_spaces: chosen.all_team_spaces,
    space_ids: chosen.all_team_spaces ? [] : [...nextIds],
  };
  const access = sameAccess(current, next) ? null : next;
  // The switches of placements that stand (a system package's, the activation's), then the personal
  // space's own.
  const switches = rows.flatMap((entry) =>
    !entry.joins && (entry.write === "activate" || entry.write === "deactivate")
      ? [{ spaceId: entry.id, verb: entry.write }]
      : [],
  );
  // A personal space has no row: it is switched on directly, when the package is placed there
  // (its home, or reached through a team space): the server refuses to place it anywhere else.
  const home: SaveStep[] =
    personal && !runsIn(row, personal) && (placementOf(personal)?.state ?? "none") !== "none"
      ? [{ kind: "space", spaceId: personal, verb: "activate" }]
      : [];
  const working = rows.find((entry) => entry.id === input.activation?.spaceId);
  const kept = access ?? current;
  return {
    chosen,
    offerShown,
    /** « {home} uniquement » is a mode: a system package has no home, each space switches it. */
    ownShown: choosable,
    rows,
    /** Spaces whose placement stays switched off once saved. */
    switchedOff: rows.filter((entry) => entry.after === "off"),
    /** The access as it stands, the one a narrowing is measured from. */
    stored: current,
    /** The access a save writes, `null` when it leaves it as it stands. */
    access,
    /** The access once saved, the withdrawals outside it included: what a narrowing measures. */
    reachAfter: {
      ...kept,
      space_ids: kept.space_ids.filter((spaceId) => !withdrawals.includes(spaceId)),
    },
    /**
     * The team spaces a narrowing names: the rows, the home, a personal space and a system placement
     * of the space's own (it stands whatever the access) aside.
     */
    teamSpaces: rows.filter(
      (entry) => entry.id !== row.home_space_id && placementOf(entry.id)?.via !== "system",
    ),
    steps: [
      ...(access ? [{ kind: "access" as const, access }] : []),
      ...switches.map((change) => ({ kind: "space" as const, ...change })),
      ...withdrawals.map((spaceId) => ({
        kind: "space" as const,
        spaceId,
        verb: "remove" as const,
      })),
      ...home,
    ] satisfies SaveStep[],
    /** The save leaves the activation's space running it. */
    activates: !!personal || (!!working && runs(working.after)),
  };
}

export type AudiencePlan = ReturnType<typeof audiencePlan>;

/**
 * Where the team spaces stand: the offer, else the spaces beyond the home ticked, else its home
 * alone.
 */
export function packageMode(plan: Pick<AudiencePlan, "chosen" | "rows">): ReachMode {
  if (plan.chosen.all_team_spaces) return "all";
  return plan.rows.some((row) => !row.home && row.checked) ? "chosen" : "own";
}

/**
 * The team spaces beyond the home « {home} uniquement » unticks once the team axis is off: each one
 * ticked that the reader may untick (a removal, a switch-off, a tick of this session undone).
 */
export function homeOnlyUnticks(rows: readonly AudienceSpaceRow[]): string[] {
  return rows.filter((row) => !row.home && row.checked && row.verb).map((row) => row.id);
}

/** A ticked team space beyond the home the reader may not untick keeps « {home} uniquement » away. */
export const homeOnlyBlocked = (rows: readonly AudienceSpaceRow[]) =>
  rows.some((row) => !row.home && row.checked && !row.verb);
