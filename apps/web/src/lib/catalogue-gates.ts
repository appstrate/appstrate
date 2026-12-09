// SPDX-License-Identifier: Apache-2.0

// Pure verdicts on what a reader may DO to a package: controls read them so none offers what the server refuses.

import type { LibraryPackageItem, LibraryPlacement } from "../hooks/use-library";
import type { CataloguePlacement } from "./catalogue-placement";
import { linkedSpacePath } from "./across-spaces";
import { packageDetailPath } from "./package-paths";
import { hasOrgAxis } from "./reach-axes";

export type ActivationRefusal =
  "notPlaced" | "notOffered" | "activate" | "deactivate" | "runtimeBound";

export interface ActivationGate {
  allowed: boolean;
  /** `null` when allowed, and while the reader's standing in the space is unknown. */
  refusal: ActivationRefusal | null;
}

/** Spelled out so the locale test sees every key. */
export const ACTIVATION_REFUSAL_KEY: Record<ActivationRefusal, string> = {
  notPlaced: "library.cannotShareHere",
  notOffered: "library.notOffered",
  activate: "library.cannotActivate",
  deactivate: "library.cannotDeactivate",
  runtimeBound: "library.runtimeBound",
};

/**
 * The server's verdict (library row `activation`): the type's grant in the target space (a personal
 * space's owner needs none), where not placed yet the share right in its home, and, in a personal
 * space, that the organization offers the package. No verdict for a space refuses without blaming
 * either half.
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
  if (verdict === "not_offered") return { allowed: false, refusal: "notOffered" };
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

/** The reader may change the package's offer axes (`PUT …/access`, `set_axes`). */
export const mayOffer = (pkg: { allowed_actions: readonly string[] }) =>
  pkg.allowed_actions.includes("set_axes");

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
 * Whether activating `pkg` asks its audience first: the reader may offer it, no offer stands, and
 * the working space cannot take it alone or no space runs it yet.
 */
export function audienceAsked(
  pkg: Pick<LibraryPackageItem, "access" | "allowed_actions" | "active_by_default">,
  gate: ActivationGate,
  orgRow: Pick<LibraryPackageItem, "placements"> | undefined,
): boolean {
  if (!offerUnset(pkg)) return false;
  if (gate.refusal === "notOffered") return true;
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
  spaceId: string | null | undefined,
  vias: readonly LibraryPlacement["via"][] = ["shared"],
): boolean {
  return (
    !!spaceId &&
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
 * Whether « Accès » is the reader's to open: {@link homeOpensAudience}, or a placement deed in one
 * of the spaces the dialog lists (`audienceSpaces`, `useAudienceSpaceIds`): a deed in a space it
 * leaves out, the reader's own personal space, would open a dialog with nothing to change. The
 * dialog enables only what they may change.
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
 * The audience line (`OrgOfferRow`) stands: an offer or a deployment default, or the reader may
 * change it.
 */
export function audienceLineShown(
  pkg: AudienceFacts & Pick<LibraryPackageItem, "active_by_default">,
  audienceSpaces: ReadonlySet<string>,
) {
  return hasOrgAxis(pkg.access) || pkg.active_by_default || mayOpenAudience(pkg, audienceSpaces);
}

export interface CatalogueDeeds {
  /** « Gérer l'accès… »: {@link mayOpenAudience}. */
  audience: boolean;
  /**
   * « Retirer » out of the current space: {@link mayRemoveFromSpace}, unless an offer reaches every
   * team space. Never in « Tous les espaces »: « Accès » removes there.
   */
  revokeHere: boolean;
}

/** {@link CatalogueDeeds.revokeHere}. */
export function revokableHere(
  pkg: AudienceFacts,
  currentSpaceId: string | null | undefined,
): boolean {
  // An offer reaching every team space places the package again where it is removed.
  return !pkg.access.all_team_spaces && mayRemoveFromSpace(pkg, currentSpaceId);
}

export function catalogueDeeds(
  pkg: AudienceFacts,
  currentSpaceId: string | null | undefined,
  audienceSpaces: ReadonlySet<string>,
): CatalogueDeeds {
  return {
    audience: mayOpenAudience(pkg, audienceSpaces),
    revokeHere: revokableHere(pkg, currentSpaceId),
  };
}

/**
 * What « Ajouter » does in a team space for a package not running there: `audience` opens « Accès »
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

/** The space « Ajouter » was clicked in for a package whose activation asks « Accès » first. */
export interface AddedThroughAudience {
  packageId: string;
  spaceId: string;
}

/**
 * « Accès » on `packageId` activates where « Ajouter » opened it, as the package page's « Activer »
 * does; opened any other way (« Gérer l'accès… », a link), it only edits the access.
 */
export function audienceActivation(
  added: AddedThroughAudience | null,
  packageId: string,
): { spaceId: string } | undefined {
  return added?.packageId === packageId ? { spaceId: added.spaceId } : undefined;
}

type PagePlacement = Pick<CataloguePlacement, "here" | "activeIn" | "inactiveIn" | "homeSpaceId">;

/**
 * The space a package's own page opens in from the catalogue: the current one when it holds the
 * package; with none (« Tous les espaces »), a space the reader can enter where it runs, else
 * where it is placed switched off, else its home. `null`: nowhere the page could be read.
 */
export function pageSpace(
  placement: PagePlacement,
  enterable: readonly string[],
  currentSpaceId: string | null,
): string | null {
  if (currentSpaceId) return placement.here !== null ? currentSpaceId : null;
  const reached = (ids: readonly (string | null)[]) =>
    ids.find((id): id is string => !!id && enterable.includes(id)) ?? null;
  return (
    reached(placement.activeIn) ?? reached(placement.inactiveIn) ?? reached([placement.homeSpaceId])
  );
}

/**
 * The address of a package's own page from its catalogue sheet, entering the space `pageSpace`
 * picks when it is not the working one; a system package held nowhere opens as is. `null`: no
 * page to offer.
 */
export function catalogueOpenPage(
  pkg: Pick<LibraryPackageItem, "id" | "type" | "source">,
  placement: PagePlacement,
  enterable: readonly string[],
  currentSpaceId: string | null,
  workingSpaceId: string | null,
): string | null {
  const space = pageSpace(placement, enterable, currentSpaceId);
  if (space === null && pkg.source !== "system") return null;
  return linkedSpacePath(packageDetailPath(pkg.type, pkg.id), space ?? undefined, workingSpaceId);
}
