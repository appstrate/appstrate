// SPDX-License-Identifier: Apache-2.0

// The spaces of « Qui peut utiliser »: what each listed space runs once the chosen audience is
// saved, the write a tick away from that sends (its verb), and the writes a submission applies.
// Pure: the dialog renders through a portal.

import type { LibraryPackageItem } from "../hooks/use-library";
import { activationGate, mayRemoveFromSpace, type ActivationRefusal } from "./catalogue-gates";
import type { OfferChoice } from "./org-offer-change";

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
 * where it is not), place it for the space's members to switch on (`share`), switch it off (an
 * opt-out under an offer), or take the placement away (`remove`). `none`: the reader cannot.
 */
export type SpaceVerb = "activate" | "share" | "deactivate" | "remove" | "none";

/**
 * Whether an offer in `mode` reaches a space that holds no row of its own. `on_for_admins` reaches
 * the personal spaces of the organization's owners and admins: the listed one is the reader's,
 * and only an owner or admin may choose another audience than the standing one.
 */
export function offerReaches(mode: OfferChoice, personal: boolean): boolean {
  return mode === "on_by_default" || (mode === "on_for_admins" && personal);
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

/** What a space runs once `next` is saved, and whether only the offer makes it run. */
export function projectedState(
  row: AudienceRow,
  space: AudienceSpace,
  next: OfferChoice,
): { active: boolean; viaOffer: boolean } {
  const placement = placementOf(row, space.id);
  const active = placement?.state === "active";
  if (next === (row.org_offer ?? "none")) {
    return { active, viaOffer: active && placement?.via === "organization" };
  }
  // A space that switched it off keeps it off, whatever reaches it.
  if (placement?.state === "inactive") return { active: false, viaOffer: false };
  if (active && placement?.via !== "organization" && !offerOnly(row, space)) {
    return { active: true, viaOffer: false };
  }
  const reached = offerReaches(next, space.personal);
  return { active: reached, viaOffer: reached };
}

/** The share route's destinations: a team space the reader belongs to, not the home, not placed yet. */
function shareDestination(row: AudienceRow, space: AudienceSpace): boolean {
  const placement = placementOf(row, space.id);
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
function removable(row: AudienceRow, space: AudienceSpace, next: OfferChoice): boolean {
  if (offerReaches(next, space.personal)) return false;
  return row.home_shareable
    ? placementOf(row, space.id)?.via === "shared"
    : mayRemoveFromSpace(row, space.id);
}

/**
 * The verb that takes `space` to `active` under the audience `next`, with the reason when there is
 * none. A personal space taking the package only through an offer follows the chosen offer when it
 * differs from the standing one; everywhere else the server's verdicts answer.
 */
export function spaceVerb(
  row: AudienceRow,
  space: AudienceSpace,
  next: OfferChoice,
  active: boolean,
): { verb: SpaceVerb; refusal: ActivationRefusal | null } {
  if (next !== (row.org_offer ?? "none") && offerOnly(row, space)) {
    return offerReaches(next, true)
      ? { verb: active ? "activate" : "deactivate", refusal: null }
      : { verb: "none", refusal: "notOffered" };
  }
  const gate = activationGate(row, space.id, active);
  if (active) {
    if (gate.allowed) return { verb: "activate", refusal: null };
    if (shareDestination(row, space)) return { verb: "share", refusal: null };
    return { verb: "none", refusal: gate.refusal };
  }
  // Under an offer that reaches it, unticking is the space's opt-out: the placement stays.
  if (removable(row, space, next)) return { verb: "remove", refusal: null };
  if (gate.allowed) return { verb: "deactivate", refusal: null };
  return { verb: "none", refusal: gate.refusal };
}

export interface AudienceSpaceRow extends AudienceSpace {
  /** What saving the audience alone leaves it running. */
  projected: boolean;
  /** What the dialog will leave it running: the projection, or the reader's tick. */
  active: boolean;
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
 * id, `removals` the placements they marked for removal; one the space cannot take is ignored.
 */
export function audienceSpaceRows(
  row: AudienceRow,
  spaces: readonly AudienceSpace[],
  next: OfferChoice,
  overrides: Readonly<Record<string, boolean>>,
  removals: ReadonlySet<string>,
  workingSpaceId?: string | null,
): AudienceSpaceRow[] {
  const ordered = workingSpaceId
    ? [
        ...spaces.filter((space) => space.id === workingSpaceId),
        ...spaces.filter((space) => space.id !== workingSpaceId),
      ]
    : spaces;
  return ordered.map((space) => {
    const projection = projectedState(row, space, next);
    const { verb, refusal } = spaceVerb(row, space, next, !projection.active);
    const ticked = overrides[space.id];
    const active = verb !== "none" && ticked !== undefined ? ticked : projection.active;
    const placement = placementOf(row, space.id);
    const placed = placement !== undefined && placement.state !== "none";
    const mayRemove = !projection.active && placed && removable(row, space, next);
    return {
      ...space,
      projected: projection.active,
      active,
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

/**
 * The per-space writes a submission applies after the audience: one verb per tick away from the
 * projection, and `remove` per placement marked for removal.
 */
export function audienceSpaceChanges(
  rows: readonly AudienceSpaceRow[],
): { spaceId: string; verb: Exclude<SpaceVerb, "none"> }[] {
  return rows.flatMap((row) =>
    row.removing
      ? [{ spaceId: row.id, verb: "remove" as const }]
      : row.active !== row.projected && row.verb !== "none"
        ? [{ spaceId: row.id, verb: row.verb }]
        : [],
  );
}

/**
 * Whether the reader may change where the package runs under the standing audience without the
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
