// SPDX-License-Identifier: Apache-2.0

/**
 * Driving the `Select` the SPA builds its forms from.
 *
 * It is a listbox, not a `<select>`, and its popup is held to the viewport and
 * scrolls on its own — so an option far down it is out of reach of a click.
 * Its typeahead is the way in: type enough of the label to highlight the
 * option, then commit it with Enter.
 *
 * An option's accessible name may carry a hint after its label (the service
 * picker adds « Clé API ou abonnement » to « Anthropic »), while the trigger
 * shows the label alone. The option is matched on the label followed by a
 * whitespace or the end of the name, so « OpenAI » never matches
 * « OpenAI-compatible (custom) ».
 */

import { expect, type Page } from "@playwright/test";

export async function selectOption(page: Page, triggerId: string, optionName: string) {
  const trigger = page.locator(`#${triggerId}`);
  const escaped = optionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const option = page.getByRole("option", { name: new RegExp(`^${escaped}(\\s|$)`) });
  await trigger.click();
  // The list must be mounted before typing, or the keystrokes go nowhere and
  // Enter commits whatever happens to be highlighted first.
  await expect(option).toBeVisible();
  await page.keyboard.type(optionName.split(" ")[0]!);
  // Highlighted before it has the focus: until then Enter lands on the trigger, and closes the list.
  await expect(option).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(trigger).toContainText(optionName);
}
