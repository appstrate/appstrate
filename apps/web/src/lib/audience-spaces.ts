// SPDX-License-Identifier: Apache-2.0

// The spaces of « Qui peut utiliser »: what each listed space runs once the chosen offer is
// saved, the write a tick away from that sends (its verb), and the writes a submission applies,
// in order. Pure: the dialog renders through a portal.

import type { LibraryPackageItem, OrgOffer } from "../hooks/use-library";
import { activationGate, mayRemoveFromSpace, type ActivationRefusal } from "./catalogue-gates";
import { NO_OFFER, offerNarrows, offerToWrite, sameOffer } from "./org-offer-change";

type AudienceRow = Pick<
  LibraryPackageItem,
  "org_offer" | "home_space_id" | "home_writable" | "home_shareable" | "placements" | "activation"
>;

/**
 * A listed space: `name` in the reader's words, `icon` and `color` its tile's; `personal` is the
 * reader's own, the only personal space the library lists; `member` the reader belongs to it (a
 * share destination must be one).
 */
export interface AudienceSpace {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  personal: boolean;
  member: boolean;
}

/**
 * The write that takes a space to the reader's tick: switch it on (the activation route places it
 * where it is not), place it for the space's members to switch on (`share`), turn the offer's
 * placement into a real one where the save narrows the offer, so it stays, on or off as the space
 * left it (`keep`, written before the offer), switch it off (an opt-out under an offer), or take
 * the placement away (`remove`). `none`: the reader cannot.
 */
export type SpaceVerb = "activate" | "share" | "keep" | "deactivate" | "remove" | "none";

/**
 * Whether `offer` reaches a space that holds no placement of its own. The listed personal space is
 * the reader's, and only an organization owner or admin may change the offer: the administrators'
 * audience reaches it.
 */
export function offerReaches(offer: OrgOffer, personal: boolean): boolean {
  return personal ? offer.personal_spaces !== "none" : offer.all_team_spaces;
}

/** A personal space runs a package homed elsewhere only through an offer. */
export function offerOnly(
  row: Pick<AudienceRow, "home_space_id">,
  space: Pick<AudienceSpace, "id" | "personal">,
): boolean {
  return space.personal && row.home_space_id !== space.id;
}

function placementOf(row: Pick<AudienceRow, "placements">, spaceId: string) {
  return row.placements.find((entry) => entry.space_id === spaceId);
}

/** The space's placement once `next` is saved: the offer's own, outside its new reach, is retracted. */
function placementUnder(row: AudienceRow, space: AudienceSpace, next: OrgOffer) {
  const placement = placementOf(row, space.id);
  return placement?.via === "organization" && !offerReaches(next, space.personal)
    ? undefined
    : placement;
}

/** The standing offer placed it there, on or switched off, and `next` stops reaching the space. */
function placedByRetractedOffer(row: AudienceRow, space: AudienceSpace, next: OrgOffer): boolean {
  const placement = placementOf(row, space.id);
  return placement?.via === "organization" && !offerReaches(next, space.personal);
}

/** What a space runs once `next` is saved, and whether only the offer makes it run. */
export function projectedState(
  row: AudienceRow,
  space: AudienceSpace,
  next: OrgOffer,
): { active: boolean; viaOffer: boolean } {
  if (sameOffer(next, row.org_offer ?? NO_OFFER)) {
    const placement = placementOf(row, space.id);
    const active = placement?.state === "active";
    return { active, viaOffer: active && placement?.via === "organization" };
  }
  const placement = placementUnder(row, space, next);
  // A space that switched it off keeps it off, whatever reaches it.
  if (placement?.state === "inactive") return { active: false, viaOffer: false };
  if (placement?.state === "active" && placement.via !== "organization" && !offerOnly(row, space)) {
    return { active: true, viaOffer: false };
  }
  const reached = offerReaches(next, space.personal);
  return { active: reached, viaOffer: reached };
}

/** The share route's destinations: a team space the reader belongs to, not the home, not placed once `next` is saved. */
function shareDestination(row: AudienceRow, space: AudienceSpace, next: OrgOffer): boolean {
  const placement = placementUnder(row, space, next);
  return (
    row.home_shareable === true &&
    !space.personal &&
    space.member &&
    row.home_space_id !== space.id &&
    (!placement || placement.state === "none")
  );
}

