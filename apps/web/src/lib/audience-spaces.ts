// SPDX-License-Identifier: Apache-2.0

// The team spaces of « Qui peut utiliser » and the writes of a save, diffed from one library
// snapshot: a retry plans again from the refetched library and sends only what is left.

import type { LibraryPackageItem, LibraryPlacement, OrgOffer } from "../hooks/use-library";
import { activationGate, type ActivationRefusal } from "./catalogue-gates";
import {
  initialAudience,
  NO_OFFER,
  offerNarrows,
  offerToWrite,
  sameOffer,
} from "./org-offer-change";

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
  member: boolean;
}

type SpaceVerb = "activate" | "share" | "deactivate" | "remove";

/** What a space holds once saved: `awaitingMembers` is placed for its members to switch on. */
type SpaceAfter = "viaOffer" | "active" | "off" | "awaitingMembers" | "absent";

export interface AudienceSpaceRow extends AudienceSpace {
  after: SpaceAfter;
  /** The write a tick away from what the offer leaves sends; `null` locks the checkbox. */
  verb: SpaceVerb | null;
  refusal: ActivationRefusal | null;
  /** The write this row adds to the save. */
  write: SpaceVerb | null;
  home: boolean;
  sharedBy: string | null;
  /** Placed and left off, and the reader may take it away (« Retirer »). */
  removable: boolean;
}

/**
 * The placement once `next` is written. Leaving `all_team_spaces`, by a `PUT` or a withdrawal,
 * keeps the offer's placement as the space's own, on or off.
 */
function placementUnder(row: AudienceRow, spaceId: string, next: OrgOffer) {
  const placement = row.placements.find((entry) => entry.space_id === spaceId);
  if (placement?.via !== "organization" || next.all_team_spaces) return placement;
  return { ...placement, via: "shared" as const };
}

function projectedAfter(placement: LibraryPlacement | undefined, next: OrgOffer): SpaceAfter {
  if (!placement || placement.state === "none") return next.all_team_spaces ? "viaOffer" : "absent";
  if (placement.state === "inactive") return "off";
  return placement.via === "organization" ? "viaOffer" : "active";
}

const runs = (after: SpaceAfter) => after === "active" || after === "viaOffer";

/** A placement of its own the reader may take away; an offer reaching the space would place it again. */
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

function spaceVerb(
  row: AudienceRow,
  space: AudienceSpace,
  next: OrgOffer,
  placement: LibraryPlacement | undefined,
  active: boolean,
): { verb: SpaceVerb | null; refusal: ActivationRefusal | null } {
  const gate = activationGate(row, space.id, active);
  if (active) {
    if (gate.allowed) return { verb: "activate", refusal: null };
    const shareable =
      row.home_shareable &&
      space.member &&
      row.home_space_id !== space.id &&
      (!placement || placement.state === "none");
    return shareable ? { verb: "share", refusal: null } : { verb: null, refusal: gate.refusal };
  }
  if (removable(row, space.id, next, placement)) return { verb: "remove", refusal: null };
  return gate.allowed
    ? { verb: "deactivate", refusal: null }
    : { verb: null, refusal: gate.refusal };
}

const AFTER_VERB: Record<SpaceVerb, SpaceAfter> = {
  activate: "active",
  share: "awaitingMembers",
  deactivate: "off",
  remove: "absent",
};

/**
 * One row per team space, the working space first. `ticks` are the checkboxes the reader set and
 * `removals` the placements marked « Retirer », both ignored where the space cannot take them or
 * while « Tous les espaces d'équipe » hides the list (`teamsListed: false`).
 */
export function audienceSpaceRows(
  row: AudienceRow,
  spaces: readonly AudienceSpace[],
  next: OrgOffer,
  ticks: Readonly<Record<string, boolean>>,
  removals: ReadonlySet<string>,
  {
    workingSpaceId,
    teamsListed = true,
  }: { workingSpaceId?: string | null; teamsListed?: boolean } = {},
): AudienceSpaceRow[] {
  const ordered = [
    ...spaces.filter((space) => space.id === workingSpaceId),
    ...spaces.filter((space) => space.id !== workingSpaceId),
  ];
  return ordered.map((space) => {
    const placement = placementUnder(row, space.id, next);
    const projected = projectedAfter(placement, next);
    const { verb, refusal } = spaceVerb(row, space, next, placement, !runs(projected));
    const mayRemove =
      teamsListed && projected === "off" && removable(row, space.id, next, placement);
    const tick = teamsListed && verb ? ticks[space.id] : undefined;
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
      home: row.home_space_id === space.id,
      sharedBy: placement?.shared_by?.name ?? null,
      removable: mayRemove,
    };
  });
}

const VERB_ORDER: Record<SpaceVerb, number> = { remove: 0, share: 1, activate: 2, deactivate: 2 };

export type SaveStep =
  { kind: "offer"; offer: OrgOffer | null } | { kind: "space"; spaceId: string; verb: SpaceVerb };

/** The writes of a save: the offer (`null` withdraws it), then removals, shares, switches. */
export function saveSteps(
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
  /** The offer the reader chose; `null` until they touch it. */
  choice: OrgOffer | null;
  ticks: Readonly<Record<string, boolean>>;
  removals: ReadonlySet<string>;
  workingSpaceId: string | null;
  /** The space « Activer » opened the dialog for; `personal` when it is the reader's own. */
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
  const chosen = input.choice ?? initialAudience(row.org_offer, offerOnly);
  // A package the deployment activates everywhere takes no offer: only its spaces are edited.
  const offerShown = !(row.active_by_default && !row.org_offer);
  const allTeams = offerShown && row.org_offerable && chosen.all_team_spaces;
  const rows = audienceSpaceRows(row, spaces, chosen, input.ticks, input.removals, {
    workingSpaceId: input.workingSpaceId,
    teamsListed: !allTeams,
  });
  // Personal spaces are not listed: the home there is switched on without a row.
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

/** Whether the save stops the package, axis by axis, in spaces the standing offer reaches. */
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

/**
 * Whether the reader may change where the package runs under the standing offer without the
 * list of spaces at hand: a verdict allowing a switch, or the share right in its home.
 */
export function anySpaceToggleable(
  row: Pick<AudienceRow, "placements" | "activation" | "home_shareable">,
): boolean {
  if (row.home_shareable) return true;
  return row.activation.some((cell) => {
    const active = row.placements.some(
      (entry) => entry.space_id === cell.spaceId && entry.state === "active",
    );
    return activationGate(row, cell.spaceId, !active).allowed;
  });
}
