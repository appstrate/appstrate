// SPDX-License-Identifier: Apache-2.0

/** The form of a question's card, in the chat as on the page of a run. */

import { expect, type Locator } from "@playwright/test";

/** Expects `card` to be the form it was, of the height `height`, with nothing left to press or fill in. */
export async function expectOutOfUse(card: Locator, height?: number): Promise<void> {
  await expect(card.locator("form")).toBeVisible();
  await expect(card.locator("button:enabled, textarea:enabled, input:enabled")).toHaveCount(0);
  if (height !== undefined) expect(await heightOf(card)).toBeCloseTo(height, 0);
}

export const heightOf = async (card: Locator): Promise<number> =>
  (await card.boundingBox())!.height;
