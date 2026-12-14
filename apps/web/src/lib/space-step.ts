// SPDX-License-Identifier: Apache-2.0

/** The pure rules of the space step (`SpaceStepDialog`): the order of the list and what it opens on. */

import { isOwnPersonalSpace } from "./own-personal-space";

/** What the step reads of a space. */
export interface StepSpace {
  id: string;
  personal: boolean;
  access: "member" | "none";
}

/** Which space the step opens on: the personal one, the object's owner, or none (destructive acts). */
export type StepPreselect = "personal" | "owner" | "none";

/** The reader's personal space first, then the others by label. */
export function orderStepSpaces<S extends StepSpace>(
  spaces: readonly S[],
  label: (space: S) => string,
): S[] {
  const rank = (space: S) => (isOwnPersonalSpace(space) ? 0 : 1);
  return [...spaces].sort(
    (a, b) =>
      rank(a) - rank(b) || label(a).localeCompare(label(b), undefined, { sensitivity: "base" }),
  );
}

/** The id the step opens on, `null` for none. Nothing is remembered between openings. */
export function preselectedStepSpace(
  spaces: readonly StepSpace[],
  preselect: StepPreselect = "personal",
  ownerSpaceId?: string | null,
): string | null {
  if (preselect === "none") return null;
  if (preselect === "owner" && ownerSpaceId && spaces.some((s) => s.id === ownerSpaceId)) {
    return ownerSpaceId;
  }
  return spaces.find(isOwnPersonalSpace)?.id ?? null;
}

/**
 * Run the pick of a space. `true` once it is over (the step closes), `false` when it rejected (the
 * step stays open: the failure already reported itself). `onPending` is called only for a Promise.
 */
export async function settleStepPick(
  pick: (spaceId: string) => void | Promise<void>,
  spaceId: string,
  onPending: () => void,
): Promise<boolean> {
  try {
    const result = pick(spaceId);
    if (result instanceof Promise) {
      onPending();
      await result;
    }
    return true;
  } catch {
    return false;
  }
}
