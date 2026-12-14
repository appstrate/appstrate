// SPDX-License-Identifier: Apache-2.0

// The spaces of « Accès » and the writes of a save, diffed from one library snapshot. Each team space
// has two controls: its tick is the access (the package is placed there or not) and its switch
// whether it runs there. The access (the team axis and the team spaces chosen one by one) is one
// write, which also places the package in the spaces it joins, switched on where the reader may
// activate; a withdrawal by a reader without the home's share is a step of its own
// (`DELETE …/shares/{spaceId}`); each switch moved is one step, after the access. Where « Accès »
// chooses no access (a system package, one the deployment activates everywhere) a space has its
// switch alone. A move of the owner is planned on the row it leaves (`projectMove`).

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

/** A team space as « Accès » names it; `member`: the reader belongs to it (a share needs it). */
export type AudienceSpace = TeamSpace & { member: boolean };

type SpaceVerb = "activate" | "share" | "deactivate" | "remove";

/**
 * What a space holds once saved. `awaitingMembers` is only this session's `share`: a standing
 * inactive placement is `off`.
 */
type SpaceAfter = "viaOffer" | "active" | "off" | "awaitingMembers" | "absent";

/** A space's switch, from whether the package runs there once the access is written. */
interface SpaceSwitch {
  /** The package runs there once saved. */
  active: boolean;
  /** The write flipping the switch; `null` locks it. */
  switchVerb: "activate" | "deactivate" | null;
  /** Why the switch is locked, when the server names it. */
  switchRefusal: ActivationRefusal | null;
  /** The switch step this space adds to the save, when the reader moved its switch. */
  flip: "activate" | "deactivate" | null;
}