/**
 * Whether the reader may take the placement away: no offer reaching the space would keep it there,
 * and it is a share the sharer may withdraw, or one the space may remove (`mayRemoveFromSpace`).
 */
function removable(row: AudienceRow, space: AudienceSpace, next: OrgOffer): boolean {
  if (offerReaches(next, space.personal)) return false;
  return row.home_shareable
    ? placementOf(row, space.id)?.via === "shared"
    : mayRemoveFromSpace(row, space.id);
}

/**
 * The verb that takes `space` to `active` under the offer `next`, with the reason when there is
 * none. A personal space taking the package only through an offer follows the chosen offer when it
 * differs from the standing one; a space the narrowed offer retracts it from is kept by turning
 * the offer's placement into a real one; everywhere else the server's verdicts answer.
 */
export function spaceVerb(
  row: AudienceRow,
  space: AudienceSpace,
  next: OrgOffer,
  active: boolean,
): { verb: SpaceVerb; refusal: ActivationRefusal | null } {
  if (!sameOffer(next, row.org_offer ?? NO_OFFER) && offerOnly(row, space)) {
    return offerReaches(next, true)
      ? { verb: active ? "activate" : "deactivate", refusal: null }
      : { verb: "none", refusal: "notOffered" };
  }
  const gate = activationGate(row, space.id, active);
  if (active) {
    const shareable = shareDestination(row, space, next);
    // Kept as a real placement, on or off as the space left it: an opt-out survives the narrowing.
    if (placedByRetractedOffer(row, space, next)) {
      return shareable ? { verb: "keep", refusal: null } : { verb: "none", refusal: "notPlaced" };
    }
    if (gate.allowed) return { verb: "activate", refusal: null };
    if (shareable) return { verb: "share", refusal: null };
    return { verb: "none", refusal: gate.refusal };
  }
  // Under an offer that reaches it, unticking is the space's opt-out: the placement stays.
  if (removable(row, space, next)) return { verb: "remove", refusal: null };
  if (gate.allowed) return { verb: "deactivate", refusal: null };
  return { verb: "none", refusal: gate.refusal };
}

export interface AudienceSpaceRow extends AudienceSpace {
  /** What saving the offer alone leaves it running. */
  projected: boolean;
  /**
   * The checkbox: what the dialog will leave it running, the projection or the reader's tick; for
   * a `keep`, that the space keeps the package, running or not (`keptOff`).
   */
  active: boolean;
  /** Kept by its tick, switched off as the space left it. */
  keptOff: boolean;
  /** The write a tick away from the projection sends; `none` locks the checkbox. */
  verb: SpaceVerb;
  refusal: ActivationRefusal | null;
  /** Active by the offer alone, untouched by the reader. */
  viaOffer: boolean;
  /** Where it is edited. */
  home: boolean;
  /** Placed here and switched off. */
  placed: boolean;
  sharedBy: string | null;
  /** Placed and left off, and the reader may take the placement away (« Retirer »). */
  removable: boolean;
  /** Marked by the reader for removal at save. */
  removing: boolean;
}

/**
 * One row per listed space, the working space first. `overrides` are the reader's ticks by space
 * id, `removals` the placements they marked for removal; one the space cannot take is ignored, and
 * so are the team spaces' while their list is hidden (`teamsListed: false`: every team space).
 */
export function audienceSpaceRows(
  row: AudienceRow,
  spaces: readonly AudienceSpace[],
  next: OrgOffer,
  overrides: Readonly<Record<string, boolean>>,
  removals: ReadonlySet<string>,
  options: { workingSpaceId?: string | null; teamsListed?: boolean } = {},
): AudienceSpaceRow[] {
  const { workingSpaceId, teamsListed = true } = options;
  const ordered = workingSpaceId
    ? [
        ...spaces.filter((space) => space.id === workingSpaceId),
        ...spaces.filter((space) => space.id !== workingSpaceId),
      ]
    : spaces;
  return ordered.map((space) => {
    const projection = projectedState(row, space, next);
    const { verb, refusal } = spaceVerb(row, space, next, !projection.active);
    const editable = verb !== "none" && (space.personal || teamsListed);
    const ticked = editable ? overrides[space.id] : undefined;
    const active = ticked ?? projection.active;
    const placement = placementUnder(row, space, next);
    const placed = placement !== undefined && placement.state !== "none";
    const mayRemove =
      (space.personal || teamsListed) &&
      !projection.active &&
      placed &&
      removable(row, space, next);
    return {
      ...space,
      projected: projection.active,
      active,
      keptOff: verb === "keep" && active && placementOf(row, space.id)?.state === "inactive",
      verb,
      refusal,
      viaOffer: projection.viaOffer && active === projection.active,
      home: row.home_space_id === space.id,
      placed,
      sharedBy: placement?.shared_by?.name ?? null,
      removable: mayRemove,
      removing: mayRemove && !active && removals.has(space.id),
    };
  });
}

