// SPDX-License-Identifier: Apache-2.0

// Pure verdicts on what a reader may DO to a package: controls read them so none offers what the server refuses.

import type { LibraryPackageItem, LibraryPlacement } from "../hooks/use-library";
import { hasOrgAxis } from "./reach-axes";

export type ActivationRefusal = "notPlaced" | "activate" | "deactivate" | "runtimeBound";

export interface ActivationGate {
  allowed: boolean;
  /** `null` when allowed, and while the reader's standing in the space is unknown. */
  refusal: ActivationRefusal | null;
}

/** Spelled out so the locale test sees every key. */
export const ACTIVATION_REFUSAL_KEY: Record<ActivationRefusal, string> = {
  notPlaced: "library.cannotShareHere",
  activate: "library.cannotActivate",
  deactivate: "library.cannotDeactivate",
  runtimeBound: "library.runtimeBound",
};

/**
 * The server's verdict (library row `activation`): the type's grant in the target space (a personal
 * space's owner needs none) and, where not placed yet, the share right in its home. No verdict for
 * a space refuses without blaming either half.
 */
export function activationGate(
  pkg: Pick<LibraryPackageItem, "activation">,
  spaceId: string,
  next: boolean,
): ActivationGate {
  const cell = pkg.activation.find((entry) => entry.spaceId === spaceId);
  if (!cell) return { allowed: false, refusal: null };
  const verdict = next ? cell.activate : cell.deactivate;
  if (verdict === "allowed") return { allowed: true, refusal: null };
  if (verdict === "not_shareable") return { allowed: false, refusal: "notPlaced" };
  if (verdict === "runtime_bound") return { allowed: false, refusal: "runtimeBound" };
  return { allowed: false, refusal: next ? "activate" : "deactivate" };
}

/** The package runs in `spaceId`: its placement there is switched on. */
export function runsIn(
  pkg: Pick<LibraryPackageItem, "placements">,
  spaceId: string | null | undefined,
): boolean {
  return pkg.placements.some(
    (placement) => placement.space_id === spaceId && placement.state === "active",
  );
}

/** The reader may change the package's offer (`PUT …/access`, `set_axis`). */
export const mayOffer = (pkg: { allowed_actions: readonly string[] }) =>
  pkg.allowed_actions.includes("set_axis");

/** The reader holds the home's `<type>:share`: they may choose team spaces one by one (`choose_spaces`). */
export const mayChooseSpaces = (pkg: { allowed_actions: readonly string[] }) =>
  pkg.allowed_actions.includes("choose_spaces");

/**
 * The reader may offer the package and nothing sets its audience yet: no offer, no deployment
 * default.
 */
export const offerUnset = (
  pkg: Pick<LibraryPackageItem, "access" | "allowed_actions" | "active_by_default">,
) => mayOffer(pkg) && !hasOrgAxis(pkg.access) && !pkg.active_by_default;

/**
 * Whether activating `pkg` asks its audience first: the working space may switch it on (`gate`),
 * the reader may offer it, no offer stands, and no space runs it yet. A refused gate asks nothing.
 */
export function audienceAsked(
  pkg: Pick<LibraryPackageItem, "access" | "allowed_actions" | "active_by_default">,
  gate: ActivationGate,
  orgRow: Pick<LibraryPackageItem, "placements"> | undefined,
): boolean {
  if (!offerUnset(pkg)) return false;
  return (
    gate.allowed && !!orgRow && !orgRow.placements.some((placement) => placement.state === "active")
  );
}

/**
 * A placement in `spaceId` the reader may take away (`DELETE …/shares/{spaceId}`): one of `vias`,
 * withdrawn by either side, the home's `<type>:share` or the space's deactivation grant (the
 * `deactivate` verdict). Only a share is removable as things stand; the audience plan also counts
 * an offer placement in a team space, which leaving the team axis turns into one.
 */
export function mayRemoveFromSpace(
  pkg: Pick<LibraryPackageItem, "placements" | "activation" | "allowed_actions">,
  spaceId: string,
  vias: readonly LibraryPlacement["via"][] = ["shared"],
): boolean {
  return (
    pkg.placements.some(
      (placement) => placement.space_id === spaceId && vias.includes(placement.via),
    ) &&
    (mayChooseSpaces(pkg) || activationGate(pkg, spaceId, false).allowed)
  );
}

type AudienceFacts = Pick<
  LibraryPackageItem,
  "access" | "allowed_actions" | "placements" | "activation"
>;

/**
 * The facts a package's detail also carries that open « Accès » on their own: the reader may set
 * the organization offer or share the package.
 */
export function homeOpensAudience(pkg: Pick<LibraryPackageItem, "allowed_actions">): boolean {
  return mayOffer(pkg) || mayChooseSpaces(pkg);
}

/**
 * Whether « Accès » is the reader's to change: {@link homeOpensAudience}, or a placement deed in
 * one of the spaces it lists (`audienceSpaces`, `useAudienceSpaceIds`): a deed in a space it
 * leaves out, the reader's own personal space, would offer nothing to change. « Accès » enables
 * only what they may change.
 */
export function mayOpenAudience(pkg: AudienceFacts, audienceSpaces: ReadonlySet<string>): boolean {
  if (homeOpensAudience(pkg)) return true;
  return pkg.activation.some(({ spaceId }) => {
    if (!audienceSpaces.has(spaceId)) return false;
    return (
      activationGate(pkg, spaceId, !runsIn(pkg, spaceId)).allowed ||
      mayRemoveFromSpace(pkg, spaceId)
    );
  });
}

/**
 * The audience line (`PackageAudienceLine`) stands: an offer or a deployment default, or the reader may
 * change it.
 */
export function audienceLineShown(
  pkg: AudienceFacts & Pick<LibraryPackageItem, "active_by_default">,
  audienceSpaces: ReadonlySet<string>,
) {
  return hasOrgAxis(pkg.access) || pkg.active_by_default || mayOpenAudience(pkg, audienceSpaces);
}

/**
 * What switching a package on does in a team space where it is not running (the catalogue's bulk
 * activation joins only `activate`): `audience` opens « Accès »
 * when activating asks the audience first ({@link audienceAsked}), `activate` switches it on,
 * `null` when the reader may do neither.
 */
export function catalogueAdd(
  pkg: Pick<
    LibraryPackageItem,
    "access" | "allowed_actions" | "active_by_default" | "activation" | "placements"
  >,
  spaceId: string,
): "activate" | "audience" | null {
  const gate = activationGate(pkg, spaceId, true);
  if (audienceAsked(pkg, gate, pkg)) return "audience";
  return gate.allowed ? "activate" : null;
}

/**
 * Where a catalogue row leads on the package's sheet: on the spaces map, its « Accès » tab for a
 * reader who holds the access deed (it is what the map changes); everywhere else, and for anyone
 * else, the sheet as it opens.
 */
export function catalogueRowOpens(
  layout: "cards" | "table",
  holdsAudience: boolean,
): "access" | "sheet" {
  return layout === "table" && holdsAudience ? "access" : "sheet";
}