export type AudienceSpaceRow = AudienceSpace &
  SpaceSwitch & {
    /** The owner a move in the draft leaves: its tick is whether the move keeps the package there. */
    previous: boolean;
    after: SpaceAfter;
    /** The write a tick away from what the offer leaves sends; `null` locks the checkbox. */
    verb: SpaceVerb | null;
    refusal: ActivationRefusal | null;
    /** The write this row's tick adds to the save. */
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

function spaceSwitch(
  row: LibraryPackageItem,
  spaceId: string,
  running: boolean,
  switchable: boolean,
  wanted: boolean | undefined,
): SpaceSwitch {
  const gate = activationGate(row, spaceId, !running);
  const switchVerb = switchable && gate.allowed ? (running ? "deactivate" : "activate") : null;
  const flip = switchVerb && wanted !== undefined && wanted !== running ? switchVerb : null;
  return {
    active: flip ? !running : running,
    switchVerb,
    switchRefusal: switchable && !gate.allowed ? gate.refusal : null,
    flip,
  };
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
  /** The access wanted in each team space the reader ticked or unticked. */
  ticks: Readonly<Record<string, boolean>>;
  /** Whether the package should run, in each space whose switch the reader moved. */
  switches?: Readonly<Record<string, boolean>>;
  /** The reader's own personal space: its switch, when the package is there. */
  personalSpaceId?: string | null;
  /** The team space a move in the draft leaves: listed after the home, ticked while it keeps it. */
  leftSpaceId?: string | null;
  workingSpaceId: string | null;
  /** The space « Activer » asked « Accès » for. */
  activation?: { spaceId: string; personal: boolean };
}

/** Everything « Accès » shows and a save sends, from one library row. */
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
  const leftId = input.leftSpaceId ?? null;
  const rank = (id: string) =>
    id === row.home_space_id ? 0 : id === leftId ? 1 : id === input.workingSpaceId ? 2 : 3;
  const ordered = [...spaces].sort((a, b) => rank(a.id) - rank(b.id));
  // A system package is the deployment's in every space: switched on there, never chosen.
  const choosable = row.source !== "system";
  // A tick is the access where « Accès » chooses one, a switch elsewhere. Under the team axis it is
  // the access for a system package too: the axis holds every team space, none is unticked, and
  // each space's switch is its own column.
  const byAccess = offerShown && (choosable || chosen.all_team_spaces);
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
    const previous = space.id === leftId;
    // The owner a move leaves: its tick is the move's own (`keep_in_previous_home`), written with
    // it whatever the reader may do in the access. Under the offer the move keeps it anyway: an
    // ordinary row.
    const byMove = previous && !current.all_team_spaces && !chosen.all_team_spaces;
    const { verb, refusal } = byMove
      ? { verb: held(projected) ? ("remove" as const) : ("share" as const), refusal: null }
      : byAccess
        ? accessVerb(row, space, placement, projected, removable)
        : spaceVerb(row, space, placement, projected);
    const tick = verb && !byMove ? ticks[space.id] : undefined;
    // « Activer » asked for a space holding the package switched off: it switches it on.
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
    const accessAfter = write ? AFTER_VERB[write] : projected;
    // The switch, where the access leaves the package: a share waiting for its members has none.
    const switchable = byAccess && held(accessAfter) && accessAfter !== "awaitingMembers";
    const switched = spaceSwitch(
      row,
      space.id,
      runs(accessAfter),
      switchable,
      input.switches?.[space.id],
    );
    const after: SpaceAfter = switched.flip ? (switched.active ? "active" : "off") : accessAfter;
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
      previous,
      checked: byAccess ? held(after) : runs(after) || after === "awaitingMembers",
      ...switched,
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
  // A personal space has no team row: it is switched on directly, when the package is placed there
  // (its home, or reached through a team space): the server refuses to place it anywhere else.
  const home: SaveStep[] =
    personal && !runsIn(row, personal) && (placementOf(personal)?.state ?? "none") !== "none"
      ? [{ kind: "space", spaceId: personal, verb: "activate" }]
      : [];
  const flips = rows.flatMap((entry) =>
    entry.flip ? [{ kind: "space" as const, spaceId: entry.id, verb: entry.flip }] : [],
  );
  const own = personalRow(row, input);
  const ownFlip: SaveStep[] =
    own?.flip && own.id !== personal ? [{ kind: "space", spaceId: own.id, verb: own.flip }] : [];
  const working = rows.find((entry) => entry.id === input.activation?.spaceId);
  const kept = access ?? current;
  return {
    chosen,
    offerShown,
    /** « {home} uniquement » is a mode: a system package has no home, each space switches it. */
    ownShown: choosable,
    /** Each team space has a tick (its access) and a switch; otherwise its switch alone. */
    byAccess,
    rows,
    /** The reader's own personal space, when the package is there: its switch alone. */
    personal: own,
    /**
     * The access as it stands, the one a narrowing is measured from: the owner a move leaves holds
     * the package until the save.
     */
    stored:
      leftId && !current.all_team_spaces && !current.space_ids.includes(leftId)
        ? { ...current, space_ids: [...current.space_ids, leftId] }
        : current,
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
      ...flips,
      ...ownFlip,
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

/** The switch of the reader's own personal space, which takes no access: there when the package is. */
export interface PersonalSpaceRow extends SpaceSwitch {
  id: string;
  /** The package's home. */
  home: boolean;
}

function personalRow(row: LibraryPackageItem, input: AudienceInput): PersonalSpaceRow | null {
  const id = input.personalSpaceId;
  if (!id) return null;
  const placement = row.placements.find((entry) => entry.space_id === id);
  if (!placement || placement.state === "none") return null;
  return {
    id,
    home: id === row.home_space_id,
    ...spaceSwitch(row, id, placement.state === "active", true, input.switches?.[id]),
  };
}

/** A new owner for the package: its space, and whether the space it leaves keeps it. */
export interface OwnerMove {
  spaceId: string;
  /** The space being left keeps it: its row stays ticked. */
  keep: boolean;
  /** The space being left is a team space: only a team space keeps its row. */
  leavingTeam: boolean;
}

/**
 * The library row as `PUT …/home` leaves it, to plan the rest of a save on before it is written:
 * the new home holds the package (switched on, unless it had switched it off), and the space left
 * keeps its placement as one of the access's chosen spaces (its row ticked, a team space holding
 * a row), as an offer row where the team axis reaches it, or loses it. The save re-reads
 * the library once the move is written and plans again from what the server says.
 */
export function projectMove(row: LibraryPackageItem, move: OwnerMove | null): LibraryPackageItem {
  if (!move || move.spaceId === row.home_space_id) return row;
  const previous = row.home_space_id;
  const leaving = row.placements.find((entry) => entry.space_id === previous);
  const kept = move.keep && move.leavingTeam && !!leaving && leaving.state !== "none";
  const offered = move.leavingTeam && row.access.all_team_spaces;
  const arriving = row.placements.find((entry) => entry.space_id === move.spaceId);
  const placements: LibraryPlacement[] = row.placements.flatMap((entry) => {
    if (entry.space_id === move.spaceId) return [];
    if (entry.space_id !== previous) return [entry];
    if (kept) return [{ ...entry, via: offered ? "organization" : "shared" }];
    return offered ? [{ ...entry, via: "organization" }] : [];
  });
  placements.push({
    space_id: move.spaceId,
    via: "home",
    state: arriving?.state === "inactive" ? "inactive" : "active",
    shared_by: null,
  });
  const spaceIds = row.access.space_ids.filter((id) => id !== move.spaceId);
  return {
    ...row,
    home_space_id: move.spaceId,
    placements,
    access: {
      ...row.access,
      space_ids:
        kept && !offered && previous && !spaceIds.includes(previous)
          ? [...spaceIds, previous]
          : spaceIds,
    },
  };
}
