// SPDX-License-Identifier: Apache-2.0

// Pure verdicts on what a reader may DO to a package: controls read them so none offers what the server refuses.

import type { LibraryPackageItem } from "../hooks/use-library";
import type { CataloguePlacement } from "./catalogue-placement";
import { linkedSpacePath } from "./across-spaces";
import { packageDetailPath } from "./package-paths";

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
 * space, that the organization offers the package. No verdict
 * for a space refuses without blaming either half.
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

/**
 * The recipient's removal (`DELETE …/shares/{spaceId}`): a placement someone else put in this space,
 * which the caller may switch off there (a personal space's owner always may) — the same verdict
 * as the switch, so no control offers what the server refuses.
 */
export function mayRemoveFromSpace(
  pkg: Pick<LibraryPackageItem, "placements" | "activation">,
  spaceId: string | null | undefined,
): boolean {
  return (
    !!spaceId &&
    pkg.placements.some(
      (placement) => placement.space_id === spaceId && placement.via === "shared",
    ) &&
    activationGate(pkg, spaceId, false).allowed
  );
}

/**
 * Whether « Qui peut utiliser » is the reader's to open: they may set the organization offer
 * (`org_offerable`), share the package (`home_shareable`), or hold a placement deed in one of the library's spaces (switch it on where it does not run,
 * off where it runs, or take a share out). The dialog enables only the rows they may change.
 */
export function mayOpenAudience(
  pkg: Pick<LibraryPackageItem, "org_offerable" | "home_shareable" | "placements" | "activation">,
): boolean {
  if (pkg.org_offerable || pkg.home_shareable) return true;
  return pkg.activation.some(({ spaceId }) => {
    const runs = pkg.placements.some(
      (placement) => placement.space_id === spaceId && placement.state === "active",
    );
    return activationGate(pkg, spaceId, !runs).allowed || mayRemoveFromSpace(pkg, spaceId);
  });
}

/**
 * Whether a package page leaves for the catalogue once the package is taken out of `removedFrom`:
 * out of the space the page is read from. In « Tous les espaces » the page names the spaces
 * left, and stays.
 */
export function removalLeavesPage(
  overview: boolean,
  removedFrom: string | null,
  workingSpaceId: string | null,
): boolean {
  return !overview && !!removedFrom && removedFrom === workingSpaceId;
}

export interface CatalogueDeeds {
  /** `home_writable`: moving is the same authority as editing. */
  moveHome: boolean;
  /** « Qui peut l'utiliser… »: {@link mayOpenAudience}. */
  audience: boolean;
  /**
   * « Retirer » out of the current space: a sharer where it is shared there, its recipient where
   * {@link mayRemoveFromSpace}. Never in « Tous les espaces »: « Qui peut utiliser » removes there.
   */
  revokeHere: boolean;
}

export function catalogueDeeds(
  pkg: Pick<
    LibraryPackageItem,
    "org_offerable" | "home_writable" | "home_shareable" | "placements" | "activation"
  >,
  currentSpaceId: string | null | undefined,
): CatalogueDeeds {
  const sharedHere = pkg.placements.some(
    (placement) => placement.space_id === currentSpaceId && placement.via === "shared",
  );
  return {
    moveHome: pkg.home_writable === true,
    audience: mayOpenAudience(pkg),
    revokeHere:
      !!currentSpaceId &&
      (pkg.home_shareable === true ? sharedHere : mayRemoveFromSpace(pkg, currentSpaceId)),
  };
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
