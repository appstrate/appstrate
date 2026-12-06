// SPDX-License-Identifier: Apache-2.0

// The team spaces of « Accès » and the writes of a save, diffed from one library snapshot.

import type { LibraryPackageItem, LibraryPlacement, OrgOffer } from "../hooks/use-library";
import { activationGate, type ActivationRefusal } from "./catalogue-gates";
import { NO_OFFER, offerNarrows, offerToWrite, sameOffer } from "./org-offer-change";

type AudienceRow = Pick<
  LibraryPackageItem,
  "org_offer" | "home_space_id" | "home_shareable" | "placements" | "activation"
>;

/** A team space as the dialog names it; `member`: the reader belongs to it (a share needs it). */
export interface AudienceSpace {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  personal?: boolean;
  orphaned_at?: string | null;
  member: boolean;
}

type SpaceVerb = "activate" | "share" | "deactivate" | "remove";

/** What a tick sends; taking a placement away is « Retirer » alone. */
type RowVerb = Exclude<SpaceVerb, "remove">;

/** What a space holds once saved. `awaitingMembers` is only this session's `share`: a standing inactive placement is `off`. */
type SpaceAfter = "viaOffer" | "active" | "off" | "awaitingMembers" | "absent";

export interface AudienceSpaceRow extends AudienceSpace {
  after: SpaceAfter;
  /** The write a tick away from what the offer leaves sends; `null` locks the checkbox. */
  verb: RowVerb | null;
  refusal: ActivationRefusal | null;
  /** The write this row adds to the save. */
  write: SpaceVerb | null;
  /** A placement the reader may take away (« Retirer »), whatever its state. */
  removable: boolean;
}

/** The placement once `next` is written: leaving `all_team_spaces` keeps the offer's placement as the space's own. */
function placementUnder(row: AudienceRow, spaceId: string, next: OrgOffer) {
  const placement = row.placements.find((entry) => entry.space_id === spaceId);
  if (placement?.via !== "organization" || next.all_team_spaces) return placement;
  return { ...placement, via: "shared" as const };
}

/** The placement's own state: an inactive one is off. */
function projectedAfter(placement: LibraryPlacement | undefined, next: OrgOffer): SpaceAfter {
  if (!placement || placement.state === "none") return next.all_team_spaces ? "viaOffer" : "absent";
  if (placement.state === "inactive") return "off";
  return placement.via === "organization" ? "viaOffer" : "active";
}

/** The row's checkbox is ticked. */
export const runs = (after: SpaceAfter) => after === "active" || after === "viaOffer";

/** A placement of its own the reader may take away (an offer reaching the space would place it again). */
function removable(
  row: AudienceRow,
  spaceId: string,
  next: OrgOffer,
  placement: LibraryPlacement | undefined,
): boolean {
  return (
    !next.all_team_spaces &&
    placement?.via === "shared" &&
    (row.home_shareable || activationGate(row, spaceId, false).allowed)
  );
}

/** Unticking only switches off; a space the reader may share to but not switch on takes `share`. */
function spaceVerb(
  row: AudienceRow,
  space: AudienceSpace,
  placement: LibraryPlacement | undefined,
  projected: SpaceAfter,
): { verb: RowVerb | null; refusal: ActivationRefusal | null } {
  const active = !runs(projected);
  const gate = activationGate(row, space.id, active);
  if (gate.allowed) return { verb: active ? "activate" : "deactivate", refusal: null };
  const shareable =
    active &&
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

/** One row per team space, the working space first; `ticks` and `removals` are ignored where the space cannot take them. */
export function audienceSpaceRows(
  row: AudienceRow,
  spaces: readonly AudienceSpace[],
  next: OrgOffer,
  ticks: Readonly<Record<string, boolean>>,
  removals: ReadonlySet<string>,
  workingSpaceId?: string | null,
): AudienceSpaceRow[] {
  const ordered = [
    ...spaces.filter((space) => space.id === workingSpaceId),
    ...spaces.filter((space) => space.id !== workingSpaceId),
  ];
  return ordered.map((space) => {
    const placement = placementUnder(row, space.id, next);
    const projected = projectedAfter(placement, next);
    const { verb, refusal } = spaceVerb(row, space, placement, projected);
    const mayRemove = removable(row, space.id, next, placement);
    const tick = verb ? ticks[space.id] : undefined;
    const write =
      mayRemove && removals.has(space.id)
        ? "remove"
        : tick !== undefined && tick !== runs(projected)
          ? verb
          : null;
    return {
      ...space,
      after: write ? AFTER_VERB[write] : projected,
      verb,
      refusal,
      write,
      removable: mayRemove,
    };
  });
}

const VERB_ORDER: Record<SpaceVerb, number> = { remove: 0, share: 1, activate: 2, deactivate: 2 };

export type SaveStep =
  { kind: "offer"; offer: OrgOffer | null } | { kind: "space"; spaceId: string; verb: SpaceVerb };

/** The writes of a save: the offer, then removals, shares, switches. */
function saveSteps(
  current: OrgOffer,
  next: OrgOffer,
  rows: readonly AudienceSpaceRow[],
): SaveStep[] {
  const spaces = rows
    .flatMap((entry) => (entry.write ? [{ spaceId: entry.id, verb: entry.write }] : []))
    .sort((a, b) => VERB_ORDER[a.verb] - VERB_ORDER[b.verb]);
  return [
    ...(sameOffer(current, next) ? [] : [{ kind: "offer" as const, offer: offerToWrite(next) }]),
    ...spaces.map((change) => ({ kind: "space" as const, ...change })),
  ];
}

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
  // Serving the reader's personal space through the offer reaches at least the administrators.
  const chosen =
    input.choice ??
    (offerOnly && current.personal_spaces === "none"
      ? { ...current, personal_spaces: "admins" as const }
      : current);
  // A package the deployment activates everywhere takes no offer: only its spaces are edited.
  const offerShown = !(row.active_by_default && !row.org_offer);
  // The offer edits every team space at once: the list is hidden, its ticks and removals void.
  const allTeams = offerShown && row.org_offerable && chosen.all_team_spaces;
  const rows = audienceSpaceRows(
    row,
    spaces,
    chosen,
    allTeams ? {} : input.ticks,
    allTeams ? new Set() : input.removals,
    input.workingSpaceId,
  );
  // A personal space has no row: its home is switched on directly.
  const home: SaveStep[] =
    personal &&
    !offerOnly &&
    row.placements.find((p) => p.space_id === personal)?.state !== "active"
      ? [{ kind: "space", spaceId: personal, verb: "activate" }]
      : [];
  const working = rows.find((entry) => entry.id === input.activation?.spaceId);
  return {
    current,
    chosen,
    offerShown,
    allTeams,
    offerOnly,
    rows,
    steps: [...saveSteps(current, chosen, rows), ...home],
    /** The save leaves the activation's space running it. */
    activates: !!personal || (!!working && runs(working.after)),
  };
}

/** Whether the save stops the package, per axis, in spaces the standing offer reaches. */
export function narrowingWarnings(
  current: OrgOffer,
  next: OrgOffer,
  rows: readonly AudienceSpaceRow[],
  standing: Pick<AudienceRow, "placements">,
): { personal: boolean; teams: boolean } {
  const narrows = offerNarrows(current, next);
  const runningViaOffer = (spaceId: string) =>
    standing.placements.some(
      (entry) =>
        entry.space_id === spaceId && entry.via === "organization" && entry.state === "active",
    );
  return {
    personal: narrows.personal,
    teams: narrows.teams && rows.some((entry) => runningViaOffer(entry.id) && !runs(entry.after)),
  };
}