/** The team spaces the standing offer placed it in, running it or switched off. */
function offerPlacedTeamSpaces(
  row: Pick<AudienceRow, "placements">,
  spaces: readonly Pick<AudienceSpace, "id" | "personal">[],
  state?: "active",
): string[] {
  return spaces
    .filter((space) => {
      const placement = placementOf(row, space.id);
      return (
        !space.personal &&
        placement?.via === "organization" &&
        (!state || placement.state === state)
      );
    })
    .map((space) => space.id);
}

/**
 * The ticks once « Tous les espaces d'équipe » is unticked: every team space the standing offer
 * placed it in, running or switched off, is ticked, so the selection and each space's switch
 * survive the narrowing. A space the reader already ticked or unticked keeps their choice.
 */
export function ticksAfterNarrowingTeams(
  row: Pick<AudienceRow, "placements">,
  spaces: readonly Pick<AudienceSpace, "id" | "personal">[],
  overrides: Readonly<Record<string, boolean>>,
): Record<string, boolean> {
  const ticks = { ...overrides };
  for (const id of offerPlacedTeamSpaces(row, spaces)) ticks[id] ??= true;
  return ticks;
}

export type SpaceChange = { spaceId: string; verb: Exclude<SpaceVerb, "none"> };

/**
 * The per-space writes a submission applies: one verb per tick away from the projection, and
 * `remove` per placement marked for removal.
 */
export function audienceSpaceChanges(rows: readonly AudienceSpaceRow[]): SpaceChange[] {
  return rows.flatMap((row) =>
    row.removing
      ? [{ spaceId: row.id, verb: "remove" as const }]
      : row.active !== row.projected && row.verb !== "none"
        ? [{ spaceId: row.id, verb: row.verb }]
        : [],
  );
}

export type SaveStep =
  { kind: "offer"; offer: OrgOffer | null } | ({ kind: "space" } & SpaceChange);

/**
 * The writes of a save, in order: the placements that keep the package where a narrowed offer
 * would retract it, then the offer (`null`: withdrawn), then every other space, which the new
 * offer may be what lets it run there.
 */
export function saveSteps(
  current: OrgOffer,
  next: OrgOffer,
  changes: readonly SpaceChange[],
): SaveStep[] {
  const space = (change: SpaceChange): SaveStep => ({ kind: "space", ...change });
  const offer: SaveStep[] = sameOffer(current, next)
    ? []
    : [{ kind: "offer", offer: offerToWrite(next) }];
  return [
    ...changes.filter((change) => change.verb === "keep").map(space),
    ...offer,
    ...changes.filter((change) => change.verb !== "keep").map(space),
  ];
}

/**
 * Whether the narrowing warns per axis: the personal spaces it stops reaching, and the team spaces
 * it runs in now that keep no tick (a tick left on is kept before the offer narrows).
 */
export function narrowingWarnings(
  current: OrgOffer,
  next: OrgOffer,
  rows: readonly AudienceSpaceRow[],
  standing: Pick<AudienceRow, "placements">,
): { personal: boolean; teams: boolean } {
  const narrows = offerNarrows(current, next);
  const running = new Set(offerPlacedTeamSpaces(standing, rows, "active"));
  return {
    personal: narrows.personal,
    teams: narrows.teams && rows.some((entry) => running.has(entry.id) && !entry.active),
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
    const runs = row.placements.some(
      (entry) => entry.space_id === cell.spaceId && entry.state === "active",
    );
    return activationGate(row, cell.spaceId, !runs).allowed;
  });
}
