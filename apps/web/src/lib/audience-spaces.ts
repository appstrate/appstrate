// SPDX-License-Identifier: Apache-2.0

// The team spaces of « Accès », the writes of a save and its warnings, diffed from one library
// snapshot. The access (axes and the team spaces chosen one by one) is one write; switching a
// package on or off in a space is a step of its own.

import type { LibraryPackageItem, LibraryPlacement, OrgOffer } from "../hooks/use-library";
import {
  activationGate,
  mayRemoveFromSpace,
  runsIn,
  type ActivationRefusal,
} from "./catalogue-gates";
import { isListedSpace, type TeamSpace } from "./team-space";
import { NO_OFFER, explicitSpaceIds, offerNarrows } from "./org-offer-change";
import { chosenWhenTeamAxisOff, sameAxes, sameIds, type ReachAccess } from "./reach-axes";
import { reachNarrowing, narrows as narrowsReach, type ReachNarrowing } from "./reach-narrowing";

type AudienceRow = Pick<
  LibraryPackageItem,
  "org_offer" | "home_space_id" | "home_shareable" | "placements" | "activation"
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
  /** A placement the reader may take away (« Retirer »), whatever its state. */
  removable: boolean;
  /** The working space, marked « ici ». */
  here: boolean;
  /** The checkbox is ticked: the package runs there once saved, or waits for members. */
  checked: boolean;
};

/** The placement's own state: an inactive one is off. */
function projectedAfter(placement: LibraryPlacement | undefined, next: OrgOffer): SpaceAfter {
  if (!placement || placement.state === "none") return next.all_team_spaces ? "viaOffer" : "absent";
  if (placement.state === "inactive") return "off";
  return placement.via === "organization" && next.all_team_spaces ? "viaOffer" : "active";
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

/** What a save writes: the access once, then the switches. */
export type SaveStep =
  | { kind: "access"; access: ReachAccess }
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
  choice: OrgOffer | null;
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
  const current = row.org_offer ?? NO_OFFER;
  const personal = input.activation?.personal ? input.activation.spaceId : null;
  // The reader's personal space takes a package homed elsewhere through an offer only.
  const offerOnly = !!personal && row.home_space_id !== personal;
  // Serving the reader's personal space through the offer reaches every personal space.
  const chosen =
    input.choice ??
    (offerOnly && !current.all_personal_spaces
      ? { ...current, all_personal_spaces: true }
      : current);
  // A package the deployment activates everywhere takes no offer: only its spaces are edited.
  const offerShown = !(row.active_by_default && !row.org_offer);
  // The offer edits every team space at once: the list is hidden, its ticks and removals void.
  const allTeams = offerShown && row.org_offerable && chosen.all_team_spaces;
  const ticks: Readonly<Record<string, boolean>> = allTeams ? {} : input.ticks;
  const removals = allTeams ? new Set<string>() : input.removals;
  // One row per team space, the working space first.
  const ordered = [
    ...spaces.filter((space) => space.id === input.workingSpaceId),
    ...spaces.filter((space) => space.id !== input.workingSpaceId),
  ];
  const rows: AudienceSpaceRow[] = ordered.map((space) => {
    const placement = row.placements.find((entry) => entry.space_id === space.id);
    const projected = projectedAfter(placement, chosen);
    const { verb, refusal } = spaceVerb(row, space, placement, projected);
    // An offer reaching every team space would place it again.
    const removable =
      !chosen.all_team_spaces && mayRemoveFromSpace(row, space.id, ["shared", "organization"]);
    const tick = verb ? ticks[space.id] : undefined;
    const write =
      removable && removals.has(space.id)
        ? "remove"
        : tick !== undefined && tick !== runs(projected)
          ? verb
          : null;
    const after = write ? AFTER_VERB[write] : projected;
    return {
      ...space,
      after,
      verb,
      refusal,
      write,
      removable,
      here: space.id === input.workingSpaceId,
      checked: runs(after) || after === "awaitingMembers",
    };
  });
  // The access names the team spaces chosen one by one: the placements it has, the ones a save
  // adds or removes, and, once the team axis is left, every team space that held the package
  // through it (nothing is lost unless the reader removes it).
  const currentIds = explicitSpaceIds(row.placements);
  const leaving = current.all_team_spaces && !chosen.all_team_spaces;
  const holders = leaving
    ? rows
        .filter(
          (entry) =>
            !isPersonalRow(entry) &&
            entry.id !== row.home_space_id &&
            holdsPackage(row.placements.find((candidate) => candidate.space_id === entry.id)),
        )
        .map((entry) => entry.id)
    : [];
  const nextIds = new Set(chosenWhenTeamAxisOff(currentIds, holders));
  for (const entry of rows) {
    if (entry.write === "remove") nextIds.delete(entry.id);
    if (entry.write === "share") nextIds.add(entry.id);
  }
  const spaceIds = [...nextIds].sort();
  const access: ReachAccess | null =
    sameAxes(current, chosen) && sameIds(currentIds, spaceIds)
      ? null
      : { ...chosen, space_ids: spaceIds };
  const narrowing: ReachNarrowing = access
    ? reachNarrowing(
        { ...current, space_ids: currentIds },
        access,
        rows
          .filter((entry) => !isPersonalRow(entry) && entry.id !== row.home_space_id)
          .map((entry) => entry.id),
      )
    : { teamSpaceIds: [], personal: false };
  // The switches of a save, then the personal home.
  const switches = rows.flatMap((entry) =>
    entry.write === "activate" || entry.write === "deactivate"
      ? [{ spaceId: entry.id, verb: entry.write }]
      : [],
  );
  // A personal space has no row: its home is switched on directly.
  const home: SaveStep[] =
    personal && !offerOnly && !runsIn(row, personal)
      ? [{ kind: "space", spaceId: personal, verb: "activate" }]
      : [];
  const working = rows.find((entry) => entry.id === input.activation?.spaceId);
  const narrows = offerNarrows(current, chosen);
  const runningViaOffer = (spaceId: string) =>
    runsIn(row, spaceId) &&
    row.placements.some((entry) => entry.space_id === spaceId && entry.via === "organization");
  return {
    chosen,
    offerShown,
    allTeams,
    offerOnly,
    rows,
    /** Spaces whose placement stays switched off once saved. */
    switchedOff: rows.filter((entry) => entry.after === "off").length,
    /** The access a save writes, `null` when it leaves it as it stands. */
    access,
    /** What the access takes away from the team spaces and the personal axis. */
    narrowing,
    /** Whether the save takes any reach away. */
    narrows: narrowsReach(narrowing),
    steps: [
      ...(access ? [{ kind: "access" as const, access }] : []),
      ...switches.map((change) => ({ kind: "space" as const, ...change })),
      ...home,
    ] satisfies SaveStep[],
    /** The save leaves the activation's space running it. */
    activates: !!personal || (!!working && runs(working.after)),
    /** Whether the save stops the package, per axis, in spaces the standing offer reaches. */
    warnings: {
      personal: narrows.personal,
      teams: narrows.teams && rows.some((entry) => runningViaOffer(entry.id) && !runs(entry.after)),
    },
  };
}

export type AudiencePlan = ReturnType<typeof audiencePlan>;
