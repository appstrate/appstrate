// SPDX-License-Identifier: Apache-2.0

/**
 * The reach mode select of `ReachEditor` (« Accès », a connection's sharing, an OAuth client's
 * access): « Propriétaire uniquement » / « Toute l'organisation » / « Espaces choisis ». Its
 * trigger carries the mode standing in `data-value`; its options carry `<testId>-<mode>`.
 */

import { expect, type Page } from "@playwright/test";

export type ReachMode = "own" | "all" | "chosen";

export const reachTrigger = (page: Page, testId: string) =>
  page.getByTestId(`${testId}-axis-trigger`);

export async function chooseReachMode(page: Page, testId: string, mode: ReachMode) {
  const trigger = reachTrigger(page, testId);
  await trigger.click();
  // The popup is portalled out of the dialog: look for the option on the page.
  const option = page.getByTestId(`${testId}-${mode}`);
  // A locked mode would time out on the click: say so instead.
  await expect(option).not.toHaveAttribute("data-disabled");
  await option.click();
  await expect(trigger).toHaveAttribute("data-value", mode);
}
