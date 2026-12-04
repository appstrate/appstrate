// SPDX-License-Identifier: Apache-2.0

import type { OrgOfferMode } from "../hooks/use-library";

/** Who can use a package: the spaces it is placed in one by one, or one of the two offer modes. */
export type OfferChoice = "none" | OrgOfferMode;

/** Every audience, from the narrowest to the widest. */
export const OFFER_CHOICES = ["none", "on_for_admins", "on_by_default"] as const;

/**
 * Whether going from `current` to `next` takes the package away from spaces: the ones the offer
 * reached and no longer does lose it, with their schedules, unless they placed it themselves.
 */
export function offerChangeNarrows(current: OfferChoice, next: OfferChoice): boolean {
  return OFFER_CHOICES.indexOf(next) < OFFER_CHOICES.indexOf(current);
}

/** The `settings` key naming an audience, for the lines that show the current one. */
export const AUDIENCE_LABEL_KEY: Record<OfferChoice, string> = {
  none: "audience.none.label",
  on_for_admins: "audience.admins.label",
  on_by_default: "audience.organization.label",
};

/**
 * The audience the dialog opens on: the standing one, or, when an activation opened it, the
 * narrowest that serves that activation (the space alone when it may take the package by itself,
 * the administrators when it is a personal space).
 */
export function initialAudience(
  current: OfferChoice,
  activation: { manual: boolean } | undefined,
): OfferChoice {
  if (!activation || current !== "none") return current;
  return activation.manual ? "none" : "on_for_admins";
}
